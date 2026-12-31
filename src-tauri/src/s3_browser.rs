//! S3 / MinIO / OSS / R2 对象存储浏览器：
//! 零额外外部 SDK 依赖，基于现有 reqwest + hmac + sha2 + roxmltree 实现
//! AWS SigV4 签名、Bucket/前缀列举、上传下载、文本/图片在线预览与预签名 URL 生成。

use std::collections::BTreeMap;
use std::time::Duration;

use base64::Engine as _;
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ProfileConfig {
    pub endpoint: String,
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
    pub path_style: bool,
    pub insecure_tls: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3BucketInfo {
    pub name: String,
    pub creation_date: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ObjectItem {
    pub key: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub last_modified: String,
    pub etag: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3ListObjectsResult {
    pub bucket: String,
    pub prefix: String,
    pub items: Vec<S3ObjectItem>,
    pub is_truncated: bool,
    pub next_continuation_token: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct S3PreviewResult {
    pub key: String,
    pub content_type: String,
    pub size: u64,
    pub is_image: bool,
    pub text: Option<String>,
    pub base64: Option<String>,
    pub truncated: bool,
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex_encode(&hasher.finalize())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Result<Vec<u8>, String> {
    let mut mac = HmacSha256::new_from_slice(key).map_err(|e| format!("HMAC key error: {e}"))?;
    mac.update(data);
    Ok(mac.finalize().into_bytes().to_vec())
}

fn uri_encode(input: &str, encode_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let is_unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if is_unreserved || (!encode_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push('%');
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn parse_endpoint(endpoint: &str) -> Result<(String, String, String), String> {
    let trimmed = endpoint.trim().trim_end_matches('/');
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("Endpoint must start with http:// or https://".to_string());
    };
    let (host_port, base_path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if host_port.is_empty() {
        return Err("Invalid endpoint host".to_string());
    }
    Ok((
        scheme.to_string(),
        host_port.to_string(),
        base_path.trim_end_matches('/').to_string(),
    ))
}

fn build_target_parts(
    cfg: &S3ProfileConfig,
    bucket: Option<&str>,
    key: Option<&str>,
) -> Result<(String, String, String), String> {
    let (scheme, host_port, base_path) = parse_endpoint(&cfg.endpoint)?;
    let encoded_key = key
        .map(|k| uri_encode(k.trim_start_matches('/'), false))
        .unwrap_or_default();

    let (req_host, raw_path) = match bucket {
        None => {
            let p = if base_path.is_empty() {
                "/".to_string()
            } else {
                format!("{base_path}/")
            };
            (host_port, p)
        }
        Some(b) => {
            let clean_bucket = b.trim();
            if cfg.path_style {
                let p = if encoded_key.is_empty() {
                    format!("{base_path}/{clean_bucket}")
                } else {
                    format!("{base_path}/{clean_bucket}/{encoded_key}")
                };
                (host_port, p)
            } else {
                let vh = format!("{clean_bucket}.{host_port}");
                let p = if encoded_key.is_empty() {
                    format!("{base_path}/")
                } else {
                    format!("{base_path}/{encoded_key}")
                };
                (vh, p)
            }
        }
    };

    let canonical_uri = if raw_path.is_empty() {
        "/".to_string()
    } else if !raw_path.starts_with('/') {
        format!("/{raw_path}")
    } else {
        raw_path
    };
    let full_base = format!("{scheme}://{req_host}{canonical_uri}");
    Ok((req_host, canonical_uri, full_base))
}

fn build_canonical_query(params: &BTreeMap<String, String>) -> String {
    params
        .iter()
        .map(|(k, v)| format!("{}={}", uri_encode(k, true), uri_encode(v, true)))
        .collect::<Vec<_>>()
        .join("&")
}

fn derive_signing_key(secret: &str, date_stamp: &str, region: &str) -> Result<Vec<u8>, String> {
    let k_secret = format!("AWS4{}", secret.trim());
    let k_date = hmac_sha256(k_secret.as_bytes(), date_stamp.as_bytes())?;
    let k_region = hmac_sha256(&k_date, region.as_bytes())?;
    let k_service = hmac_sha256(&k_region, b"s3")?;
    hmac_sha256(&k_service, b"aws4_request")
}

fn build_client(insecure_tls: bool) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .danger_accept_invalid_certs(insecure_tls)
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))
}

/// 请求体形态：内存字节（小对象/API 调用）或流式文件（大对象上传，不整文件驻留内存）
enum S3Body {
    Bytes(Vec<u8>),
    File {
        path: std::path::PathBuf,
        size: u64,
        sha256: String,
    },
}

async fn send_signed_request(
    cfg: &S3ProfileConfig,
    method: reqwest::Method,
    bucket: Option<&str>,
    key: Option<&str>,
    query: BTreeMap<String, String>,
    payload: Vec<u8>,
) -> Result<reqwest::Response, String> {
    send_signed_request_body(
        cfg,
        method,
        bucket,
        key,
        query,
        S3Body::Bytes(payload),
    )
    .await
}

async fn send_signed_request_body(
    cfg: &S3ProfileConfig,
    method: reqwest::Method,
    bucket: Option<&str>,
    key: Option<&str>,
    query: BTreeMap<String, String>,
    body: S3Body,
) -> Result<reqwest::Response, String> {
    let region = if cfg.region.trim().is_empty() {
        "us-east-1"
    } else {
        cfg.region.trim()
    };
    let (host_header, canonical_uri, base_url) = build_target_parts(cfg, bucket, key)?;
    let canonical_query = build_canonical_query(&query);
    let url = if canonical_query.is_empty() {
        base_url
    } else {
        format!("{base_url}?{canonical_query}")
    };

    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let (payload_hash, content_length) = match &body {
        S3Body::Bytes(bytes) => (
            sha256_hex(bytes),
            if bytes.is_empty() { None } else { Some(bytes.len() as u64) },
        ),
        S3Body::File { size, sha256, .. } => (sha256.clone(), Some(*size)),
    };

    let canonical_headers = format!(
        "host:{host_header}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n"
    );
    let signed_headers = "host;x-amz-content-sha256;x-amz-date";
    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.as_str(),
        canonical_uri,
        canonical_query,
        canonical_headers,
        signed_headers,
        payload_hash
    );

    let scope = format!("{date_stamp}/{region}/s3/aws4_request");
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let signing_key = derive_signing_key(&cfg.secret_key, &date_stamp, region)?;
    let sig = hex_encode(&hmac_sha256(&signing_key, string_to_sign.as_bytes())?);
    let auth_header = format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        cfg.access_key.trim(),
        scope,
        signed_headers,
        sig
    );

    let client = build_client(cfg.insecure_tls)?;
    let mut req = client
        .request(method, &url)
        .header("host", &host_header)
        .header("x-amz-date", &amz_date)
        .header("x-amz-content-sha256", &payload_hash)
        .header("authorization", auth_header);
    if let Some(len) = content_length {
        req = req.header(reqwest::header::CONTENT_LENGTH, len);
    }
    match body {
        S3Body::Bytes(bytes) => {
            if !bytes.is_empty() {
                req = req.body(bytes);
            }
        }
        S3Body::File { path, .. } => {
            use tokio_util::io::ReaderStream;
            let file = tokio::fs::File::open(&path)
                .await
                .map_err(|e| format!("Failed to open local file for upload: {e}"))?;
            req = req.body(reqwest::Body::wrap_stream(ReaderStream::with_capacity(
                file,
                256 * 1024,
            )));
        }
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("S3 request failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("S3 HTTP {status}: {}", body.trim()));
    }
    Ok(resp)
}

/// 流式读取上传文件的 SHA-256 与大小（用于 SigV4 payload hash，不整文件读入内存）
async fn hash_file_sha256(path: &std::path::Path) -> Result<(u64, String), String> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| format!("Failed to open local file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        match file.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
                total += n as u64;
            }
            Err(e) => return Err(format!("Failed to read local file: {e}")),
        }
    }
    Ok((total, hex_encode(&hasher.finalize())))
}

/// 流式读取响应体并限制最大字节数；`truncate_ok = true` 时读满 cap 即截断返回，
/// 否则超限报错（不把整个超大对象读进内存）。返回值：(body, truncated, content_length)
async fn read_body_capped(
    resp: reqwest::Response,
    cap: usize,
    truncate_ok: bool,
) -> Result<(Vec<u8>, bool, Option<u64>), String> {
    let mut resp = resp;
    let content_len = resp.content_length();
    if !truncate_ok
        && let Some(len) = content_len
        && len > cap as u64
    {
        return Err(format!(
            "Object exceeds {} MB inline preview limit",
            cap / (1024 * 1024)
        ));
    }
    let mut bytes = Vec::with_capacity(
        content_len
            .map(|l| l.min(cap as u64) as usize)
            .unwrap_or(0),
    );
    let mut truncated = false;
    loop {
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len().saturating_add(chunk.len()) > cap {
                    if truncate_ok {
                        let take = cap.saturating_sub(bytes.len());
                        if let Some(part) = chunk.get(..take) {
                            bytes.extend_from_slice(part);
                        }
                        truncated = true;
                        break;
                    }
                    return Err(format!(
                        "Object exceeds {} MB inline preview limit",
                        cap / (1024 * 1024)
                    ));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(e) => return Err(format!("Failed to read object body: {e}")),
        }
    }
    Ok((bytes, truncated, content_len))
}

fn parse_list_buckets_xml(xml: &str) -> Result<Vec<S3BucketInfo>, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("Invalid S3 XML: {e}"))?;
    let mut buckets = Vec::new();
    for node in doc.descendants().filter(|n| n.has_tag_name("Bucket")) {
        let name = node
            .children()
            .find(|c| c.has_tag_name("Name"))
            .and_then(|c| c.text())
            .unwrap_or("")
            .trim()
            .to_string();
        let creation_date = node
            .children()
            .find(|c| c.has_tag_name("CreationDate"))
            .and_then(|c| c.text())
            .unwrap_or("")
            .trim()
            .to_string();
        if !name.is_empty() {
            buckets.push(S3BucketInfo {
                name,
                creation_date,
            });
        }
    }
    Ok(buckets)
}

fn parse_list_objects_xml(
    xml: &str,
    bucket: &str,
    prefix: &str,
) -> Result<S3ListObjectsResult, String> {
    let doc = roxmltree::Document::parse(xml).map_err(|e| format!("Invalid S3 XML: {e}"))?;
    let root = doc.root_element();
    let is_truncated = root
        .children()
        .find(|n| n.has_tag_name("IsTruncated"))
        .and_then(|n| n.text())
        .map(|t| t.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    let next_continuation_token = root
        .children()
        .find(|n| n.has_tag_name("NextContinuationToken"))
        .and_then(|n| n.text())
        .map(|t| t.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut items = Vec::new();

    for cp in root.children().filter(|n| n.has_tag_name("CommonPrefixes")) {
        if let Some(dir_key) = cp
            .children()
            .find(|c| c.has_tag_name("Prefix"))
            .and_then(|c| c.text())
            .map(|s| s.to_string())
            && !dir_key.is_empty()
        {
            let name = dir_key
                .strip_prefix(prefix)
                .unwrap_or(&dir_key)
                .trim_end_matches('/')
                .to_string();
            items.push(S3ObjectItem {
                key: dir_key,
                name: if name.is_empty() {
                    "/".to_string()
                } else {
                    name
                },
                is_dir: true,
                size: 0,
                last_modified: String::new(),
                etag: String::new(),
            });
        }
    }

    for obj in root.children().filter(|n| n.has_tag_name("Contents")) {
        // Key 不 trim：对象键首尾空格是合法字符，trim 会把 `a` 与 ` a ` 混淆/改键
        let key = obj
            .children()
            .find(|c| c.has_tag_name("Key"))
            .and_then(|c| c.text())
            .unwrap_or("")
            .to_string();
        if key.is_empty() || key == prefix {
            continue;
        }
        let size = obj
            .children()
            .find(|c| c.has_tag_name("Size"))
            .and_then(|c| c.text())
            .and_then(|t| t.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let last_modified = obj
            .children()
            .find(|c| c.has_tag_name("LastModified"))
            .and_then(|c| c.text())
            .unwrap_or("")
            .trim()
            .to_string();
        let etag = obj
            .children()
            .find(|c| c.has_tag_name("ETag"))
            .and_then(|c| c.text())
            .unwrap_or("")
            .trim()
            .trim_matches('"')
            .to_string();
        let name = key.strip_prefix(prefix).unwrap_or(&key).to_string();
        items.push(S3ObjectItem {
            key,
            name,
            is_dir: false,
            size,
            last_modified,
            etag,
        });
    }

    Ok(S3ListObjectsResult {
        bucket: bucket.to_string(),
        prefix: prefix.to_string(),
        items,
        is_truncated,
        next_continuation_token,
    })
}

#[tauri::command]
pub async fn s3_list_buckets(config: S3ProfileConfig) -> Result<Vec<S3BucketInfo>, String> {
    let resp = send_signed_request(
        &config,
        reqwest::Method::GET,
        None,
        None,
        BTreeMap::new(),
        Vec::new(),
    )
    .await?;
    let xml = resp.text().await.map_err(|e| e.to_string())?;
    parse_list_buckets_xml(&xml)
}

#[tauri::command]
pub async fn s3_list_objects(
    config: S3ProfileConfig,
    bucket: String,
    prefix: String,
    continuation_token: Option<String>,
) -> Result<S3ListObjectsResult, String> {
    let mut query = BTreeMap::new();
    query.insert("list-type".to_string(), "2".to_string());
    query.insert("delimiter".to_string(), "/".to_string());
    query.insert("max-keys".to_string(), "500".to_string());
    if !prefix.is_empty() {
        query.insert("prefix".to_string(), prefix.clone());
    }
    if let Some(tok) = continuation_token.filter(|s| !s.is_empty()) {
        query.insert("continuation-token".to_string(), tok);
    }

    let resp = send_signed_request(
        &config,
        reqwest::Method::GET,
        Some(&bucket),
        None,
        query,
        Vec::new(),
    )
    .await?;
    let xml = resp.text().await.map_err(|e| e.to_string())?;
    parse_list_objects_xml(&xml, &bucket, &prefix)
}

#[tauri::command]
pub async fn s3_preview_object(
    config: S3ProfileConfig,
    bucket: String,
    key: String,
) -> Result<S3PreviewResult, String> {
    let resp = send_signed_request(
        &config,
        reqwest::Method::GET,
        Some(&bucket),
        Some(&key),
        BTreeMap::new(),
        Vec::new(),
    )
    .await?;
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .to_string();

    let lower_key = key.to_ascii_lowercase();
    let is_image = content_type.starts_with("image/")
        || lower_key.ends_with(".png")
        || lower_key.ends_with(".jpg")
        || lower_key.ends_with(".jpeg")
        || lower_key.ends_with(".gif")
        || lower_key.ends_with(".webp")
        || lower_key.ends_with(".svg");

    // 流式读取并限流：图片上限 5MB（超限报错），文本只取前 512KB（截断标记）
    let cap = if is_image {
        5 * 1024 * 1024
    } else {
        512 * 1024
    };
    let (bytes, truncated, content_len) = read_body_capped(resp, cap, !is_image).await?;
    let size = content_len.unwrap_or(bytes.len() as u64);

    if is_image {
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Ok(S3PreviewResult {
            key,
            content_type,
            size,
            is_image: true,
            text: None,
            base64: Some(b64),
            truncated: false,
        });
    }

    let text = String::from_utf8_lossy(&bytes).into_owned();
    Ok(S3PreviewResult {
        key,
        content_type,
        size,
        is_image: false,
        text: Some(text),
        base64: None,
        truncated,
    })
}

#[tauri::command]
pub async fn s3_download_object(
    config: S3ProfileConfig,
    bucket: String,
    key: String,
) -> Result<Option<String>, String> {
    let default_name = key.rsplit('/').next().unwrap_or("download.bin");
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_file_name(default_name)
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let resp = send_signed_request(
        &config,
        reqwest::Method::GET,
        Some(&bucket),
        Some(&key),
        BTreeMap::new(),
        Vec::new(),
    )
    .await?;
    let path = file.path().to_path_buf();
    let path_str = path.to_string_lossy().into_owned();
    // 流式落盘：逐 chunk 写入，不把整个对象读进内存
    let write_result: Result<(), String> = async {
        use tokio::io::AsyncWriteExt;
        let mut resp = resp;
        let mut out = tokio::fs::File::create(&path)
            .await
            .map_err(|e| format!("Failed to create file: {e}"))?;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    out.write_all(&chunk)
                        .await
                        .map_err(|e| format!("Failed to write file: {e}"))?;
                }
                Ok(None) => break,
                Err(e) => return Err(format!("Failed to read object body: {e}")),
            }
        }
        out.flush()
            .await
            .map_err(|e| format!("Failed to flush file: {e}"))?;
        Ok(())
    }
    .await;
    if let Err(e) = write_result {
        let _ = tokio::fs::remove_file(&path).await;
        return Err(e);
    }
    Ok(Some(path_str))
}

#[tauri::command]
pub async fn s3_upload_pick_and_put(
    config: S3ProfileConfig,
    bucket: String,
    prefix: String,
) -> Result<Option<String>, String> {
    let Some(file) = rfd::AsyncFileDialog::new().pick_file().await else {
        return Ok(None);
    };
    let file_name = file.file_name();
    let key = if prefix.is_empty() {
        file_name
    } else {
        format!("{}{}", prefix.trim_end_matches('/'), format!("/{file_name}"))
    };
    let file_path = file.path().to_path_buf();
    // 先流式算 SHA-256 与大小，再流式上传（不整文件读入内存）
    let (size, sha256) = hash_file_sha256(&file_path).await?;
    send_signed_request_body(
        &config,
        reqwest::Method::PUT,
        Some(&bucket),
        Some(&key),
        BTreeMap::new(),
        S3Body::File {
            path: file_path,
            size,
            sha256,
        },
    )
    .await?;
    Ok(Some(key))
}

#[tauri::command]
pub async fn s3_delete_objects(
    config: S3ProfileConfig,
    bucket: String,
    keys: Vec<String>,
) -> Result<usize, String> {
    let mut deleted = 0usize;
    for key in keys {
        send_signed_request(
            &config,
            reqwest::Method::DELETE,
            Some(&bucket),
            Some(&key),
            BTreeMap::new(),
            Vec::new(),
        )
        .await?;
        deleted += 1;
    }
    Ok(deleted)
}

#[tauri::command]
pub fn s3_presign_url(
    config: S3ProfileConfig,
    bucket: String,
    key: String,
    expires_secs: u64,
) -> Result<String, String> {
    let region = if config.region.trim().is_empty() {
        "us-east-1"
    } else {
        config.region.trim()
    };
    let (host_header, canonical_uri, base_url) =
        build_target_parts(&config, Some(&bucket), Some(&key))?;
    let now = Utc::now();
    let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
    let date_stamp = now.format("%Y%m%d").to_string();
    let scope = format!("{date_stamp}/{region}/s3/aws4_request");

    let mut query = BTreeMap::new();
    query.insert("X-Amz-Algorithm".to_string(), "AWS4-HMAC-SHA256".to_string());
    query.insert(
        "X-Amz-Credential".to_string(),
        format!("{}/{}", config.access_key.trim(), scope),
    );
    query.insert("X-Amz-Date".to_string(), amz_date.clone());
    query.insert(
        "X-Amz-Expires".to_string(),
        expires_secs.clamp(60, 604_800).to_string(),
    );
    query.insert("X-Amz-SignedHeaders".to_string(), "host".to_string());

    let canonical_query = build_canonical_query(&query);
    let canonical_request = format!(
        "GET\n{canonical_uri}\n{canonical_query}\nhost:{host_header}\n\nhost\nUNSIGNED-PAYLOAD"
    );
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{}",
        sha256_hex(canonical_request.as_bytes())
    );
    let signing_key = derive_signing_key(&config.secret_key, &date_stamp, region)?;
    let sig = hex_encode(&hmac_sha256(&signing_key, string_to_sign.as_bytes())?);
    Ok(format!("{base_url}?{canonical_query}&X-Amz-Signature={sig}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_s3_list_buckets_and_objects_xml() {
        let buckets_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListAllMyBucketsResult>
  <Buckets>
    <Bucket><Name>logs-prod</Name><CreationDate>2026-01-01T00:00:00Z</CreationDate></Bucket>
  </Buckets>
</ListAllMyBucketsResult>"#;
        let buckets = parse_list_buckets_xml(buckets_xml).unwrap();
        assert_eq!(buckets.len(), 1);
        assert_eq!(buckets[0].name, "logs-prod");

        let obj_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok-2</NextContinuationToken>
  <CommonPrefixes><Prefix>app/2026/</Prefix></CommonPrefixes>
  <Contents>
    <Key>app/error.log</Key>
    <LastModified>2026-12-01T12:00:00Z</LastModified>
    <ETag>"abc123"</ETag>
    <Size>2048</Size>
  </Contents>
</ListBucketResult>"#;
        let list = parse_list_objects_xml(obj_xml, "logs-prod", "app/").unwrap();
        assert!(list.is_truncated);
        assert_eq!(list.next_continuation_token.as_deref(), Some("tok-2"));
        assert_eq!(list.items.len(), 2);
        assert!(list.items[0].is_dir);
        assert_eq!(list.items[0].name, "2026");
        assert!(!list.items[1].is_dir);
        assert_eq!(list.items[1].name, "error.log");
        assert_eq!(list.items[1].size, 2048);
    }

    #[test]
    fn generates_presigned_url_with_sigv4_params() {
        let cfg = S3ProfileConfig {
            endpoint: "http://127.0.0.1:9000".to_string(),
            region: "us-east-1".to_string(),
            access_key: "minioadmin".to_string(),
            secret_key: "minioadmin".to_string(),
            path_style: true,
            insecure_tls: false,
        };
        let url = s3_presign_url(cfg, "my-bucket".to_string(), "dir/test.json".to_string(), 3600)
            .unwrap();
        assert!(url.starts_with("http://127.0.0.1:9000/my-bucket/dir/test.json?"));
        assert!(url.contains("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
        assert!(url.contains("X-Amz-Signature="));
    }
}
