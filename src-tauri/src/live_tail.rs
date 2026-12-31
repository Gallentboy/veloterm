//! 多机实时日志聚合追踪（Multi-Host Live Tail）：
//! 并行通过 SSH exec 通道在多台主机上执行 `tail -n <N> -F <path> 2>&1`，
//! 按行拆包并通过 Tauri `Channel<LiveTailEvent>` 实时推送至前端聚合时间线。

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;
use tauri::ipc::Channel;
use tokio::sync::{Mutex, watch};

use crate::sftp::manager::{connect_sftp_with_state, get_sftp_ssh_handle, resolve_host_chain};
use crate::sftp::types::SftpState;

#[derive(Default)]
pub struct LiveTailState {
    streams: Arc<Mutex<HashMap<String, Vec<watch::Sender<bool>>>>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveTailTarget {
    pub target_id: String,
    pub host_id: i64,
    pub host_name: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LiveTailEvent {
    #[serde(rename_all = "camelCase")]
    Line {
        stream_id: String,
        target_id: String,
        host_id: i64,
        host_name: String,
        path: String,
        line: String,
        timestamp_ms: u64,
    },
    #[serde(rename_all = "camelCase")]
    Status {
        stream_id: String,
        target_id: String,
        status: String,
        message: Option<String>,
    },
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn shell_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn validate_tail_path(path: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Log path cannot be empty".to_string());
    }
    if trimmed.contains('\0') || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("Log path contains invalid control characters".to_string());
    }
    Ok(trimmed.to_string())
}

fn extract_complete_lines(buf: &mut Vec<u8>) -> Vec<String> {
    let mut lines = Vec::new();
    while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
        let mut raw_line: Vec<u8> = buf.drain(..=pos).collect();
        if raw_line.last() == Some(&b'\n') {
            raw_line.pop();
        }
        if raw_line.last() == Some(&b'\r') {
            raw_line.pop();
        }
        lines.push(String::from_utf8_lossy(&raw_line).into_owned());
    }
    // 防止单行无换行符无限膨胀（上限 256 KB）
    if buf.len() > 262_144 {
        let raw_line = std::mem::take(buf);
        lines.push(String::from_utf8_lossy(&raw_line).into_owned());
    }
    lines
}

async fn cancel_stream_tasks(state: &LiveTailState, stream_id: &str) {
    let senders = {
        let mut map = state.streams.lock().await;
        map.remove(stream_id).unwrap_or_default()
    };
    for tx in senders {
        let _ = tx.send_replace(true);
    }
}

#[tauri::command]
pub async fn live_tail_start(
    stream_id: String,
    targets: Vec<LiveTailTarget>,
    tail_lines: Option<u32>,
    on_event: Channel<LiveTailEvent>,
    sftp_state: State<'_, SftpState>,
    tail_state: State<'_, LiveTailState>,
) -> Result<(), String> {
    let sid = stream_id.trim().to_string();
    if sid.is_empty() {
        return Err("streamId cannot be empty".to_string());
    }
    if targets.is_empty() {
        return Err("At least one target is required".to_string());
    }
    if targets.len() > 16 {
        return Err("At most 16 concurrent tail targets are supported".to_string());
    }
    for t in &targets {
        validate_tail_path(&t.path)?;
        usize::try_from(t.host_id).map_err(|_| format!("Invalid host_id: {}", t.host_id))?;
    }

    cancel_stream_tasks(&tail_state, &sid).await;

    let initial_lines = tail_lines.unwrap_or(50).min(1000);
    // 先建全部取消通道并登记到表，再 spawn 任务：start 尚未返回时并发
    // 到达的 stop 也能取消全部任务（旧实现 spawn 后才 insert，窗口期漏取消）
    let mut prepared = Vec::with_capacity(targets.len());
    for target in targets {
        let (cancel_tx, cancel_rx) = watch::channel(false);
        prepared.push((target, cancel_tx, cancel_rx));
    }
    let senders: Vec<watch::Sender<bool>> = prepared
        .iter()
        .map(|(_, tx, _)| tx.clone())
        .collect();
    tail_state.streams.lock().await.insert(sid.clone(), senders);

    for (target, _cancel_tx, mut cancel_rx) in prepared {
        let sftp = sftp_state.inner().clone();
        let ch = on_event.clone();
        let stream_key = sid.clone();

        tokio::spawn(async move {
            if *cancel_rx.borrow() {
                return;
            }
            let target_id = target.target_id.clone();
            let _ = ch.send(LiveTailEvent::Status {
                stream_id: stream_key.clone(),
                target_id: target_id.clone(),
                status: "connecting".to_string(),
                message: None,
            });

            let hid = match usize::try_from(target.host_id) {
                Ok(v) => v,
                Err(_) => {
                    let _ = ch.send(LiveTailEvent::Status {
                        stream_id: stream_key,
                        target_id,
                        status: "error".to_string(),
                        message: Some("Invalid host_id".to_string()),
                    });
                    return;
                }
            };
            let session_id = hid.to_string();

            let ssh = match get_sftp_ssh_handle(&sftp, &session_id).await {
                Some(h) => h,
                None => {
                    let chain = match resolve_host_chain(hid) {
                        Ok(c) => c,
                        Err(e) => {
                            let _ = ch.send(LiveTailEvent::Status {
                                stream_id: stream_key,
                                target_id,
                                status: "error".to_string(),
                                message: Some(e),
                            });
                            return;
                        }
                    };
                    // connect_sftp_with_state 内部已登记缓存，返回句柄可直接用
                    match connect_sftp_with_state(&sftp, &session_id, chain).await {
                        Ok((_client, ssh)) => ssh,
                        Err(e) => {
                            let _ = ch.send(LiveTailEvent::Status {
                                stream_id: stream_key,
                                target_id,
                                status: "error".to_string(),
                                message: Some(e),
                            });
                            return;
                        }
                    }
                }
            };

            if *cancel_rx.borrow() {
                return;
            }

            let mut channel = match tokio::time::timeout(
                std::time::Duration::from_secs(10),
                ssh.channel_open_session(),
            )
            .await
            {
                Ok(Ok(c)) => c,
                Ok(Err(e)) => {
                    let _ = ch.send(LiveTailEvent::Status {
                        stream_id: stream_key,
                        target_id,
                        status: "error".to_string(),
                        message: Some(format!("Open SSH channel failed: {e}")),
                    });
                    return;
                }
                Err(_) => {
                    let _ = ch.send(LiveTailEvent::Status {
                        stream_id: stream_key,
                        target_id,
                        status: "error".to_string(),
                        message: Some("Open SSH channel timed out".to_string()),
                    });
                    return;
                }
            };

            let quoted_path = shell_quote_single(target.path.trim());
            let cmd = format!("tail -n {initial_lines} -F {quoted_path} 2>&1");
            if let Err(e) = channel.exec(true, cmd).await {
                let _ = ch.send(LiveTailEvent::Status {
                    stream_id: stream_key,
                    target_id,
                    status: "error".to_string(),
                    message: Some(format!("Exec tail failed: {e}")),
                });
                return;
            }

            let _ = ch.send(LiveTailEvent::Status {
                stream_id: stream_key.clone(),
                target_id: target_id.clone(),
                status: "streaming".to_string(),
                message: None,
            });

            let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
            let mut cancelled = false;
            loop {
                tokio::select! {
                    _ = cancel_rx.changed() => {
                        if *cancel_rx.borrow() {
                            cancelled = true;
                            let _ = channel.close().await;
                            break;
                        }
                    }
                    msg = channel.wait() => {
                        match msg {
                            Some(russh::ChannelMsg::Data { ref data })
                            | Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                                line_buf.extend_from_slice(data);
                                for line in extract_complete_lines(&mut line_buf) {
                                    let _ = ch.send(LiveTailEvent::Line {
                                        stream_id: stream_key.clone(),
                                        target_id: target_id.clone(),
                                        host_id: target.host_id,
                                        host_name: target.host_name.clone(),
                                        path: target.path.clone(),
                                        line,
                                        timestamp_ms: now_ms(),
                                    });
                                }
                            }
                            Some(russh::ChannelMsg::Close) | None => break,
                            Some(_) => {}
                        }
                    }
                }
            }

            if !cancelled && !line_buf.is_empty() {
                let rem = String::from_utf8_lossy(&line_buf).trim_end_matches('\r').to_string();
                if !rem.is_empty() {
                    let _ = ch.send(LiveTailEvent::Line {
                        stream_id: stream_key.clone(),
                        target_id: target_id.clone(),
                        host_id: target.host_id,
                        host_name: target.host_name.clone(),
                        path: target.path.clone(),
                        line: rem,
                        timestamp_ms: now_ms(),
                    });
                }
            }

            let _ = ch.send(LiveTailEvent::Status {
                stream_id: stream_key,
                target_id,
                status: "stopped".to_string(),
                message: None,
            });
        });
    }

    Ok(())
}

#[tauri::command]
pub async fn live_tail_stop(
    stream_id: String,
    tail_state: State<'_, LiveTailState>,
) -> Result<(), String> {
    cancel_stream_tasks(&tail_state, stream_id.trim()).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_complete_lines_preserving_partial_tail() {
        let mut buf = b"2026-01-01 INFO first\r\n2026-01-01 ERROR second\npartial".to_vec();
        let lines = extract_complete_lines(&mut buf);
        assert_eq!(lines, vec!["2026-01-01 INFO first", "2026-01-01 ERROR second"]);
        assert_eq!(buf, b"partial");
    }

    #[test]
    fn validates_tail_path_and_quotes_safely() {
        assert!(validate_tail_path("/var/log/app/error.log").is_ok());
        assert!(validate_tail_path("   ").is_err());
        assert!(validate_tail_path("/tmp/a\nb").is_err());
        assert_eq!(shell_quote_single("/var/log/a'b.log"), "'/var/log/a'\\''b.log'");
    }
}
