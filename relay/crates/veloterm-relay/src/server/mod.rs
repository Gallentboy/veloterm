//! 监听器实现：tcp（本文件）+ ws/quic/udp（各自子模块，共享会话逻辑 `serve_stream`）。

pub mod quic;
pub mod udp;
pub mod ws;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinSet;
use tracing::{info, warn};
use veloterm_relay_proto::frame::Status;
use veloterm_relay_proto::handshake::{send_status, server_handshake, ServerAuth, TargetPolicy};

use crate::config::ResolvedListener;

/// 传输无关的会话逻辑：VLR3 握手（密钥协商 + 加密认证）→ 连接目标 →
/// 终局状态（加密记录）→ 双向搬运（整体跑在加密记录层）→ 日志。
/// tcp/ws/quic 的每连接任务都以各自的（AsyncRead+AsyncWrite）流调用本函数；
/// 并发上限由各传输层在调用前用信号量控制。
pub async fn serve_stream<S>(
    io: S,
    transport: &'static str,
    peer: &str,
    auth: &ServerAuth,
    policy: &TargetPolicy,
    hs_timeout: Duration,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let started = Instant::now();
    let mut session = match server_handshake(io, auth, policy, hs_timeout).await {
        Ok(s) => s,
        Err(e) => {
            warn!(peer, transport, error = %e, "握手拒绝");
            return;
        }
    };
    let target = session.target;
    let principal = session.principal;

    let mut outbound = match TcpStream::connect((target.host.as_str(), target.port)).await {
        Ok(s) => s,
        Err(e) => {
            warn!(peer, transport, %target, error = %e, "目标连接失败");
            let _ = send_status(&mut session.stream, Status::ConnectFailed).await;
            return;
        }
    };
    if send_status(&mut session.stream, Status::Ok).await.is_err() {
        return; // 客户端在终局状态前跑了
    }
    info!(peer, transport, %target, principal, "中继连接成功");

    let _ = outbound.set_nodelay(true);
    match tokio::io::copy_bidirectional(&mut session.stream, &mut outbound).await {
        Ok((up, down)) => info!(
            peer, transport, %target, principal,
            up_bytes = up, down_bytes = down,
            duration_ms = started.elapsed().as_millis() as u64,
            "中继连接断开"
        ),
        Err(e) => warn!(
            peer, transport, %target, principal,
            error = %e,
            duration_ms = started.elapsed().as_millis() as u64,
            "中继连接断开（搬运中断）"
        ),
    }
}

/// TCP 监听器。shutdown 变更即退出并终止在途连接（中继重启本就断会话）。
pub async fn run_tcp(
    listener: ResolvedListener,
    auth: Arc<ServerAuth>,
    conn_limit: Arc<Semaphore>,
    handshake_timeout: Duration,
    shutdown: watch::Receiver<()>,
) -> anyhow::Result<()> {
    let tcp = TcpListener::bind(listener.bind)
        .await
        .map_err(|e| anyhow::anyhow!("监听 {} 绑定失败: {e}", listener.bind))?;
    run_tcp_on(tcp, listener, auth, conn_limit, handshake_timeout, shutdown).await
}

/// 在已绑定的 TcpListener 上服务（测试注入用：绑定时机由调用方掌控，避免竞态）。
pub async fn run_tcp_on(
    tcp: TcpListener,
    listener: ResolvedListener,
    auth: Arc<ServerAuth>,
    conn_limit: Arc<Semaphore>,
    handshake_timeout: Duration,
    mut shutdown: watch::Receiver<()>,
) -> anyhow::Result<()> {
    info!(bind = %tcp.local_addr()?, "tcp listener ready");

    let policy = TargetPolicy {
        default_target: listener.default_target.clone(),
        allowed: listener.allowed.clone(),
    };
    let mut tasks: JoinSet<()> = JoinSet::new();
    // 周期性回收已完成的连接任务句柄，避免长运行期 JoinSet 单调增长
    let mut reap = tokio::time::interval(Duration::from_secs(30));
    reap.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            _ = shutdown.changed() => break,
            _ = reap.tick() => {
                while tasks.try_join_next().is_some() {}
            }
            accepted = tcp.accept() => match accepted {
                Ok((stream, peer)) => {
                    // try_acquire：握手洪峰也不能阻塞 accept 循环
                    let permit = match conn_limit.clone().try_acquire_owned() {
                        Ok(p) => p,
                        Err(_) => {
                            warn!(%peer, "并发上限已满，拒绝入连");
                            drop(stream);
                            continue;
                        }
                    };
                    tasks.spawn(handle_tcp_conn(
                        stream,
                        peer,
                        auth.clone(),
                        policy.clone(),
                        handshake_timeout,
                        permit,
                    ));
                    while tasks.try_join_next().is_some() {}
                }
                Err(e) => {
                    warn!(error = %e, "accept 失败");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
        }
    }
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
    Ok(())
}

async fn handle_tcp_conn(
    stream: TcpStream,
    peer: SocketAddr,
    auth: Arc<ServerAuth>,
    policy: TargetPolicy,
    handshake_timeout: Duration,
    _permit: tokio::sync::OwnedSemaphorePermit,
) {
    let _ = stream.set_nodelay(true);
    serve_stream(stream, "tcp", &peer.to_string(), &auth, &policy, handshake_timeout).await;
}
