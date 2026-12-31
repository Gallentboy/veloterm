use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::types::{SftpClient, SftpSshHandle, SftpState};
use tokio::io::AsyncReadExt as _;
use crate::terminal::ssh::handler::ClientHandlerEvent;
use crate::terminal::ssh::{KnownHosts, TargetSSHOptions, connect_ssh_chain};

fn record_to_ssh_options(record: &crate::db::HostRecord) -> TargetSSHOptions {
    TargetSSHOptions {
        host: record.host.clone(),
        port: record.port,
        username: if record.username.trim().is_empty() {
            "root".to_string()
        } else {
            record.username.clone()
        },
        allow_insecure_algos: record.allow_insecure_algos,
        auth: record.auth.clone(),
        jump_host: None,
        host_key_verification: record.host_key_verification,
        // SFTP 连接同样支持经中继（与终端/端口转发同型：嵌入式优先，relay_id 兜底）
        relay: record
            .relay
            .clone()
            .or_else(|| crate::relays::endpoint_by_id(record.relay_id)),
    }
}

pub fn resolve_host_chain(host_id: usize) -> Result<Vec<TargetSSHOptions>, String> {
    let pool =
        crate::db::global_pool().ok_or_else(|| "Database connection pool not ready".to_string())?;
    let db_store =
        crate::db::load_host_store(&pool).map_err(|e| format!("Failed to load host store: {e}"))?;

    let target_record = db_store
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .cloned()
        .ok_or_else(|| format!("Host not found in database (id={host_id})"))?;

    let by_id: HashMap<usize, &crate::db::HostRecord> =
        db_store.hosts.iter().map(|h| (h.id, h)).collect();

    let mut hops = Vec::new();
    let mut visited = HashSet::from([target_record.id]);
    let mut cursor = target_record.jump_host_id;

    while let Some(jid) = cursor {
        if !visited.insert(jid) {
            return Err(format!("SSH jump host cycle detected at host id {jid}"));
        }
        let Some(hop) = by_id.get(&jid) else {
            return Err(format!("SSH jump host id {jid} not found"));
        };
        hops.insert(0, record_to_ssh_options(hop));
        cursor = hop.jump_host_id;
    }

    hops.push(record_to_ssh_options(&target_record));
    Ok(hops)
}

pub async fn connect_sftp(chain: Vec<TargetSSHOptions>) -> Result<(SftpClient, std::sync::Arc<SftpSshHandle>), String> {
    connect_sftp_inner(None, None, chain).await
}

pub async fn connect_sftp_with_state(
    state: &SftpState,
    session_id: &str,
    chain: Vec<TargetSSHOptions>,
) -> Result<(SftpClient, std::sync::Arc<SftpSshHandle>), String> {
    connect_sftp_inner(Some(state), Some(session_id), chain).await
}

async fn connect_sftp_inner(
    state: Option<&SftpState>,
    session_id: Option<&str>,
    chain: Vec<TargetSSHOptions>,
) -> Result<(SftpClient, std::sync::Arc<SftpSshHandle>), String> {
    let known_hosts = KnownHosts::global();
    let internal_id = 0; // 内部连接序号
    let connection = connect_ssh_chain(internal_id, chain, known_hosts)
        .await
        .map_err(|e| format!("SSH connection failed: {e}"))?;

    let session = Arc::new(connection.0);
    let mut active_rx = connection.1;

    let channel = session
        .channel_open_session()
        .await
        .map_err(|e| format!("Failed to open SSH channel for SFTP: {e}"))?;

    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(|e| format!("Failed to request 'sftp' subsystem: {e}"))?;

    let stream = channel.into_stream();
    // 并发在途写请求数提升至 32（库默认 8）：高延迟链路下填满写流水线，
    // 配合 512KB 单块 write_all 一次可压入 ~16×32KB 写包，显著提升上传/复制吞吐。
    let sftp_config = russh_sftp::client::Config {
        max_concurrent_writes: crate::sftp::transfer::SFTP_MAX_CONCURRENT_WRITES,
        ..Default::default()
    };
    let sftp_session = russh_sftp::client::SftpSession::new_with_config(stream, sftp_config)
        .await
        .map_err(|e| format!("Failed to initialize SFTP session: {e}"))?;
    let client = Arc::new(sftp_session);

    // 提供 state + session_id 时立即登记缓存（live_tail / server_ops / http_client
    // 等共用一个会话入口：调用方随后 get_sftp_ssh_handle 才能命中，也避免连接泄漏）
    if let (Some(state), Some(sid)) = (state, session_id) {
        state
            .clients
            .lock()
            .await
            .insert(sid.to_string(), Arc::clone(&client));
        state
            .ssh_handles
            .lock()
            .await
            .insert(sid.to_string(), Arc::clone(&session));
    }

    // 保持连接事件接收协程；若提供了 state 与 session_id，则在连接断开或收到 Disconnect 时自动清理缓存并广播断开
    let state_opt = state.cloned();
    let session_id_opt = session_id.map(|s| s.to_string());
    tokio::spawn(async move {
        while let Some(event) = active_rx.recv().await {
            if matches!(event, ClientHandlerEvent::Disconnect) {
                if let Some(ref sid) = session_id_opt {
                    log::info!("[SFTP] Received disconnect event for session '{sid}'");
                }
                break;
            }
        }
        if let (Some(state), Some(sid)) = (state_opt, session_id_opt) {
            log::info!("[SFTP] Underlying SSH connection closed for session '{sid}', cleaning up cache");
            evict_sftp_session(&state, &sid).await;
            state.emit_sftp(
                crate::lifecycle::LifecycleKind::Disconnected,
                &sid,
                "",
                None,
            );
        }
    });

    Ok((client, session))
}

/// 在 SFTP 连接的 SSH 句柄上开独立 exec 通道执行一次性命令并捕获输出
/// （同型先例：终端侧 RCCommand::ExecCapture；不占 sftp 子系统通道）。
/// 超时与调用方自定：du 大目录允许长跑，getent 秒回。
pub async fn sftp_exec_capture(
    ssh: &SftpSshHandle,
    command: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    let channel = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        ssh.channel_open_session(),
    )
    .await
    .map_err(|_| "旁路命令超时：打开通道失败".to_string())?
    .map_err(|e| format!("打开通道失败: {e}"))?;
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("执行旁路命令失败: {e}"))?;
    let mut stream = channel.into_stream();
    let mut output = String::new();
    tokio::time::timeout(
        std::time::Duration::from_secs(timeout_secs),
        stream.read_to_string(&mut output),
    )
    .await
    .map_err(|_| "旁路命令超时：读取输出失败".to_string())?
    .map_err(|e| format!("读取旁路命令输出失败: {e}"))?;
    Ok(output)
}

/// 旁路 exec 输出默认上限（字节）：防止远端无限输出（如 `yes`/巨大日志）
/// 把内存拖垮；超限后继续排空通道（防远端写阻塞）但丢弃多余字节。
pub const EXEC_CAPTURE_MAX_BYTES: usize = 1024 * 1024;

/// 一次性解码收集到的输出字节；截断时裁掉尾部半截多字节序列，避免
/// 把截断点误解成 U+FFFD。
fn decode_captured_bytes(bytes: &[u8], truncated: bool) -> String {
    if !truncated {
        return String::from_utf8_lossy(bytes).into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => String::from_utf8_lossy(bytes).into_owned(),
        Err(e) if e.error_len().is_none() => {
            let valid = bytes.get(..e.valid_up_to()).unwrap_or_default();
            String::from_utf8_lossy(valid).into_owned()
        }
        Err(_) => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// sftp_exec_capture 的退出码变体：用 channel.wait() 循环收
/// Data/ExtendedData/ExitStatus（模式对齐终端侧 channel_session），通道关闭
/// 或收到 Close 后返回 (stdout+stderr 合并输出, 退出码)。退出码缺省 None
/// （服务器没发 ExitStatus 就关通道的受限 shell 形态）。
/// 消费方：rm -rf 极速删除——必须以退出码==0 判成功，不能只看输出。
pub async fn sftp_exec_capture_status(
    ssh: &SftpSshHandle,
    command: &str,
    timeout_secs: u64,
) -> Result<(String, Option<u32>), String> {
    let (output, exit_code, truncated) =
        sftp_exec_capture_status_limited(ssh, command, timeout_secs, EXEC_CAPTURE_MAX_BYTES)
            .await?;
    let output = if truncated {
        format!(
            "{output}\n[输出超过 {} KB 已截断，完整内容请重定向到文件]",
            EXEC_CAPTURE_MAX_BYTES / 1024
        )
    } else {
        output
    };
    Ok((output, exit_code))
}

/// 带输出上限的旁路执行变体：返回 (输出, 退出码, 是否超限截断)。
/// 输出按字节累计（UTF-8 在读取结束后一次性解码，避免跨 chunk 撕裂多字节
/// 序列）；达到 max_bytes 后丢弃后续字节但继续排空通道直至退出。
pub async fn sftp_exec_capture_status_limited(
    ssh: &SftpSshHandle,
    command: &str,
    timeout_secs: u64,
    max_bytes: usize,
) -> Result<(String, Option<u32>, bool), String> {
    let channel = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        ssh.channel_open_session(),
    )
    .await
    .map_err(|_| "旁路命令超时：打开通道失败".to_string())?
    .map_err(|e| format!("打开通道失败: {e}"))?;
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("执行旁路命令失败: {e}"))?;
    let mut channel = channel;
    let mut output_bytes: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut exit_code: Option<u32> = None;
    let deadline = tokio::time::Duration::from_secs(timeout_secs);
    let result = tokio::time::timeout(deadline, async {
        loop {
            // russh 0.63：wait() 直接返回 Option<ChannelMsg>（None = 通道关闭）
            match channel.wait().await {
                Some(russh::ChannelMsg::Data { ref data })
                | Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                    let remaining = max_bytes.saturating_sub(output_bytes.len());
                    if remaining == 0 {
                        truncated = true;
                    } else if data.len() > remaining {
                        output_bytes
                            .extend_from_slice(data.get(..remaining).unwrap_or_default());
                        truncated = true;
                    } else {
                        output_bytes.extend_from_slice(data);
                    }
                }
                Some(russh::ChannelMsg::ExitStatus { exit_status }) => {
                    exit_code = Some(exit_status);
                }
                Some(russh::ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
        Ok::<(), String>(())
    })
    .await;
    match result {
        Ok(Ok(())) => Ok((
            decode_captured_bytes(&output_bytes, truncated),
            exit_code,
            truncated,
        )),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("旁路命令超时：读取输出失败".to_string()),
    }
}

/// 带标准输入的旁路执行（sudo 提权专用）：exec 后把 `stdin_bytes` 灌进通道
/// 并发送 EOF，远端命令（`sudo -S` 读密码行、`tee` 读文件内容）从 stdin
/// 消费；输出收集与退出码语义同 [`sftp_exec_capture_status`]。
/// 密码/内容走 SSH 加密通道的 stdin，不进命令行（远端 ps 不可见）。
pub async fn sftp_exec_with_stdin(
    ssh: &SftpSshHandle,
    command: &str,
    stdin_bytes: &[u8],
    timeout_secs: u64,
) -> Result<(String, Option<u32>), String> {
    let channel = tokio::time::timeout(
        std::time::Duration::from_secs(8),
        ssh.channel_open_session(),
    )
    .await
    .map_err(|_| "旁路命令超时：打开通道失败".to_string())?
    .map_err(|e| format!("打开通道失败: {e}"))?;
    channel
        .exec(true, command)
        .await
        .map_err(|e| format!("执行旁路命令失败: {e}"))?;
    let mut channel = channel;
    // 先灌 stdin 再 EOF（tee 依赖 EOF 判输入结束）；data() 内部处理窗口背压
    channel
        .data(stdin_bytes)
        .await
        .map_err(|e| format!("写入标准输入失败: {e}"))?;
    channel
        .eof()
        .await
        .map_err(|e| format!("发送 EOF 失败: {e}"))?;
    let mut output_bytes: Vec<u8> = Vec::new();
    let mut output_truncated = false;
    let mut exit_code: Option<u32> = None;
    let deadline = tokio::time::Duration::from_secs(timeout_secs);
    let result = tokio::time::timeout(deadline, async {
        loop {
            match channel.wait().await {
                Some(russh::ChannelMsg::Data { ref data })
                | Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                    // sudo 读文件上限 5MB+1；留 8MB 硬上限防异常输出撑爆内存
                    const STDIN_EXEC_MAX_BYTES: usize = 8 * 1024 * 1024;
                    let remaining = STDIN_EXEC_MAX_BYTES.saturating_sub(output_bytes.len());
                    if remaining == 0 {
                        output_truncated = true;
                    } else if data.len() > remaining {
                        output_bytes
                            .extend_from_slice(data.get(..remaining).unwrap_or_default());
                        output_truncated = true;
                    } else {
                        output_bytes.extend_from_slice(data);
                    }
                }
                Some(russh::ChannelMsg::ExitStatus { exit_status }) => {
                    exit_code = Some(exit_status);
                }
                Some(russh::ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
        Ok::<(), String>(())
    })
    .await;
    match result {
        Ok(Ok(())) => Ok((decode_captured_bytes(&output_bytes, output_truncated), exit_code)),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("旁路命令超时：读取输出失败".to_string()),
    }
}

/// 取会话的 SSH 句柄（无连接/未缓存返回 None，调用方降级——如保留数字 uid）
pub async fn get_sftp_ssh_handle(
    state: &SftpState,
    session_id: &str,
) -> Option<std::sync::Arc<SftpSshHandle>> {
    state.ssh_handles.lock().await.get(session_id).cloned()
}

/// 传输失败后把指定会话从缓存剔除（尽力关闭）：下一次 `get_or_connect_sftp`
/// 会自动重建连接，避免重试一直命中已死亡的连接。
pub async fn evict_sftp_session(state: &SftpState, session_id: &str) {
    let client = state.clients.lock().await.remove(session_id);
    state.ssh_handles.lock().await.remove(session_id);
    state.id_name_cache.lock().await.retain(|(sid, _, _), _| sid != session_id);
    state.user_group_cache.lock().await.remove(session_id);
    state.exec_disabled.lock().await.remove(session_id);
    if let Some(client) = client {
        let _ = client.close().await;
        log::info!("[SFTP] Evicted session '{session_id}' from cache after transfer failure");
    }
}

/// 登记某会话写入过断点临时文件的目录：重连时据此扫描清理超龄孤儿断点。
pub async fn register_temp_dir(state: &SftpState, session_id: &str, dir: &str) {
    let mut temp_dirs = state.temp_dirs.lock().await;
    temp_dirs
        .entry(session_id.to_string())
        .or_default()
        .insert(dir.to_string());
}

/// 新建连接后清理该会话登记目录中超龄的 `.veloterm.tmp.*` 孤儿断点（>1 天，尽力而为）。
/// 后台执行不阻塞建连；正常断点（rename 已消费 / 未超龄）不受影响。
async fn cleanup_stale_temp_files_for(state: &SftpState, session_id: &str, client: &SftpClient) {
    let dirs: Vec<String> = {
        let temp_dirs = state.temp_dirs.lock().await;
        temp_dirs
            .get(session_id)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default()
    };
    if dirs.is_empty() {
        return;
    }
    let client = Arc::clone(client);
    let session_id = session_id.to_string();
    tokio::spawn(async move {
        let removed = super::transfer::cleanup_stale_temp_files(&client, &dirs).await;
        if removed > 0 {
            log::info!(
                "[SFTP] Cleaned {removed} stale temp file(s) for session '{session_id}' after reconnect"
            );
        }
    });
}

/// 检查会话底层 SSH 连接是否存活（句柄存在且未被标记为 closed）
pub async fn is_session_alive(state: &SftpState, session_id: &str) -> bool {
    let handles = state.ssh_handles.lock().await;
    if let Some(ssh) = handles.get(session_id) {
        !ssh.is_closed()
    } else {
        false
    }
}

pub async fn get_or_connect_sftp(
    state: &SftpState,
    session_id: &str,
) -> Result<SftpClient, String> {
    {
        // 快速健康检查：若底层 SSH 已经标记为 closed，立即驱逐坏连接，避免盲目命中死缓存
        let is_dead = {
            let handles = state.ssh_handles.lock().await;
            handles.get(session_id).map(|h| h.is_closed()).unwrap_or(false)
        };
        if is_dead {
            log::info!("[SFTP] Detected dead session '{session_id}', evicting before reuse");
            evict_sftp_session(state, session_id).await;
        } else {
            let clients = state.clients.lock().await;
            if let Some(client) = clients.get(session_id) {
                return Ok(Arc::clone(client));
            }
        }
    }

    // 尝试将 session_id 解析为 host_id 进行动态连接。
    // connect_lock 串行化建连：并发请求（如 StrictMode 双执行）共享一次握手，
    // 二次检查缓存避免重复建 SSH 连接。
    if let Ok(host_id) = session_id.parse::<usize>() {
        let _connect_guard = state.connect_lock.lock().await;
        {
            let is_dead = {
                let handles = state.ssh_handles.lock().await;
                handles.get(session_id).map(|h| h.is_closed()).unwrap_or(false)
            };
            if is_dead {
                evict_sftp_session(state, session_id).await;
            } else {
                let clients = state.clients.lock().await;
                if let Some(client) = clients.get(session_id) {
                    return Ok(Arc::clone(client));
                }
            }
        }
        log::info!("[SFTP] Connecting on-demand for host_id={host_id} (session_id={session_id})");
        state.emit_sftp(
            crate::lifecycle::LifecycleKind::Connecting,
            session_id,
            "",
            None,
        );
        let started = std::time::Instant::now();
        let chain = resolve_host_chain(host_id)?;
        // connect_sftp_with_state 内部已登记 clients/ssh_handles；不再二次
        // 插入，避免 drainer 抢先驱逐后又把死连接写回缓存
        let (client, _ssh) = match connect_sftp_with_state(state, session_id, chain).await {
            Ok(c) => c,
            Err(e) => {
                state.emit_sftp(
                    crate::lifecycle::LifecycleKind::Failed,
                    session_id,
                    "",
                    Some(&e),
                );
                return Err(e);
            }
        };
        log::info!(
            "[SFTP] Connected on-demand for host_id={host_id} in {}ms",
            started.elapsed().as_millis()
        );
        state.emit_sftp(
            crate::lifecycle::LifecycleKind::Connected,
            session_id,
            "",
            None,
        );
        // 新建（含断线重连）成功后，顺带清理该会话超龄的孤儿断点临时文件
        cleanup_stale_temp_files_for(state, session_id, &client).await;
        return Ok(client);
    }

    Err(format!(
        "SFTP session '{session_id}' is not connected and is not a valid host id"
    ))
}

pub async fn close_sftp(state: &SftpState, session_id: &str) -> Result<(), String> {
    let client = state.clients.lock().await.remove(session_id);
    state.ssh_handles.lock().await.remove(session_id);
    state.id_name_cache.lock().await.retain(|(sid, _, _), _| sid != session_id);
    state.exec_disabled.lock().await.remove(session_id);
    if let Some(client) = client {
        let _ = client.close().await;
        log::info!("[SFTP] Closed session {session_id}");
        state.emit_sftp(
            crate::lifecycle::LifecycleKind::Disconnected,
            session_id,
            "",
            None,
        );
    }
    Ok(())
}
