//! 通用压缩包编辑器（支持 ZIP / JAR / WAR / EAR / APK / TAR / TAR.GZ / TGZ）：
//! - 读取归档文件树
//! - 读取包内文本条目（复用 text_detect 二进制嗅探与 5 MiB 上限）
//! - 一次性提交变更集（编辑文本 / 替换文件 / 新增文件 / 删除文件或目录），
//!   ZIP/JAR/WAR 未修改条目走 `raw_copy_file` 零重压缩保真写回，保留 Stored 嵌套 JAR 结构。

use flate2::Compression;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::text_detect::{MAX_EDITABLE_FILE_SIZE_BYTES, is_editable_text};

/// 通用归档条目读取上限（提取/替换二进制等非文本编辑场景：64 MiB）
const MAX_ARCHIVE_ENTRY_READ_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveFormat {
    Zip,
    Tar,
    TarGz,
    SevenZ,
    Rar,
}

impl ArchiveFormat {
    fn from_path(path: &Path) -> Result<Self, String> {
        let lower = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_lowercase();
        if lower.ends_with(".tar.gz") || lower.ends_with(".tgz") {
            return Ok(Self::TarGz);
        }
        if lower.ends_with(".tar") {
            return Ok(Self::Tar);
        }
        if lower.ends_with(".7z") {
            return Ok(Self::SevenZ);
        }
        if lower.ends_with(".rar") {
            return Ok(Self::Rar);
        }
        if lower.ends_with(".zip")
            || lower.ends_with(".jar")
            || lower.ends_with(".war")
            || lower.ends_with(".ear")
            || lower.ends_with(".apk")
        {
            return Ok(Self::Zip);
        }
        // 魔数兜底：PK\x03\x04 -> Zip, \x1f\x8b -> TarGz, 37 7A BC AF 27 1C -> 7z, Rar! -> Rar
        if let Ok(mut f) = File::open(path) {
            let mut magic = [0u8; 6];
            if let Ok(n) = f.read(&mut magic) {
                if n >= 4 && magic[..4] == [0x50, 0x4B, 0x03, 0x04] {
                    return Ok(Self::Zip);
                }
                if n >= 2 && magic[0] == 0x1F && magic[1] == 0x8B {
                    return Ok(Self::TarGz);
                }
                if n >= 6 && magic == [0x37, 0x7A, 0xBC, 0xAF, 0x27, 0x1C] {
                    return Ok(Self::SevenZ);
                }
                if n >= 4 && magic[..4] == [0x52, 0x61, 0x72, 0x21] {
                    return Ok(Self::Rar);
                }
            }
        }
        Err(format!(
            "Unsupported archive format '{}'. Supported: zip, jar, war, tar, tar.gz, tgz, 7z, rar (read-only)",
            path.display()
        ))
    }

    fn label(self, path: &Path) -> String {
        let lower = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_lowercase();
        if lower.ends_with(".jar") {
            "jar".to_string()
        } else if lower.ends_with(".war") {
            "war".to_string()
        } else if lower.ends_with(".ear") {
            "ear".to_string()
        } else if lower.ends_with(".apk") {
            "apk".to_string()
        } else {
            match self {
                Self::Zip => "zip".to_string(),
                Self::Tar => "tar".to_string(),
                Self::TarGz => "tar.gz".to_string(),
                Self::SevenZ => "7z".to_string(),
                Self::Rar => "rar".to_string(),
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntryNode {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub compressed_size: u64,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub children: Vec<ArchiveEntryNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveOverview {
    pub file_path: String,
    pub file_name: String,
    pub file_size: u64,
    pub format: String,
    pub read_only: bool,
    pub total_files: usize,
    pub tree: Vec<ArchiveEntryNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveEntryTextPayload {
    pub path: String,
    pub name: String,
    pub content: String,
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditedTextEntry {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedFileEntry {
    pub entry_path: String,
    pub local_file_path: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveChangeSet {
    pub archive_path: String,
    pub backup_bak: bool,
    pub deleted_paths: Vec<String>,
    pub edited_texts: Vec<EditedTextEntry>,
    pub replaced_files: Vec<ReplacedFileEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveApplyResult {
    pub overview: ArchiveOverview,
    pub backup_path: Option<String>,
}

const REMOTE_CACHE_DIR_NAME: &str = "veloterm-archive-cache";

fn remote_cache_root() -> PathBuf {
    std::env::temp_dir().join(REMOTE_CACHE_DIR_NAME)
}

/// 为远程 SFTP 压缩包分配隔离的本地临时缓存路径。
#[tauri::command]
pub async fn archive_editor_prepare_remote_cache(file_name: String) -> Result<String, String> {
    let safe_name = Path::new(&file_name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("remote_archive.zip")
        .to_string();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let session_dir = remote_cache_root().join(format!("s_{pid}_{nanos}"));
    tokio::fs::create_dir_all(&session_dir)
        .await
        .map_err(|e| format!("Failed to create remote archive cache dir: {e}"))?;
    Ok(session_dir.join(safe_name).to_string_lossy().to_string())
}

/// 清理指定远程会话的本地临时缓存目录（仅限 veloterm-archive-cache 内）。
#[tauri::command]
pub async fn archive_editor_cleanup_remote_cache(local_path: String) -> Result<(), String> {
    let target = PathBuf::from(local_path.trim());
    let root = remote_cache_root();
    if let Some(parent) = target.parent()
        && parent.starts_with(&root)
        && parent != root
    {
        let _ = tokio::fs::remove_dir_all(parent).await;
    }
    Ok(())
}

/// 应用启动时清理上次异常退出遗留的孤儿临时缓存目录。
pub fn cleanup_orphan_archive_caches() {
    let root = remote_cache_root();
    if !root.exists() {
        return;
    }
    if let Ok(entries) = std::fs::read_dir(&root) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
            } else {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}

#[tauri::command]
pub async fn archive_editor_pick_archive() -> Result<Option<String>, String> {
    let file = rfd::AsyncFileDialog::new()
        .add_filter(
            "Archives",
            &["zip", "jar", "war", "ear", "apk", "tar", "gz", "tgz", "7z", "rar"],
        )
        .pick_file()
        .await;
    Ok(file.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn archive_editor_pick_replacement_file() -> Result<Option<String>, String> {
    let file = rfd::AsyncFileDialog::new().pick_file().await;
    Ok(file.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn archive_editor_pick_save_path(suggested_name: String) -> Result<Option<String>, String> {
    let file = rfd::AsyncFileDialog::new()
        .set_file_name(&suggested_name)
        .save_file()
        .await;
    Ok(file.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn archive_editor_open(path: String) -> Result<ArchiveOverview, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        return Err("Archive path is empty".to_string());
    }
    tokio::task::spawn_blocking(move || open_archive_sync(Path::new(&trimmed)))
        .await
        .map_err(|e| format!("Failed to join archive task: {e}"))?
}

#[tauri::command]
pub async fn archive_editor_read_entry_text(
    archive_path: String,
    entry_path: String,
) -> Result<ArchiveEntryTextPayload, String> {
    tokio::task::spawn_blocking(move || {
        read_entry_text_sync(Path::new(&archive_path), &entry_path)
    })
    .await
    .map_err(|e| format!("Failed to join read entry task: {e}"))?
}

#[tauri::command]
pub async fn archive_editor_extract_entry(
    archive_path: String,
    entry_path: String,
    dest_path: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        extract_entry_sync(Path::new(&archive_path), &entry_path, Path::new(&dest_path))
    })
    .await
    .map_err(|e| format!("Failed to join extract task: {e}"))?
}

#[tauri::command]
pub async fn archive_editor_apply_changes(
    changes: ArchiveChangeSet,
) -> Result<ArchiveApplyResult, String> {
    tokio::task::spawn_blocking(move || apply_changes_sync(&changes))
        .await
        .map_err(|e| format!("Failed to join apply changes task: {e}"))?
}

struct FlatArchiveItem {
    path: String,
    name: String,
    is_dir: bool,
    size: u64,
    compressed_size: u64,
}

fn normalize_entry_path(raw: &str) -> String {
    raw.trim_start_matches("./")
        .trim_end_matches('/')
        .replace('\\', "/")
}

fn build_archive_tree(items: Vec<FlatArchiveItem>) -> Vec<ArchiveEntryNode> {
    struct DirNode {
        name: String,
        path: String,
        sub_dirs: BTreeMap<String, DirNode>,
        files: Vec<ArchiveEntryNode>,
    }

    impl DirNode {
        fn new(name: String, path: String) -> Self {
            Self {
                name,
                path,
                sub_dirs: BTreeMap::new(),
                files: Vec::new(),
            }
        }

        fn insert_file(&mut self, parts: &[String], item: FlatArchiveItem) {
            if parts.len() <= 1 {
                self.files.push(ArchiveEntryNode {
                    path: item.path,
                    name: item.name,
                    is_dir: false,
                    size: item.size,
                    compressed_size: item.compressed_size,
                    children: Vec::new(),
                });
                return;
            }
            let dir_name = &parts[0];
            let next_path = if self.path.is_empty() {
                dir_name.clone()
            } else {
                format!("{}/{}", self.path, dir_name)
            };
            let child = self
                .sub_dirs
                .entry(dir_name.clone())
                .or_insert_with(|| DirNode::new(dir_name.clone(), next_path));
            if let Some(rest) = parts.get(1..) {
                child.insert_file(rest, item);
            }
        }

        fn into_nodes(mut self) -> Vec<ArchiveEntryNode> {
            let mut list = Vec::new();
            for (_k, sub) in self.sub_dirs {
                let path = sub.path.clone();
                let name = sub.name.clone();
                let children = sub.into_nodes();
                list.push(ArchiveEntryNode {
                    path,
                    name,
                    is_dir: true,
                    size: 0,
                    compressed_size: 0,
                    children,
                });
            }
            self.files.sort_by(|a, b| a.name.cmp(&b.name));
            list.append(&mut self.files);
            list
        }
    }

    let mut root = DirNode::new(String::new(), String::new());
    for item in items {
        let path_str = item.path.clone();
        if item.is_dir {
            let mut cur = &mut root;
            let mut p = String::new();
            for part in path_str.split('/') {
                if part.is_empty() {
                    continue;
                }
                if !p.is_empty() {
                    p.push('/');
                }
                p.push_str(part);
                cur = cur
                    .sub_dirs
                    .entry(part.to_string())
                    .or_insert_with(|| DirNode::new(part.to_string(), p.clone()));
            }
        } else {
            let parts: Vec<String> = path_str
                .split('/')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect();
            if !parts.is_empty() {
                root.insert_file(&parts, item);
            }
        }
    }
    root.into_nodes()
}

fn open_archive_sync(path: &Path) -> Result<ArchiveOverview, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("Failed to access archive '{}': {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("'{}' is not a file", path.display()));
    }
    let file_size = meta.len();
    let format = ArchiveFormat::from_path(path)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("archive")
        .to_string();

    let mut items = Vec::new();
    let mut total_files = 0usize;

    match format {
        ArchiveFormat::Zip => {
            let file = File::open(path).map_err(|e| format!("Failed to open zip: {e}"))?;
            let mut archive =
                ZipArchive::new(BufReader::new(file)).map_err(|e| format!("Invalid zip: {e}"))?;
            for i in 0..archive.len() {
                let entry = match archive.by_index_raw(i) {
                    Ok(e) => e,
                    Err(_) => continue,
                };
                let raw_name = match entry.name() {
                    Ok(n) => n.to_string(),
                    Err(_) => continue,
                };
                let is_dir = entry.is_dir() || raw_name.ends_with('/');
                let norm = normalize_entry_path(&raw_name);
                if norm.is_empty() {
                    continue;
                }
                if !is_dir {
                    total_files += 1;
                }
                let name = norm.rsplit('/').next().unwrap_or(&norm).to_string();
                items.push(FlatArchiveItem {
                    path: norm,
                    name,
                    is_dir,
                    size: entry.size(),
                    compressed_size: entry.compressed_size(),
                });
            }
        }
        ArchiveFormat::Tar => {
            let file = File::open(path).map_err(|e| format!("Failed to open tar: {e}"))?;
            let mut archive = tar::Archive::new(BufReader::new(file));
            collect_tar_items(&mut archive, &mut items, &mut total_files)?;
        }
        ArchiveFormat::TarGz => {
            let file = File::open(path).map_err(|e| format!("Failed to open tar.gz: {e}"))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            let mut archive = tar::Archive::new(decoder);
            collect_tar_items(&mut archive, &mut items, &mut total_files)?;
        }
        ArchiveFormat::SevenZ => {
            let reader =
                sevenz_rust2::ArchiveReader::open(path, sevenz_rust2::Password::empty())
                    .map_err(|e| format!("Failed to open 7z archive: {e}"))?;
            for entry in &reader.archive().files {
                let norm = normalize_entry_path(&entry.name);
                if norm.is_empty() {
                    continue;
                }
                let is_dir = entry.is_directory;
                if !is_dir {
                    total_files += 1;
                }
                let name = norm.rsplit('/').next().unwrap_or(&norm).to_string();
                items.push(FlatArchiveItem {
                    path: norm,
                    name,
                    is_dir,
                    size: entry.size,
                    compressed_size: entry.compressed_size,
                });
            }
        }
        ArchiveFormat::Rar => {
            let archive = unrar::Archive::new(path)
                .open_for_listing()
                .map_err(|e| format!("Failed to open rar archive: {e}"))?;
            for entry_res in archive {
                let header = match entry_res {
                    Ok(h) => h,
                    Err(_) => continue,
                };
                let raw_path = header.filename.to_string_lossy().to_string();
                let is_dir = header.is_directory();
                let norm = normalize_entry_path(&raw_path);
                if norm.is_empty() {
                    continue;
                }
                if !is_dir {
                    total_files += 1;
                }
                let name = norm.rsplit('/').next().unwrap_or(&norm).to_string();
                items.push(FlatArchiveItem {
                    path: norm,
                    name,
                    is_dir,
                    size: header.unpacked_size,
                    compressed_size: header.unpacked_size,
                });
            }
        }
    }

    Ok(ArchiveOverview {
        file_path: path.to_string_lossy().to_string(),
        file_name,
        file_size,
        format: format.label(path),
        read_only: format == ArchiveFormat::Rar,
        total_files,
        tree: build_archive_tree(items),
    })
}

fn collect_tar_items<R: Read>(
    archive: &mut tar::Archive<R>,
    items: &mut Vec<FlatArchiveItem>,
    total_files: &mut usize,
) -> Result<(), String> {
    let entries = archive
        .entries()
        .map_err(|e| format!("Failed to read tar entries: {e}"))?;
    for entry_res in entries {
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let header = entry.header();
        let entry_type = header.entry_type();
        let raw_path = match entry.path() {
            Ok(p) => p.to_string_lossy().to_string(),
            Err(_) => continue,
        };
        let is_dir = entry_type.is_dir() || raw_path.ends_with('/');
        let norm = normalize_entry_path(&raw_path);
        if norm.is_empty() {
            continue;
        }
        if !is_dir {
            *total_files += 1;
        }
        let size = header.size().unwrap_or(0);
        let name = norm.rsplit('/').next().unwrap_or(&norm).to_string();
        items.push(FlatArchiveItem {
            path: norm,
            name,
            is_dir,
            size,
            compressed_size: size,
        });
    }
    Ok(())
}

fn read_entry_bytes_sync(archive_path: &Path, entry_path: &str) -> Result<Vec<u8>, String> {
    read_entry_bytes_sync_limited(archive_path, entry_path, MAX_ARCHIVE_ENTRY_READ_BYTES)
}

fn read_entry_bytes_sync_limited(
    archive_path: &Path,
    entry_path: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let target = normalize_entry_path(entry_path);
    let format = ArchiveFormat::from_path(archive_path)?;
    let too_large = |size: u64| {
        format!(
            "Entry '{entry_path}' exceeds the {} MiB entry size limit (size: {size} bytes)",
            max_bytes / (1024 * 1024)
        )
    };

    match format {
        ArchiveFormat::Zip => {
            let file = File::open(archive_path).map_err(|e| format!("Failed to open zip: {e}"))?;
            let mut archive =
                ZipArchive::new(BufReader::new(file)).map_err(|e| format!("Invalid zip: {e}"))?;
            for i in 0..archive.len() {
                let mut entry = archive
                    .by_index(i)
                    .map_err(|e| format!("Failed to read zip entry: {e}"))?;
                let entry_name = match entry.name() {
                    Ok(n) => n.to_string(),
                    Err(_) => continue,
                };
                if normalize_entry_path(&entry_name) == target {
                    if entry.is_dir() {
                        return Err("Cannot read a directory entry".to_string());
                    }
                    // 先看声明大小（不信任 zip 头做预分配），再限量读取防 zip 炸弹
                    let declared = entry.size();
                    if declared > max_bytes {
                        return Err(too_large(declared));
                    }
                    let mut buf = Vec::with_capacity((declared as usize).min(1024 * 1024));
                    (&mut entry)
                        .take(max_bytes + 1)
                        .read_to_end(&mut buf)
                        .map_err(|e| format!("Failed to decompress entry: {e}"))?;
                    if buf.len() as u64 > max_bytes {
                        return Err(too_large(buf.len() as u64));
                    }
                    return Ok(buf);
                }
            }
            Err(format!("Entry '{target}' not found in archive"))
        }
        ArchiveFormat::Tar => {
            let file = File::open(archive_path).map_err(|e| format!("Failed to open tar: {e}"))?;
            let mut archive = tar::Archive::new(BufReader::new(file));
            read_tar_entry_bytes(&mut archive, &target, max_bytes)
        }
        ArchiveFormat::TarGz => {
            let file =
                File::open(archive_path).map_err(|e| format!("Failed to open tar.gz: {e}"))?;
            let decoder = GzDecoder::new(BufReader::new(file));
            let mut archive = tar::Archive::new(decoder);
            read_tar_entry_bytes(&mut archive, &target, max_bytes)
        }
        ArchiveFormat::SevenZ => {
            let mut reader = sevenz_rust2::ArchiveReader::open(
                archive_path,
                sevenz_rust2::Password::empty(),
            )
            .map_err(|e| format!("Failed to open 7z archive: {e}"))?;
            let mut matched_raw_name: Option<String> = None;
            for entry in &reader.archive().files {
                if normalize_entry_path(&entry.name) == target {
                    if entry.is_directory {
                        return Err("Cannot read a directory entry".to_string());
                    }
                    if entry.size > max_bytes {
                        return Err(too_large(entry.size));
                    }
                    matched_raw_name = Some(entry.name.clone());
                    break;
                }
            }
            let raw_name = matched_raw_name
                .ok_or_else(|| format!("Entry '{target}' not found in archive"))?;
            let bytes = reader
                .read_file(&raw_name)
                .map_err(|e| format!("Failed to read 7z entry '{target}': {e}"))?;
            if bytes.len() as u64 > max_bytes {
                return Err(too_large(bytes.len() as u64));
            }
            Ok(bytes)
        }
        ArchiveFormat::Rar => {
            let mut cursor = unrar::Archive::new(archive_path)
                .open_for_processing()
                .map_err(|e| format!("Failed to open rar archive: {e}"))?;
            while let Some(header_state) = cursor
                .read_header()
                .map_err(|e| format!("Failed to read rar header: {e}"))?
            {
                let norm = normalize_entry_path(&header_state.entry().filename.to_string_lossy());
                if norm == target {
                    if header_state.entry().is_directory() {
                        return Err("Cannot read a directory entry".to_string());
                    }
                    let declared = header_state.entry().unpacked_size;
                    if declared > max_bytes {
                        return Err(too_large(declared));
                    }
                    let (bytes, _rest) = header_state
                        .read()
                        .map_err(|e| format!("Failed to decompress rar entry '{target}': {e}"))?;
                    if bytes.len() as u64 > max_bytes {
                        return Err(too_large(bytes.len() as u64));
                    }
                    return Ok(bytes);
                }
                cursor = header_state
                    .skip()
                    .map_err(|e| format!("Failed to skip rar entry: {e}"))?;
            }
            Err(format!("Entry '{target}' not found in archive"))
        }
    }
}

fn read_tar_entry_bytes<R: Read>(
    archive: &mut tar::Archive<R>,
    target: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, String> {
    let entries = archive
        .entries()
        .map_err(|e| format!("Failed to read tar entries: {e}"))?;
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("Failed to read tar entry: {e}"))?;
        let norm = entry
            .path()
            .map(|p| normalize_entry_path(&p.to_string_lossy()))
            .unwrap_or_default();
        if norm == target {
            if entry.header().entry_type().is_dir() {
                return Err("Cannot read a directory entry".to_string());
            }
            let declared = entry.header().size().unwrap_or(0);
            if declared > max_bytes {
                return Err(format!(
                    "Entry '{target}' exceeds the {} MiB entry size limit (size: {declared} bytes)",
                    max_bytes / (1024 * 1024)
                ));
            }
            let mut buf = Vec::with_capacity((declared as usize).min(1024 * 1024));
            entry
                .take(max_bytes + 1)
                .read_to_end(&mut buf)
                .map_err(|e| format!("Failed to read tar entry bytes: {e}"))?;
            if buf.len() as u64 > max_bytes {
                return Err(format!(
                    "Entry '{target}' exceeds the {} MiB entry size limit (size: {} bytes)",
                    max_bytes / (1024 * 1024),
                    buf.len()
                ));
            }
            return Ok(buf);
        }
    }
    Err(format!("Entry '{target}' not found in archive"))
}

fn read_entry_text_sync(
    archive_path: &Path,
    entry_path: &str,
) -> Result<ArchiveEntryTextPayload, String> {
    // 限量读取（上限 5MiB+1）：不把超大条目整块读进内存后再报超限
    let bytes = read_entry_bytes_sync_limited(
        archive_path,
        entry_path,
        MAX_EDITABLE_FILE_SIZE_BYTES + 1,
    )?;
    let size = bytes.len() as u64;
    if size > MAX_EDITABLE_FILE_SIZE_BYTES {
        let max_mb = MAX_EDITABLE_FILE_SIZE_BYTES / (1024 * 1024);
        return Err(format!(
            "Entry '{entry_path}' exceeds the {max_mb} MiB editable text limit"
        ));
    }

    let norm = normalize_entry_path(entry_path);
    let name = norm.rsplit('/').next().unwrap_or(&norm).to_string();
    let head_len = bytes.len().min(512);
    let head = bytes.get(..head_len).unwrap_or(&bytes);
    if !is_editable_text(Some(&name), head) {
        return Err(format!(
            "Entry '{name}' appears to be binary; use Replace File instead"
        ));
    }

    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    let content = match std::str::from_utf8(body) {
        Ok(s) => s.to_string(),
        Err(_) => String::from_utf8_lossy(body).into_owned(),
    };

    Ok(ArchiveEntryTextPayload {
        path: norm,
        name,
        content,
        size,
    })
}

fn extract_entry_sync(
    archive_path: &Path,
    entry_path: &str,
    dest_path: &Path,
) -> Result<(), String> {
    let bytes = read_entry_bytes_sync(archive_path, entry_path)?;
    std::fs::write(dest_path, &bytes)
        .map_err(|e| format!("Failed to write '{}': {e}", dest_path.display()))
}

fn is_deleted(entry_path: &str, deleted: &[String]) -> bool {
    deleted.iter().any(|del| {
        entry_path == del
            || (entry_path.len() > del.len()
                && entry_path.starts_with(del)
                && entry_path.as_bytes().get(del.len()) == Some(&b'/'))
    })
}

fn build_temp_archive_path(archive_path: &Path) -> PathBuf {
    let parent = archive_path.parent().unwrap_or_else(|| Path::new("."));
    let file_name = archive_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("archive");
    let pid = std::process::id();
    parent.join(format!(".{file_name}.veloterm_tmp_{pid}"))
}

fn apply_changes_sync(changes: &ArchiveChangeSet) -> Result<ArchiveApplyResult, String> {
    let archive_path = Path::new(&changes.archive_path);
    let format = ArchiveFormat::from_path(archive_path)?;
    if format == ArchiveFormat::Rar {
        return Err("RAR archives are read-only and cannot be modified in-place".to_string());
    }

    let deleted: Vec<String> = changes
        .deleted_paths
        .iter()
        .map(|p| normalize_entry_path(p))
        .filter(|p| !p.is_empty())
        .collect();

    let mut edited_map: HashMap<String, Vec<u8>> = HashMap::new();
    for item in &changes.edited_texts {
        let p = normalize_entry_path(&item.path);
        if !p.is_empty() {
            edited_map.insert(p, item.content.as_bytes().to_vec());
        }
    }

    let mut replaced_map: HashMap<String, Vec<u8>> = HashMap::new();
    for item in &changes.replaced_files {
        let p = normalize_entry_path(&item.entry_path);
        if p.is_empty() {
            continue;
        }
        let bytes = std::fs::read(&item.local_file_path).map_err(|e| {
            format!(
                "Failed to read replacement file '{}': {e}",
                item.local_file_path
            )
        })?;
        replaced_map.insert(p, bytes);
    }

    let tmp_path = build_temp_archive_path(archive_path);

    let write_res = match format {
        ArchiveFormat::Zip => write_updated_zip(
            archive_path,
            &tmp_path,
            &deleted,
            &edited_map,
            &replaced_map,
        ),
        ArchiveFormat::Tar => write_updated_tar(
            archive_path,
            &tmp_path,
            false,
            &deleted,
            &edited_map,
            &replaced_map,
        ),
        ArchiveFormat::TarGz => write_updated_tar(
            archive_path,
            &tmp_path,
            true,
            &deleted,
            &edited_map,
            &replaced_map,
        ),
        ArchiveFormat::SevenZ => write_updated_7z(
            archive_path,
            &tmp_path,
            &deleted,
            &edited_map,
            &replaced_map,
        ),
        ArchiveFormat::Rar => {
            return Err("RAR archives are read-only and cannot be modified in-place".to_string());
        }
    };

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }

    let mut backup_path: Option<String> = None;
    if changes.backup_bak {
        let bak = PathBuf::from(format!("{}.bak", archive_path.display()));
        std::fs::copy(archive_path, &bak).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            format!("Failed to create backup '{}': {e}", bak.display())
        })?;
        backup_path = Some(bak.to_string_lossy().to_string());
    }

    if let Err(e) = std::fs::rename(&tmp_path, archive_path) {
        // Windows 跨卷或目标被占用时 fallback 复制覆盖
        if let Err(copy_err) = std::fs::copy(&tmp_path, archive_path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "Failed to replace archive '{}': rename={e}, copy={copy_err}",
                archive_path.display()
            ));
        }
        let _ = std::fs::remove_file(&tmp_path);
    }

    let overview = open_archive_sync(archive_path)?;
    Ok(ArchiveApplyResult {
        overview,
        backup_path,
    })
}

fn write_updated_zip(
    src_path: &Path,
    tmp_path: &Path,
    deleted: &[String],
    edited_map: &HashMap<String, Vec<u8>>,
    replaced_map: &HashMap<String, Vec<u8>>,
) -> Result<(), String> {
    let src_file = File::open(src_path).map_err(|e| format!("Failed to open zip: {e}"))?;
    let mut archive =
        ZipArchive::new(BufReader::new(src_file)).map_err(|e| format!("Invalid zip: {e}"))?;

    let dst_file = File::create(tmp_path).map_err(|e| format!("Failed to create temp zip: {e}"))?;
    let mut writer = ZipWriter::new(BufWriter::new(dst_file));
    let mut written_paths: HashSet<String> = HashSet::new();

    // JAR / WAR / EAR 等 Java 归档写回修改/替换/新增条目时统一使用 Stored（零压缩）
    let lower_name = src_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_lowercase();
    let force_stored = lower_name.ends_with(".jar")
        || lower_name.ends_with(".war")
        || lower_name.ends_with(".ear");

    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read zip entry {i}: {e}"))?;
        let raw_name = entry
            .name()
            .map(|n| n.to_string())
            .map_err(|e| format!("Invalid zip entry name at {i}: {e}"))?;
        let norm = normalize_entry_path(&raw_name);

        if norm.is_empty() || is_deleted(&norm, deleted) {
            continue;
        }

        if let Some(new_bytes) = replaced_map.get(&norm).or_else(|| edited_map.get(&norm)) {
            let method = if force_stored || entry.compression() == CompressionMethod::Stored {
                CompressionMethod::Stored
            } else {
                CompressionMethod::Deflated
            };
            let opts = SimpleFileOptions::default().compression_method(method);
            drop(entry);
            writer
                .start_file(&norm, opts)
                .map_err(|e| format!("Failed to start zip entry '{norm}': {e}"))?;
            writer
                .write_all(new_bytes)
                .map_err(|e| format!("Failed to write zip entry '{norm}': {e}"))?;
            written_paths.insert(norm);
        } else {
            // 未修改条目：零重压缩原样拷贝（保留 Stored 嵌套 JAR 结构与权限）
            writer
                .raw_copy_file(entry)
                .map_err(|e| format!("Failed to copy zip entry '{raw_name}': {e}"))?;
            written_paths.insert(norm);
        }
    }

    // 写入新增条目（replaced_map 优先于 edited_map）
    let default_method = if force_stored {
        CompressionMethod::Stored
    } else {
        CompressionMethod::Deflated
    };
    let default_opts = SimpleFileOptions::default().compression_method(default_method);
    for (path, bytes) in replaced_map {
        if !written_paths.contains(path) && !is_deleted(path, deleted) {
            writer
                .start_file(path, default_opts)
                .map_err(|e| format!("Failed to add zip entry '{path}': {e}"))?;
            writer
                .write_all(bytes)
                .map_err(|e| format!("Failed to write zip entry '{path}': {e}"))?;
            written_paths.insert(path.clone());
        }
    }
    for (path, bytes) in edited_map {
        if !written_paths.contains(path) && !is_deleted(path, deleted) {
            writer
                .start_file(path, default_opts)
                .map_err(|e| format!("Failed to add zip entry '{path}': {e}"))?;
            writer
                .write_all(bytes)
                .map_err(|e| format!("Failed to write zip entry '{path}': {e}"))?;
            written_paths.insert(path.clone());
        }
    }

    writer
        .finish()
        .map_err(|e| format!("Failed to finalize zip archive: {e}"))?;
    Ok(())
}

fn write_updated_tar(
    src_path: &Path,
    tmp_path: &Path,
    gzip: bool,
    deleted: &[String],
    edited_map: &HashMap<String, Vec<u8>>,
    replaced_map: &HashMap<String, Vec<u8>>,
) -> Result<(), String> {
    let src_file = File::open(src_path).map_err(|e| format!("Failed to open tar: {e}"))?;
    let dst_file = File::create(tmp_path).map_err(|e| format!("Failed to create temp tar: {e}"))?;

    if gzip {
        let decoder = GzDecoder::new(BufReader::new(src_file));
        let mut archive = tar::Archive::new(decoder);
        let encoder = GzEncoder::new(BufWriter::new(dst_file), Compression::default());
        let mut builder = tar::Builder::new(encoder);
        rewrite_tar_stream(&mut archive, &mut builder, deleted, edited_map, replaced_map)?;
        let encoder = builder
            .into_inner()
            .map_err(|e| format!("Failed to finish tar builder: {e}"))?;
        encoder
            .finish()
            .map_err(|e| format!("Failed to finish gzip stream: {e}"))?;
    } else {
        let mut archive = tar::Archive::new(BufReader::new(src_file));
        let mut builder = tar::Builder::new(BufWriter::new(dst_file));
        rewrite_tar_stream(&mut archive, &mut builder, deleted, edited_map, replaced_map)?;
        builder
            .finish()
            .map_err(|e| format!("Failed to finish tar archive: {e}"))?;
    }

    Ok(())
}

fn rewrite_tar_stream<R: Read, W: Write>(
    archive: &mut tar::Archive<R>,
    builder: &mut tar::Builder<W>,
    deleted: &[String],
    edited_map: &HashMap<String, Vec<u8>>,
    replaced_map: &HashMap<String, Vec<u8>>,
) -> Result<(), String> {
    let mut written_paths: HashSet<String> = HashSet::new();
    let entries = archive
        .entries()
        .map_err(|e| format!("Failed to read tar entries: {e}"))?;

    for entry_res in entries {
        let mut entry = entry_res.map_err(|e| format!("Failed to read tar entry: {e}"))?;
        let raw_path = entry
            .path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let norm = normalize_entry_path(&raw_path);
        if norm.is_empty() || is_deleted(&norm, deleted) {
            continue;
        }

        if let Some(new_bytes) = replaced_map.get(&norm).or_else(|| edited_map.get(&norm)) {
            let mut header = tar::Header::new_gnu();
            let mode = entry.header().mode().unwrap_or(0o644);
            header.set_mode(mode);
            header.set_size(new_bytes.len() as u64);
            header.set_cksum();
            builder
                .append_data(&mut header, &norm, new_bytes.as_slice())
                .map_err(|e| format!("Failed to write tar entry '{norm}': {e}"))?;
            written_paths.insert(norm);
        } else {
            let mut header = entry.header().clone();
            let mut buf = Vec::new();
            entry
                .read_to_end(&mut buf)
                .map_err(|e| format!("Failed to read tar entry '{norm}': {e}"))?;
            header.set_size(buf.len() as u64);
            header.set_cksum();
            builder
                .append_data(&mut header, &raw_path, buf.as_slice())
                .map_err(|e| format!("Failed to copy tar entry '{norm}': {e}"))?;
            written_paths.insert(norm);
        }
    }

    for (path, bytes) in replaced_map {
        if !written_paths.contains(path) && !is_deleted(path, deleted) {
            append_new_tar_file(builder, path, bytes)?;
            written_paths.insert(path.clone());
        }
    }
    for (path, bytes) in edited_map {
        if !written_paths.contains(path) && !is_deleted(path, deleted) {
            append_new_tar_file(builder, path, bytes)?;
            written_paths.insert(path.clone());
        }
    }

    Ok(())
}

fn append_new_tar_file<W: Write>(
    builder: &mut tar::Builder<W>,
    path: &str,
    bytes: &[u8],
) -> Result<(), String> {
    let mut header = tar::Header::new_gnu();
    header.set_mode(0o644);
    header.set_size(bytes.len() as u64);
    header.set_cksum();
    builder
        .append_data(&mut header, path, bytes)
        .map_err(|e| format!("Failed to add tar entry '{path}': {e}"))
}

fn write_updated_7z(
    src_path: &Path,
    tmp_path: &Path,
    deleted: &[String],
    edited_map: &HashMap<String, Vec<u8>>,
    replaced_map: &HashMap<String, Vec<u8>>,
) -> Result<(), String> {
    let mut reader =
        sevenz_rust2::ArchiveReader::open(src_path, sevenz_rust2::Password::empty())
            .map_err(|e| format!("Failed to open 7z archive: {e}"))?;
    let mut writer = sevenz_rust2::ArchiveWriter::create(tmp_path)
        .map_err(|e| format!("Failed to create temp 7z archive: {e}"))?;
    let mut written_paths: HashSet<String> = HashSet::new();

    reader
        .for_each_entries(|entry, entry_reader| {
            let norm = normalize_entry_path(&entry.name);
            if norm.is_empty() || is_deleted(&norm, deleted) {
                return Ok(true);
            }
            if entry.is_directory {
                writer.push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_directory(&norm),
                    None::<&[u8]>,
                )?;
                written_paths.insert(norm);
                return Ok(true);
            }

            if let Some(new_bytes) = replaced_map.get(&norm).or_else(|| edited_map.get(&norm)) {
                writer.push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file(&norm),
                    Some(new_bytes.as_slice()),
                )?;
            } else {
                writer.push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file(&norm),
                    Some(entry_reader),
                )?;
            }
            written_paths.insert(norm);
            Ok(true)
        })
        .map_err(|e| format!("Failed to rewrite 7z entries: {e}"))?;

    for (path, bytes) in replaced_map {
        if !written_paths.contains(path) && !is_deleted(path, deleted) {
            writer
                .push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file(path),
                    Some(bytes.as_slice()),
                )
                .map_err(|e| format!("Failed to add 7z entry '{path}': {e}"))?;
            written_paths.insert(path.clone());
        }
    }
    for (path, bytes) in edited_map {
        if !written_paths.contains(path) && !is_deleted(path, deleted) {
            writer
                .push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file(path),
                    Some(bytes.as_slice()),
                )
                .map_err(|e| format!("Failed to add 7z entry '{path}': {e}"))?;
            written_paths.insert(path.clone());
        }
    }

    writer
        .finish()
        .map_err(|e| format!("Failed to finalize 7z archive: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jar_preserves_stored_entry_and_applies_edit_delete_replace_add_with_bak() {
        let dir = std::env::temp_dir().join("veloterm_archive_editor_jar_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let jar_path = dir.join("app.jar");
        let replacement_src = dir.join("new_logo.bin");
        std::fs::write(&replacement_src, b"PNG_NEW_DATA").unwrap();

        // 构造测试 JAR：包含 Stored 的嵌套 jar、Deflated 的配置、待删文件、待替换文件
        {
            let f = File::create(&jar_path).unwrap();
            let mut zw = ZipWriter::new(f);
            let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            let deflated =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

            zw.start_file("BOOT-INF/lib/dep.jar", stored).unwrap();
            zw.write_all(b"PK_STORED_NESTED_JAR_BYTES").unwrap();

            zw.start_file("BOOT-INF/classes/application.yml", deflated)
                .unwrap();
            zw.write_all(b"server:\n  port: 8080\n").unwrap();

            zw.start_file("BOOT-INF/classes/old.txt", deflated).unwrap();
            zw.write_all(b"delete me").unwrap();

            zw.start_file("BOOT-INF/classes/logo.png", deflated).unwrap();
            zw.write_all(b"OLD_PNG").unwrap();

            zw.finish().unwrap();
        }

        let overview = open_archive_sync(&jar_path).unwrap();
        assert_eq!(overview.format, "jar");
        assert_eq!(overview.total_files, 4);

        let text =
            read_entry_text_sync(&jar_path, "BOOT-INF/classes/application.yml").unwrap();
        assert_eq!(text.content, "server:\n  port: 8080\n");

        // 提交变更集：修改 yml、删除 old.txt、替换 logo.png、新增 extra.properties、开启 .bak
        let res = apply_changes_sync(&ArchiveChangeSet {
            archive_path: jar_path.to_string_lossy().to_string(),
            backup_bak: true,
            deleted_paths: vec!["BOOT-INF/classes/old.txt".to_string()],
            edited_texts: vec![
                EditedTextEntry {
                    path: "BOOT-INF/classes/application.yml".to_string(),
                    content: "server:\n  port: 9090\n".to_string(),
                },
                EditedTextEntry {
                    path: "BOOT-INF/classes/extra.properties".to_string(),
                    content: "feature.enabled=true\n".to_string(),
                },
            ],
            replaced_files: vec![ReplacedFileEntry {
                entry_path: "BOOT-INF/classes/logo.png".to_string(),
                local_file_path: replacement_src.to_string_lossy().to_string(),
            }],
        })
        .unwrap();

        assert!(res.backup_path.is_some());
        assert!(Path::new(res.backup_path.as_ref().unwrap()).exists());
        assert_eq!(res.overview.total_files, 4);

        // 校验 Stored 嵌套 jar 仍为 Stored，且 JAR 中修改/替换/新增条目也均为 Stored（无压缩）
        let f = File::open(&jar_path).unwrap();
        let mut za = ZipArchive::new(f).unwrap();
        let dep = za.by_name("BOOT-INF/lib/dep.jar").unwrap();
        assert_eq!(dep.compression(), CompressionMethod::Stored);
        drop(dep);
        let yml_entry = za.by_name("BOOT-INF/classes/application.yml").unwrap();
        assert_eq!(yml_entry.compression(), CompressionMethod::Stored);
        drop(yml_entry);
        let added_entry = za.by_name("BOOT-INF/classes/extra.properties").unwrap();
        assert_eq!(added_entry.compression(), CompressionMethod::Stored);
        drop(added_entry);

        assert!(za.by_name("BOOT-INF/classes/old.txt").is_err());
        let updated_yml =
            read_entry_text_sync(&jar_path, "BOOT-INF/classes/application.yml").unwrap();
        assert_eq!(updated_yml.content, "server:\n  port: 9090\n");
        let added_prop =
            read_entry_text_sync(&jar_path, "BOOT-INF/classes/extra.properties").unwrap();
        assert_eq!(added_prop.content, "feature.enabled=true\n");
        let replaced_logo = read_entry_bytes_sync(&jar_path, "BOOT-INF/classes/logo.png").unwrap();
        assert_eq!(replaced_logo, b"PNG_NEW_DATA");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tar_gz_applies_edit_delete_and_add() {
        let dir = std::env::temp_dir().join("veloterm_archive_editor_tgz_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let tgz_path = dir.join("bundle.tar.gz");
        {
            let f = File::create(&tgz_path).unwrap();
            let enc = GzEncoder::new(f, Compression::default());
            let mut builder = tar::Builder::new(enc);
            append_new_tar_file(&mut builder, "conf/app.conf", b"mode=dev\n").unwrap();
            append_new_tar_file(&mut builder, "conf/obsolete.conf", b"old\n").unwrap();
            let enc = builder.into_inner().unwrap();
            enc.finish().unwrap();
        }

        let res = apply_changes_sync(&ArchiveChangeSet {
            archive_path: tgz_path.to_string_lossy().to_string(),
            backup_bak: false,
            deleted_paths: vec!["conf/obsolete.conf".to_string()],
            edited_texts: vec![
                EditedTextEntry {
                    path: "conf/app.conf".to_string(),
                    content: "mode=prod\n".to_string(),
                },
                EditedTextEntry {
                    path: "conf/new.conf".to_string(),
                    content: "added=1\n".to_string(),
                },
            ],
            replaced_files: vec![],
        })
        .unwrap();

        assert!(res.backup_path.is_none());
        assert_eq!(res.overview.format, "tar.gz");
        assert_eq!(res.overview.total_files, 2);
        let conf = read_entry_text_sync(&tgz_path, "conf/app.conf").unwrap();
        assert_eq!(conf.content, "mode=prod\n");
        let added = read_entry_text_sync(&tgz_path, "conf/new.conf").unwrap();
        assert_eq!(added.content, "added=1\n");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sevenz_applies_edit_delete_replace_and_add() {
        let dir = std::env::temp_dir().join("veloterm_archive_editor_7z_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let sz_path = dir.join("bundle.7z");
        let replacement_src = dir.join("new_bin.dat");
        std::fs::write(&replacement_src, b"NEW_7Z_BYTES").unwrap();

        {
            let mut writer = sevenz_rust2::ArchiveWriter::create(&sz_path).unwrap();
            writer
                .push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file("conf/app.yml"),
                    Some(b"port: 8080\n".as_slice()),
                )
                .unwrap();
            writer
                .push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file("conf/remove.txt"),
                    Some(b"bye\n".as_slice()),
                )
                .unwrap();
            writer
                .push_archive_entry(
                    sevenz_rust2::ArchiveEntry::new_file("assets/bin.dat"),
                    Some(b"OLD_7Z_BYTES".as_slice()),
                )
                .unwrap();
            writer.finish().unwrap();
        }

        let overview = open_archive_sync(&sz_path).unwrap();
        assert_eq!(overview.format, "7z");
        assert_eq!(overview.total_files, 3);

        let res = apply_changes_sync(&ArchiveChangeSet {
            archive_path: sz_path.to_string_lossy().to_string(),
            backup_bak: false,
            deleted_paths: vec!["conf/remove.txt".to_string()],
            edited_texts: vec![
                EditedTextEntry {
                    path: "conf/app.yml".to_string(),
                    content: "port: 9090\n".to_string(),
                },
                EditedTextEntry {
                    path: "conf/added.txt".to_string(),
                    content: "hello 7z\n".to_string(),
                },
            ],
            replaced_files: vec![ReplacedFileEntry {
                entry_path: "assets/bin.dat".to_string(),
                local_file_path: replacement_src.to_string_lossy().to_string(),
            }],
        })
        .unwrap();

        assert_eq!(res.overview.format, "7z");
        assert_eq!(res.overview.total_files, 3);
        let yml = read_entry_text_sync(&sz_path, "conf/app.yml").unwrap();
        assert_eq!(yml.content, "port: 9090\n");
        let added = read_entry_text_sync(&sz_path, "conf/added.txt").unwrap();
        assert_eq!(added.content, "hello 7z\n");
        let bin = read_entry_bytes_sync(&sz_path, "assets/bin.dat").unwrap();
        assert_eq!(bin, b"NEW_7Z_BYTES");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
