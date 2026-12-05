//! 本地文本文件比对读取：选择本地文件并安全读取为文本内容。

use serde::Serialize;
use std::path::Path;

use crate::text_detect::{MAX_EDITABLE_FILE_SIZE_BYTES, is_editable_text};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDiffFilePayload {
    pub path: String,
    pub name: String,
    pub content: String,
    pub size: u64,
}

/// 打开原生文件选择对话框选取单个本地文件。
#[tauri::command]
pub async fn diff_pick_local_file() -> Result<Option<String>, String> {
    let file = rfd::AsyncFileDialog::new().pick_file().await;
    Ok(file.map(|f| f.path().to_string_lossy().to_string()))
}

/// 读取本地文本文件内容（复用 text_detect 做大小限制与二进制嗅探）。
#[tauri::command]
pub async fn diff_read_local_file(path: String) -> Result<LocalDiffFilePayload, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("File path is empty".to_string());
    }
    let path_owned = trimmed.to_string();
    tokio::task::spawn_blocking(move || read_local_text_sync(Path::new(&path_owned)))
        .await
        .map_err(|e| format!("Failed to join file read task: {e}"))?
}

fn read_local_text_sync(path: &Path) -> Result<LocalDiffFilePayload, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("Failed to read file metadata '{}': {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("'{}' is not a regular file", path.display()));
    }
    let size = meta.len();
    if size > MAX_EDITABLE_FILE_SIZE_BYTES {
        let max_mb = MAX_EDITABLE_FILE_SIZE_BYTES / (1024 * 1024);
        return Err(format!(
            "File '{}' exceeds the {max_mb} MiB limit ({size} bytes)",
            path.display()
        ));
    }

    let bytes = std::fs::read(path)
        .map_err(|e| format!("Failed to read file '{}': {e}", path.display()))?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| path.display().to_string());

    let head_len = bytes.len().min(512);
    let head = bytes.get(..head_len).unwrap_or(&bytes);
    if !is_editable_text(Some(&name), head) {
        return Err(format!(
            "File '{name}' appears to be binary and cannot be compared as text"
        ));
    }

    // 剥离 UTF-8 BOM（\xEF\xBB\xBF），防止 JSON.parse 报非法字符
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let content = match std::str::from_utf8(body) {
        Ok(s) => s.to_string(),
        Err(_) => String::from_utf8_lossy(body).into_owned(),
    };

    Ok(LocalDiffFilePayload {
        path: path.to_string_lossy().to_string(),
        name,
        content,
        size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn reads_utf8_and_strips_bom() {
        let dir = std::env::temp_dir().join("veloterm_local_diff_test_bom");
        let _ = std::fs::create_dir_all(&dir);
        let file_path = dir.join("sample.json");
        let mut f = std::fs::File::create(&file_path).unwrap();
        f.write_all(&[0xEF, 0xBB, 0xBF]).unwrap();
        f.write_all(br#"{"a":1}"#).unwrap();

        let payload = read_local_text_sync(&file_path).unwrap();
        assert_eq!(payload.name, "sample.json");
        assert_eq!(payload.content, r#"{"a":1}"#);
        assert_eq!(payload.size, 10);

        let _ = std::fs::remove_file(&file_path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn rejects_binary_file() {
        let dir = std::env::temp_dir().join("veloterm_local_diff_test_bin");
        let _ = std::fs::create_dir_all(&dir);
        let file_path = dir.join("blob.bin");
        std::fs::write(&file_path, &[0x89, b'P', b'N', b'G', 0x00, 0x01]).unwrap();

        let err = read_local_text_sync(&file_path).unwrap_err();
        assert!(err.contains("binary"));

        let _ = std::fs::remove_file(&file_path);
        let _ = std::fs::remove_dir(&dir);
    }
}
