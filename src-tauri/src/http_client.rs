//! 轻量 HTTP / REST 接口调试器：
//! - 本机直连：使用 reqwest 发送请求；
//! - SSH 内网代发：复用 SFTP/SSH 旁路 exec 通道在目标主机上调用 curl 探测内网接口。

use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::State;

use crate::sftp::manager::{connect_sftp_with_state, get_sftp_ssh_handle, resolve_host_chain, sftp_exec_capture_status_limited};
use crate::sftp::types::SftpState;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHeaderKV {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestSpec {
    pub method: String,
    pub url: String,
    pub headers: Vec<HttpHeaderKV>,
    pub body: Option<String>,
    pub timeout_secs: Option<u64>,
    pub insecure_tls: bool,
    pub ssh_host_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponseResult {
    pub status: u16,
    pub status_text: String,
    pub duration_ms: u64,
    pub headers: Vec<HttpHeaderResultKV>,
    pub body: String,
    pub via: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpHeaderResultKV {
    pub key: String,
    pub value: String,
}

fn validate_method(method: &str) -> Result<String, String> {
    let upper = method.trim().to_uppercase();
    match upper.as_str() {
        "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS" => Ok(upper),
        _ => Err(format!("Unsupported HTTP method: '{method}'")),
    }
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

const CURL_META_MARKER: &str = "__VT_HTTP_META__";

fn build_curl_command(spec: &HttpRequestSpec, method: &str, timeout: u64) -> String {
    let mut parts = vec![
        "curl".to_string(),
        "-sS".to_string(),
        "-i".to_string(),
        "--max-time".to_string(),
        timeout.to_string(),
        "-X".to_string(),
        method.to_string(),
    ];
    if spec.insecure_tls {
        parts.push("-k".to_string());
    }
    for h in &spec.headers {
        let k = h.key.trim();
        if !k.is_empty() {
            parts.push("-H".to_string());
            parts.push(shell_quote(&format!("{k}: {}", h.value)));
        }
    }
    if let Some(ref body) = spec.body
        && !body.is_empty()
        && method != "GET"
        && method != "HEAD"
    {
        parts.push("--data-raw".to_string());
        parts.push(shell_quote(body));
    }
    parts.push("-w".to_string());
    parts.push(shell_quote(&format!(
        "\n{CURL_META_MARKER}%{{http_code}} %{{time_total}}"
    )));
    parts.push(shell_quote(spec.url.trim()));
    parts.join(" ")
}

fn parse_curl_response(raw: &str, fallback_ms: u64) -> Result<HttpResponseResult, String> {
    let (main_part, meta_part) = match raw.rsplit_once(CURL_META_MARKER) {
        Some((before, after)) => (before, Some(after.trim())),
        None => (raw, None),
    };

    let mut status = 0u16;
    let mut duration_ms = fallback_ms;
    if let Some(meta) = meta_part {
        let mut iter = meta.split_whitespace();
        if let Some(code_str) = iter.next() {
            status = code_str.parse::<u16>().unwrap_or(0);
        }
        if let Some(time_str) = iter.next()
            && let Ok(secs) = time_str.parse::<f64>()
        {
            duration_ms = (secs * 1000.0).round() as u64;
        }
    }

    // 解析响应头：支持 100 Continue / 代理 CONNECT 等多个响应头块——
    // 连续消费所有以 HTTP 状态行开头的 header block，取最后一个作为最终
    // 响应头（旧实现取第一个块，会把中间响应当最终响应）
    let normalized = main_part.replace("\r\n", "\n");
    let is_status_line = |line: &str| {
        let mut parts = line.splitn(3, ' ');
        let Some(ver) = parts.next() else {
            return false;
        };
        let Some(code) = parts.next() else {
            return false;
        };
        ver.starts_with("HTTP/")
            && code.len() == 3
            && code.chars().all(|c| c.is_ascii_digit())
    };
    let (header_block, body) = if is_status_line(normalized.lines().next().unwrap_or("")) {
        let mut rest = normalized.as_str();
        let mut last_header: &str = "";
        loop {
            if !is_status_line(rest.lines().next().unwrap_or("")) {
                break;
            }
            match rest.split_once("\n\n") {
                Some((head, tail)) => {
                    last_header = head;
                    rest = tail;
                }
                None => {
                    last_header = rest;
                    rest = "";
                    break;
                }
            }
        }
        (last_header, rest)
    } else {
        match normalized.split_once("\n\n") {
            Some((h, b)) => (h, b),
            None => (normalized.as_str(), ""),
        }
    };
    let body = body.trim_end_matches('\n').to_string();

    let mut status_text = String::new();
    let mut headers = Vec::new();
    for (idx, line) in header_block.lines().enumerate() {
        if idx == 0 && line.starts_with("HTTP/") {
            let mut parts = line.splitn(3, ' ');
            let _ver = parts.next();
            if status == 0
                && let Some(c) = parts.next()
            {
                status = c.parse::<u16>().unwrap_or(0);
            } else {
                let _ = parts.next();
            }
            status_text = parts.next().unwrap_or("").trim().to_string();
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push(HttpHeaderResultKV {
                key: k.trim().to_string(),
                value: v.trim().to_string(),
            });
        }
    }

    Ok(HttpResponseResult {
        status,
        status_text,
        duration_ms,
        headers,
        body,
        via: "ssh".to_string(),
    })
}

#[tauri::command]
pub async fn http_send_request(
    spec: HttpRequestSpec,
    state: State<'_, SftpState>,
) -> Result<HttpResponseResult, String> {
    let method_str = validate_method(&spec.method)?;
    let url = spec.url.trim();
    if url.is_empty() {
        return Err("URL cannot be empty".to_string());
    }
    let timeout = spec.timeout_secs.unwrap_or(15).clamp(1, 120);

    if let Some(host_id) = spec.ssh_host_id {
        let sid = host_id.to_string();
        if get_sftp_ssh_handle(&state, &sid).await.is_none() {
            let host_usize =
                usize::try_from(host_id).map_err(|_| "Invalid ssh_host_id".to_string())?;
            let chain = resolve_host_chain(host_usize)?;
            connect_sftp_with_state(&state, &sid, chain).await?;
        }
        let ssh = get_sftp_ssh_handle(&state, &sid)
            .await
            .ok_or_else(|| "SSH session handle unavailable".to_string())?;
        let cmd = build_curl_command(&spec, &method_str, timeout);
        let started = Instant::now();
        // curl 的 meta 尾标在输出末尾，放大上限（默认 1MB 会截掉 meta 并失去
        // 状态码）；仍设硬上限并向用户明确报超限，避免无界内存。
        const SSH_HTTP_MAX_BYTES: usize = 8 * 1024 * 1024;
        let (out, code, truncated) = sftp_exec_capture_status_limited(
            &ssh,
            &cmd,
            timeout + 5,
            SSH_HTTP_MAX_BYTES,
        )
        .await?;
        if truncated {
            return Err(format!(
                "HTTP 响应超过 {} MB 上限，请改用其他方式传输大响应",
                SSH_HTTP_MAX_BYTES / (1024 * 1024)
            ));
        }
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if code.unwrap_or(0) != 0 && !out.contains(CURL_META_MARKER) {
            return Err(if out.trim().is_empty() {
                format!("Remote curl failed with exit code {:?}", code)
            } else {
                out.trim().to_string()
            });
        }
        return parse_curl_response(&out, elapsed_ms);
    }

    // 本机 reqwest 直连
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout))
        .danger_accept_invalid_certs(spec.insecure_tls)
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;

    let req_method = reqwest::Method::from_bytes(method_str.as_bytes())
        .map_err(|e| format!("Invalid HTTP method: {e}"))?;
    let mut builder = client.request(req_method, url);
    for h in &spec.headers {
        let k = h.key.trim();
        if !k.is_empty() {
            builder = builder.header(k, h.value.as_str());
        }
    }
    if let Some(ref body) = spec.body
        && !body.is_empty()
        && method_str != "GET"
        && method_str != "HEAD"
    {
        builder = builder.body(body.clone());
    }

    let started = Instant::now();
    let resp = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {e}"))?;
    let status = resp.status().as_u16();
    let status_text = resp.status().canonical_reason().unwrap_or("").to_string();
    let headers: Vec<HttpHeaderResultKV> = resp
        .headers()
        .iter()
        .map(|(k, v)| HttpHeaderResultKV {
            key: k.as_str().to_string(),
            value: v.to_str().unwrap_or("<binary>").to_string(),
        })
        .collect();
    let body_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read response body: {e}"))?;
    let duration_ms = started.elapsed().as_millis() as u64;
    let body = String::from_utf8_lossy(&body_bytes).into_owned();

    Ok(HttpResponseResult {
        status,
        status_text,
        duration_ms,
        headers,
        body,
        via: "local".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_curl_response_headers_body_and_meta() {
        let raw = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nX-Test: 1\r\n\r\n{\"ok\":true}\n__VT_HTTP_META__200 0.123\n";
        let res = parse_curl_response(raw, 10).unwrap();
        assert_eq!(res.status, 200);
        assert_eq!(res.status_text, "OK");
        assert_eq!(res.duration_ms, 123);
        assert_eq!(res.headers.len(), 2);
        assert_eq!(res.body, "{\"ok\":true}");
    }

    #[test]
    fn parses_last_header_block_after_interim_response() {
        let raw = "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nX-Final: yes\r\n\r\nbody\n__VT_HTTP_META__201 0.5\n";
        let res = parse_curl_response(raw, 10).unwrap();
        assert_eq!(res.status, 201);
        assert_eq!(res.status_text, "Created");
        assert_eq!(res.body, "body");
        assert_eq!(res.headers.len(), 2);
        assert!(res.headers.iter().any(|h| h.key == "X-Final" && h.value == "yes"));
        assert!(!res.headers.iter().any(|h| h.key == "X-Continue"));
    }

    #[test]
    fn builds_safe_quoted_curl_command() {
        let cmd = build_curl_command(
            &HttpRequestSpec {
                method: "POST".to_string(),
                url: "http://127.0.0.1:8080/api?a=1&b=2".to_string(),
                headers: vec![HttpHeaderKV {
                    key: "Authorization".to_string(),
                    value: "Bearer x'y".to_string(),
                }],
                body: Some("{\"hello\":\"world\"}".to_string()),
                timeout_secs: Some(10),
                insecure_tls: true,
                ssh_host_id: Some(1),
            },
            "POST",
            10,
        );
        assert!(cmd.contains("-k"));
        assert!(cmd.contains("'Authorization: Bearer x'\\''y'"));
        assert!(cmd.contains("--data-raw '{\"hello\":\"world\"}'"));
    }
}
