//! 全量配置加密备份与迁移（.vtbak）：
//! 使用 PBKDF2-HMAC-SHA256 (100,000 次迭代) + AES-256-GCM 加密导出与恢复 SQLite 配置表。

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use hmac::Hmac;
use rusqlite::{Connection, types::ValueRef};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::BTreeMap;
use std::path::Path;
use tauri::State;

use crate::db::DbPool;

const MAGIC: &[u8; 6] = b"VTBAK1";
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const PBKDF2_ITERS: u32 = 100_000;

const BACKUP_TABLES: &[&str] = &[
    "app_kv",
    "groups",
    "hosts",
    "host_groups",
    "known_hosts",
    "port_forwards",
    "relays",
    "zk_hosts",
    "zk_credentials",
    "grpc_tls_profiles",
    "db_connections",
    "scheduled_tasks",
    "webhook_rules",
    "webhook_settings",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupPayload {
    version: u32,
    created_at: i64,
    tables: BTreeMap<String, Vec<serde_json::Map<String, serde_json::Value>>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub created_at: i64,
    pub total_records: usize,
    pub table_counts: BTreeMap<String, usize>,
}

fn derive_key(password: &str, salt: &[u8]) -> [u8; 32] {
    let mut key = [0u8; 32];
    let _ = pbkdf2::pbkdf2::<Hmac<Sha256>>(password.as_bytes(), salt, PBKDF2_ITERS, &mut key);
    key
}

fn encrypt_bytes(plaintext: &[u8], password: &str) -> Result<Vec<u8>, String> {
    if password.is_empty() {
        return Err("Backup password cannot be empty".to_string());
    }
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rand::fill(&mut salt);
    rand::fill(&mut nonce_bytes);

    let key = derive_key(password, &salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("Cipher init failed: {e}"))?;
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(nonce, plaintext)
        .map_err(|e| format!("Encryption failed: {e}"))?;

    let mut out = Vec::with_capacity(MAGIC.len() + SALT_LEN + NONCE_LEN + ciphertext.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&salt);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

fn decrypt_bytes(blob: &[u8], password: &str) -> Result<Vec<u8>, String> {
    let header_len = MAGIC.len() + SALT_LEN + NONCE_LEN;
    if blob.len() <= header_len || &blob[..MAGIC.len()] != MAGIC {
        return Err("Invalid .vtbak backup file format".to_string());
    }
    let salt = &blob[MAGIC.len()..MAGIC.len() + SALT_LEN];
    let nonce_bytes = &blob[MAGIC.len() + SALT_LEN..header_len];
    let ciphertext = &blob[header_len..];

    let key = derive_key(password, salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("Cipher init failed: {e}"))?;
    let nonce = Nonce::from_slice(nonce_bytes);
    cipher
        .decrypt(nonce, ciphertext)
        .map_err(|_| "Decryption failed: incorrect password or corrupted backup file".to_string())
}

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1",
        [table],
        |_| Ok(true),
    )
    .unwrap_or(false)
}

fn export_tables_from_conn(conn: &Connection) -> Result<BackupPayload, String> {
    let mut tables = BTreeMap::new();
    for &table in BACKUP_TABLES {
        if !table_exists(conn, table) {
            continue;
        }
        let sql = format!("SELECT * FROM {table}");
        let mut stmt = conn
            .prepare(&sql)
            .map_err(|e| format!("Failed to prepare export for {table}: {e}"))?;
        let col_names: Vec<String> = stmt.column_names().iter().map(|s| s.to_string()).collect();
        let mut rows_out = Vec::new();
        let mut rows = stmt
            .query([])
            .map_err(|e| format!("Failed to query {table}: {e}"))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| format!("Failed to read row from {table}: {e}"))?
        {
            let mut obj = serde_json::Map::new();
            for (idx, col) in col_names.iter().enumerate() {
                let val = match row.get_ref(idx) {
                    Ok(ValueRef::Null) => serde_json::Value::Null,
                    Ok(ValueRef::Integer(i)) => serde_json::Value::Number(i.into()),
                    Ok(ValueRef::Real(f)) => serde_json::Number::from_f64(f)
                        .map(serde_json::Value::Number)
                        .unwrap_or(serde_json::Value::Null),
                    Ok(ValueRef::Text(bytes)) => {
                        serde_json::Value::String(String::from_utf8_lossy(bytes).into_owned())
                    }
                    Ok(ValueRef::Blob(bytes)) => {
                        use base64::Engine;
                        let mut m = serde_json::Map::new();
                        m.insert(
                            "__vtbak_blob_b64".to_string(),
                            serde_json::Value::String(
                                base64::engine::general_purpose::STANDARD.encode(bytes),
                            ),
                        );
                        serde_json::Value::Object(m)
                    }
                    Err(_) => serde_json::Value::Null,
                };
                obj.insert(col.clone(), val);
            }
            rows_out.push(obj);
        }
        tables.insert(table.to_string(), rows_out);
    }

    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    Ok(BackupPayload {
        version: 1,
        created_at,
        tables,
    })
}

fn summarize_payload(payload: &BackupPayload) -> BackupSummary {
    let mut table_counts = BTreeMap::new();
    let mut total_records = 0usize;
    for (name, rows) in &payload.tables {
        table_counts.insert(name.clone(), rows.len());
        total_records += rows.len();
    }
    BackupSummary {
        created_at: payload.created_at,
        total_records,
        table_counts,
    }
}

fn json_to_sql_value(val: &serde_json::Value) -> rusqlite::types::Value {
    match val {
        serde_json::Value::Null => rusqlite::types::Value::Null,
        serde_json::Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                rusqlite::types::Value::Integer(i)
            } else if let Some(f) = n.as_f64() {
                rusqlite::types::Value::Real(f)
            } else {
                rusqlite::types::Value::Null
            }
        }
        serde_json::Value::String(s) => rusqlite::types::Value::Text(s.clone()),
        serde_json::Value::Object(map) => {
            if let Some(serde_json::Value::String(b64)) = map.get("__vtbak_blob_b64") {
                use base64::Engine;
                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                    return rusqlite::types::Value::Blob(bytes);
                }
            }
            rusqlite::types::Value::Text(val.to_string())
        }
        serde_json::Value::Array(_) => rusqlite::types::Value::Text(val.to_string()),
    }
}

fn import_payload_into_conn(
    conn: &mut Connection,
    payload: &BackupPayload,
    replace_existing: bool,
) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|e| format!("Failed to begin restore transaction: {e}"))?;

    for &table in BACKUP_TABLES {
        if !table_exists(&tx, table) {
            continue;
        }
        let Some(rows) = payload.tables.get(table) else {
            continue;
        };
        if replace_existing {
            tx.execute(&format!("DELETE FROM {table}"), [])
                .map_err(|e| format!("Failed to clear table {table}: {e}"))?;
        }
        if rows.is_empty() {
            continue;
        }

        // 读取当前表合法列名，过滤未知列（跨版本兼容）
        let mut valid_cols = std::collections::HashSet::new();
        {
            let mut pragma = tx
                .prepare(&format!("PRAGMA table_info({table})"))
                .map_err(|e| format!("Failed to inspect {table}: {e}"))?;
            let mut p_rows = pragma
                .query([])
                .map_err(|e| format!("Failed to query table_info {table}: {e}"))?;
            while let Some(r) = p_rows.next().map_err(|e| e.to_string())? {
                if let Ok(col_name) = r.get::<_, String>(1) {
                    valid_cols.insert(col_name);
                }
            }
        }

        for row_obj in rows {
            let cols: Vec<String> = row_obj
                .keys()
                .filter(|k| valid_cols.contains(*k))
                .cloned()
                .collect();
            if cols.is_empty() {
                continue;
            }
            let placeholders: Vec<String> = (1..=cols.len()).map(|i| format!("?{i}")).collect();
            let sql = format!(
                "INSERT OR REPLACE INTO {table} ({}) VALUES ({})",
                cols.join(", "),
                placeholders.join(", ")
            );
            let params: Vec<rusqlite::types::Value> = cols
                .iter()
                .map(|c| json_to_sql_value(&row_obj[c]))
                .collect();
            tx.execute(&sql, rusqlite::params_from_iter(params.iter()))
                .map_err(|e| format!("Failed to restore row into {table}: {e}"))?;
        }
    }

    tx.commit()
        .map_err(|e| format!("Failed to commit restore transaction: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn backup_pick_export_path() -> Result<Option<String>, String> {
    let file = rfd::AsyncFileDialog::new()
        .set_file_name("veloterm-backup.vtbak")
        .add_filter("VeloTerm Backup", &["vtbak"])
        .save_file()
        .await;
    Ok(file.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn backup_pick_import_path() -> Result<Option<String>, String> {
    let file = rfd::AsyncFileDialog::new()
        .add_filter("VeloTerm Backup", &["vtbak"])
        .pick_file()
        .await;
    Ok(file.map(|f| f.path().to_string_lossy().to_string()))
}

#[tauri::command]
pub async fn backup_export_encrypted(
    dest_path: String,
    password: String,
    pool: State<'_, DbPool>,
) -> Result<BackupSummary, String> {
    let pool = pool.inner().clone();
    // SQLite 全表导出 + PBKDF2(100k) + AES-GCM + 写盘均为阻塞重活，放阻塞线程池
    tokio::task::spawn_blocking(move || -> Result<BackupSummary, String> {
        let conn = pool.get().map_err(|e| format!("Failed to open DB: {e}"))?;
        let payload = export_tables_from_conn(&conn)?;
        let summary = summarize_payload(&payload);
        let json = serde_json::to_vec(&payload)
            .map_err(|e| format!("Serialize backup failed: {e}"))?;
        let encrypted = encrypt_bytes(&json, &password)?;
        std::fs::write(Path::new(&dest_path), &encrypted)
            .map_err(|e| format!("Failed to write backup file: {e}"))?;
        Ok(summary)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn backup_inspect_encrypted(
    src_path: String,
    password: String,
) -> Result<BackupSummary, String> {
    tokio::task::spawn_blocking(move || -> Result<BackupSummary, String> {
        let blob = std::fs::read(Path::new(&src_path))
            .map_err(|e| format!("Failed to read backup file: {e}"))?;
        let plaintext = decrypt_bytes(&blob, &password)?;
        let payload: BackupPayload = serde_json::from_slice(&plaintext)
            .map_err(|e| format!("Invalid backup payload JSON: {e}"))?;
        Ok(summarize_payload(&payload))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn backup_import_encrypted(
    src_path: String,
    password: String,
    replace_existing: bool,
    pool: State<'_, DbPool>,
) -> Result<BackupSummary, String> {
    let pool = pool.inner().clone();
    // 读盘 + PBKDF2(100k) 解密 + rusqlite 全量导入事务均为阻塞重活，放阻塞线程池
    tokio::task::spawn_blocking(move || -> Result<BackupSummary, String> {
        let blob = std::fs::read(Path::new(&src_path))
            .map_err(|e| format!("Failed to read backup file: {e}"))?;
        let plaintext = decrypt_bytes(&blob, &password)?;
        let payload: BackupPayload = serde_json::from_slice(&plaintext)
            .map_err(|e| format!("Invalid backup payload JSON: {e}"))?;
        let mut conn = pool.get().map_err(|e| format!("Failed to open DB: {e}"))?;
        import_payload_into_conn(&mut conn, &payload, replace_existing)?;
        Ok(summarize_payload(&payload))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_gcm_roundtrip_and_wrong_password_rejected() {
        let plain = br#"{"hello":"veloterm"}"#;
        let enc = encrypt_bytes(plain, "strong-pass-123").unwrap();
        assert_eq!(&enc[..MAGIC.len()], MAGIC);

        let dec = decrypt_bytes(&enc, "strong-pass-123").unwrap();
        assert_eq!(dec, plain);

        let wrong = decrypt_bytes(&enc, "wrong-pass");
        assert!(wrong.is_err());
    }

    #[test]
    fn sqlite_export_and_import_roundtrip() {
        let src = Connection::open_in_memory().unwrap();
        src.execute_batch(
            "CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT);
             INSERT INTO app_kv (key, value) VALUES ('k1', 'v1'), ('k2', 'v2');",
        )
        .unwrap();

        let payload = export_tables_from_conn(&src).unwrap();
        let json = serde_json::to_vec(&payload).unwrap();
        let enc = encrypt_bytes(&json, "pw").unwrap();
        let dec = decrypt_bytes(&enc, "pw").unwrap();
        let decoded: BackupPayload = serde_json::from_slice(&dec).unwrap();

        let mut dst = Connection::open_in_memory().unwrap();
        dst.execute_batch("CREATE TABLE app_kv (key TEXT PRIMARY KEY, value TEXT);")
            .unwrap();
        import_payload_into_conn(&mut dst, &decoded, true).unwrap();

        let val: String = dst
            .query_row("SELECT value FROM app_kv WHERE key='k2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(val, "v2");
    }
}
