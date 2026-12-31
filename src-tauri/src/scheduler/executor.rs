//! 定时任务执行器：按 task_type 分派，v1 支持本地命令与 SSH 远程命令。
//!
//! 两种类型都是"一次性执行 → 收集输出 → 记日志"语义，不维护长连接：
//! - **local_command**：tokio::process（shell 语义），设 cwd，超时保护
//!   （默认 10 分钟），stdout/stderr 各取尾部 2KB 入库；
//! - **ssh_command**：每次独立建连（`connect_ssh_chain_headless`——无头
//!   形态，未知公钥内联决策、认证失败直接返回），channel exec 跑命令、
//!   收集输出后断开。不复用交互终端会话：定时任务不污染终端，代价是
//!   每次执行的重连开销。

use std::time::Duration;

use super::{ScheduledTask, TaskEvent};

/// D2 按任务读取超时（默认 600s）
fn task_timeout(task: &ScheduledTask) -> Duration {
    Duration::from_secs(task.timeout_secs.unwrap_or(600))
}

/// 解析环境变量 JSON（自动清理前导 $ 与两端空白，容错用户误填 $VAR）
fn parse_env_vars(task: &ScheduledTask) -> std::collections::HashMap<String, String> {
    let raw: std::collections::HashMap<String, String> = task
        .env_vars
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    let mut clean = std::collections::HashMap::with_capacity(raw.len());
    for (mut k, v) in raw {
        while k.starts_with('$') {
            k.remove(0);
        }
        let k = k.trim().to_string();
        if !k.is_empty() && !k.contains('=') && !k.contains('\0') {
            clean.insert(k, v);
        }
    }
    clean
}

/// 合法 POSIX 环境变量名 `[A-Za-z_][A-Za-z0-9_]*`
fn is_valid_env_name(k: &str) -> bool {
    let mut chars = k.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// POSIX shell 单引号安全转义
fn shell_single_quote(v: &str) -> String {
    format!("'{}'", v.replace('\'', "'\\''"))
}

/// 为 shell 命令准备执行文本：
/// - Unix / SSH：合法标识符变量经 `export KEY='VAL';` 注入，命令里的 `$KEY` / `${KEY}`
///   保持原样由 shell 展开；非标识符变量名（如中文变量名，POSIX 无法 export）退化为
///   单引号字面量替换；
/// - Windows cmd：将 `$KEY` / `${KEY}` 归一为 `%KEY%` 环境引用（值由 cmd.envs 注入环境块）。
///
/// 绝不把不可信值（上游 stdout/stderr 尾部等）直接拼进命令文本——旧实现的无引号文本
/// 替换会把上游输出里的 `;` / `$()` / 引号变成命令注入或引号破坏。
fn prepare_shell_command(
    raw_command: &str,
    env_map: &std::collections::HashMap<String, String>,
    is_windows: bool,
) -> String {
    if env_map.is_empty() {
        return raw_command.to_string();
    }

    let mut final_cmd = raw_command.to_string();

    // 按 key 长度降序排序，避免短前缀先替换（如 FOO 先于 FOOBAR）
    let mut sorted_keys: Vec<&String> = env_map.keys().collect();
    sorted_keys.sort_by_key(|k| std::cmp::Reverse(k.len()));

    if is_windows {
        for k in sorted_keys {
            if k.contains('%') || k.contains('\r') || k.contains('\n') {
                continue;
            }
            let win_ref = format!("%{k}%");
            final_cmd = final_cmd.replace(&format!("${{{k}}}"), &win_ref);
            final_cmd = final_cmd.replace(&format!("${k}"), &win_ref);
        }
        return final_cmd;
    }

    let mut prefix = String::new();
    for k in sorted_keys {
        let Some(v) = env_map.get(k) else { continue };
        if is_valid_env_name(k) {
            prefix.push_str(&format!("export {}={}; ", k, shell_single_quote(v)));
        } else if !k.is_empty() && !k.contains('\0') {
            let quoted = shell_single_quote(v);
            final_cmd = final_cmd.replace(&format!("${{{k}}}"), &quoted);
            final_cmd = final_cmd.replace(&format!("${k}"), &quoted);
        }
    }
    if !prefix.is_empty() {
        final_cmd = format!("{}{}", prefix, final_cmd);
    }
    final_cmd
}

/// stdout / stderr 各保留的尾部字节数（入库截取）
const OUTPUT_TAIL_BYTES: usize = 2048;
/// 子进程 / SSH 输出捕获上限（只留尾部，防大输出 OOM）
const CAPTURE_TAIL_BYTES: usize = 64 * 1024;

/// 读取流并只保留尾部 `cap` 字节（持续排空管道，避免子进程写阻塞）
async fn read_tail_capped<R: tokio::io::AsyncRead + Unpin>(mut reader: R, cap: usize) -> Vec<u8> {
    use tokio::io::AsyncReadExt;
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let Some(bytes) = chunk.get(..n) else { break };
                buf.extend_from_slice(bytes);
                if buf.len() > cap * 2 {
                    let excess = buf.len() - cap;
                    buf.drain(..excess);
                }
            }
        }
    }
    buf
}

/// 将 SSH 分片追加进尾部缓冲
fn push_tail_bytes(buf: &mut Vec<u8>, data: &[u8], cap: usize) {
    buf.extend_from_slice(data);
    if buf.len() > cap * 2 {
        let excess = buf.len() - cap;
        buf.drain(..excess);
    }
}

/// D1 失败通知：系统通知 + webhook
pub async fn send_notification(task: &ScheduledTask, exit_code: Option<i32>, stderr: &str, app: &tauri::AppHandle) {
    let is_failure = exit_code != Some(0);
    let should_notify = match task.notify_on.as_deref() {
        Some("always") => true,
        Some("failure") => is_failure,
        _ => false,
    };
    if !should_notify {
        return;
    }

    let status = if is_failure { "失败" } else { "成功" };
    let title = format!("定时任务 {}：{}", task.name, status);
    let body = if is_failure && !stderr.is_empty() {
        let preview: String = stderr.chars().take(200).collect();
        format!("退出码 {:?}：{}", exit_code, preview)
    } else {
        format!("任务「{}」执行{}", task.name, status)
    };

    // 系统通知（跨平台：macOS 通知中心 / Windows Toast / Linux libnotify）
    use tauri_plugin_notification::NotificationExt;
    let _ = app.notification().builder().title(&title).body(&body).show();

    // Webhook（POST JSON）
    if let Some(url) = task.webhook_url.as_deref()
        && !url.is_empty()
    {
        let payload = serde_json::json!({
            "task": task.name,
            "taskId": task.id,
            "status": if is_failure { "failed" } else { "success" },
            "exitCode": exit_code,
            "stderrTail": stderr,
            "timestamp": chrono::Utc::now().to_rfc3339(),
        });
        let _ = reqwest::Client::new()
            .post(url)
            .json(&payload)
            .timeout(Duration::from_secs(10))
            .send()
            .await;
    }
}

pub struct ExecResult {
    pub exit_code: Option<i32>,
    pub stdout_tail: String,
    pub stderr_tail: String,
}

pub async fn execute(task: &ScheduledTask, pool: &crate::db::DbPool) -> ExecResult {
    let result = match task.task_type.as_str() {
        "local_command" => exec_local(task).await,
        "ssh_command" => exec_ssh(task, pool).await,
        "js_script" => exec_js(task).await,
        other => Err(format!("未知任务类型：{other}")),
    };
    match result {
        Ok(r) => r,
        Err(msg) => ExecResult {
            exit_code: Some(-1),
            stdout_tail: String::new(),
            stderr_tail: msg,
        },
    }
}

fn tail(s: &str) -> String {
    if s.len() <= OUTPUT_TAIL_BYTES {
        s.to_string()
    } else {
        let start = s.len() - OUTPUT_TAIL_BYTES;
        // 对齐 UTF-8 字符边界
        let start = s
            .char_indices()
            .map(|(i, _)| i)
            .find(|&i| i >= start)
            .unwrap_or(start);
        s[start..].to_string()
    }
}

async fn exec_local(task: &ScheduledTask) -> Result<ExecResult, String> {
    let shell = if cfg!(windows) { "cmd" } else { "sh" };
    let flag = if cfg!(windows) { "/C" } else { "-c" };

    let mut cmd = tokio::process::Command::new(shell);
    // Unix 下加 -l 走登录 shell：macOS GUI 应用的 PATH 只有
    // /usr/bin:/bin:/usr/sbin:/sbin（launchd 继承），homebrew/npm/cargo/
    // ~/.local/bin 装的命令全部找不到（用户实锄 surge: command not found）。
    // -l 让 sh source /etc/profile + ~/.profile，用户完整 PATH 生效；
    // Windows 的 cmd /C 天然继承系统环境变量，不需要
    if !cfg!(windows) {
        cmd.arg("-l");
    }
    // 注入自定义环境变量到进程环境块
    let env_map = parse_env_vars(task);
    if !env_map.is_empty() {
        cmd.envs(&env_map);
    }
    let command_to_run = prepare_shell_command(&task.command, &env_map, cfg!(windows));
    cmd.arg(flag).arg(command_to_run);
    if let Some(dir) = task.working_dir.as_deref() {
        cmd.current_dir(dir);
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        // 超时 / 提前返回（future 被 drop）时自动杀死子进程
        .kill_on_drop(true);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动命令失败：{e}（命令：{}）", task.command))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    // 并行读 stdout/stderr（尾部有界捕获）+ 等待退出，整体套超时
    let read_and_wait = async {
        let stdout_fut = async move {
            match stdout_pipe {
                Some(p) => read_tail_capped(p, CAPTURE_TAIL_BYTES).await,
                None => Vec::new(),
            }
        };
        let stderr_fut = async move {
            match stderr_pipe {
                Some(p) => read_tail_capped(p, CAPTURE_TAIL_BYTES).await,
                None => Vec::new(),
            }
        };
        let (stdout_bytes, stderr_bytes) = tokio::join!(stdout_fut, stderr_fut);
        child.wait().await.map(|status| (status, stdout_bytes, stderr_bytes))
    };

    let timeout = task_timeout(task);
    let (status, stdout_buf, stderr_buf) = match tokio::time::timeout(timeout, read_and_wait).await {
        Ok(Ok(v)) => v,
        Ok(Err(e)) => return Err(format!("等待命令退出失败：{e}")),
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            return Err(format!("执行超时（>{}s），已终止", timeout.as_secs()));
        }
    };

    Ok(ExecResult {
        exit_code: status.code(),
        stdout_tail: tail(&String::from_utf8_lossy(&stdout_buf)),
        stderr_tail: tail(&String::from_utf8_lossy(&stderr_buf)),
    })
}

async fn exec_ssh(task: &ScheduledTask, pool: &crate::db::DbPool) -> Result<ExecResult, String> {
    let host_id = task
        .host_id
        .ok_or("SSH 任务缺少目标主机（host_id 为空）")?;

    // 从 host_store 查找目标（与 terminal/manager.rs 的解析路径同源）
    let store = crate::db::load_host_store(pool)
        .map_err(|e| format!("读取主机库失败：{e}"))?;
    let host = store
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("主机 {host_id} 不存在（已被删除？）"))?;

    let opts = crate::terminal::ssh::TargetSSHOptions {
        host: host.host.clone(),
        port: host.port,
        username: host.username.clone(),
        allow_insecure_algos: host.allow_insecure_algos,
        auth: host.auth.clone(),
        jump_host: None,
        host_key_verification: host.host_key_verification,
        relay: None,
    };

    let known_hosts = crate::terminal::ssh::known_hosts::KnownHosts::global();

    // 临时 session_id（与终端管理器不冲突）；headless 形态：未知公钥内联
    // 决策、认证失败直接返回
    let session_id = usize::MAX / 4;
    let conn = crate::terminal::ssh::client::connect_ssh_chain_headless(
        session_id,
        vec![opts],
        known_hosts,
    )
    .await
    .map_err(|e| format!("SSH 连接失败：{e}"))?;

    // 与 resource_monitor 的 ExecCapture 同型：channel → exec → 消费
    let timeout = task_timeout(task);
    let mut channel = tokio::time::timeout(timeout, conn.0.channel_open_session())
        .await
        .map_err(|_| format!("SSH 通道超时（>{}s）", timeout.as_secs()))?
        .map_err(|e| format!("打开 SSH 通道失败：{e}"))?;

    // 组装 SSH 执行命令（模板插值 + export 环境变量前置）
    let env_map = parse_env_vars(task);
    let command_to_run = prepare_shell_command(&task.command, &env_map, false);

    channel
        .exec(true, command_to_run.as_str())
        .await
        .map_err(|e| format!("发送命令失败：{e}"))?;

    // 与 sftp_exec_capture_status 同型：wait() 循环分别收集 Data / ExtendedData，
    // 并捕获远端进程真实退出码（不再硬编码 Some(0)）
    let mut stdout_buf: Vec<u8> = Vec::new();
    let mut stderr_buf: Vec<u8> = Vec::new();
    let mut exit_code: Option<u32> = None;
    let wait_result = tokio::time::timeout(timeout, async {
        loop {
            match channel.wait().await {
                Some(russh::ChannelMsg::Data { ref data }) => {
                    push_tail_bytes(&mut stdout_buf, data, CAPTURE_TAIL_BYTES);
                }
                Some(russh::ChannelMsg::ExtendedData { ref data, .. }) => {
                    push_tail_bytes(&mut stderr_buf, data, CAPTURE_TAIL_BYTES);
                }
                Some(russh::ChannelMsg::ExitStatus { exit_status }) => {
                    exit_code = Some(exit_status);
                }
                Some(russh::ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
    })
    .await;
    drop(channel);
    let _ = conn
        .0
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;
    wait_result.map_err(|_| format!("SSH 执行超时（>{}s）", timeout.as_secs()))?;

    Ok(ExecResult {
        exit_code: exit_code.map(|c| c as i32),
        stdout_tail: tail(&String::from_utf8_lossy(&stdout_buf)),
        stderr_tail: tail(&String::from_utf8_lossy(&stderr_buf)),
    })
}

/// JS 脚本执行器（内嵌 V8 引擎执行，支持 fetch/fs/crypto/sys 等能力）
async fn exec_js(task: &ScheduledTask) -> Result<ExecResult, String> {
    let timeout = task_timeout(task);
    let source = if let Some(ref env_json) = task.env_vars {
        format!("const env = Object.freeze({});\n{}", env_json, task.command)
    } else {
        task.command.clone()
    };
    let is_ts = source.contains("interface ")
        || source.contains("type ")
        || source.contains("enum ")
        || source.contains(": number")
        || source.contains(": string")
        || source.contains(": boolean");
    let language = if is_ts {
        crate::js_runtime::JsLanguage::Typescript
    } else {
        crate::js_runtime::JsLanguage::Javascript
    };

    tokio::task::spawn_blocking(move || {
        let options = crate::js_runtime::JsRunOptions {
            timeout,
            heap_limit_mb: crate::js_runtime::DEFAULT_HEAP_LIMIT_MB,
            language,
        };
        match crate::js_runtime::run_script(&source, &options) {
            Ok(outcome) => {
                let mut stdout_lines = Vec::new();
                let mut stderr_lines = Vec::new();
                for line in outcome.console {
                    match line.level {
                        crate::js_runtime::ConsoleLevel::Error => stderr_lines.push(line.text),
                        _ => stdout_lines.push(line.text),
                    }
                }
                if let Some(res) = outcome.result_json
                    && !res.is_empty()
                    && res != "null"
                {
                    stdout_lines.push(format!("[return] {res}"));
                }
                Ok(ExecResult {
                    exit_code: Some(0),
                    stdout_tail: tail(&stdout_lines.join("\n")),
                    stderr_tail: tail(&stderr_lines.join("\n")),
                })
            }
            Err(e) => {
                let err_msg = format!("{e}");
                Ok(ExecResult {
                    exit_code: Some(1),
                    stdout_tail: String::new(),
                    stderr_tail: tail(&err_msg),
                })
            }
        }
    })
    .await
    .map_err(|e| format!("JS 任务调度失败：{e}"))?
}

/// 便捷：构造 started 事件
pub fn started_event(task: &ScheduledTask, ts: i64) -> TaskEvent {
    TaskEvent {
        task_id: task.id.clone(),
        task_name: task.name.clone(),
        kind: "started".to_string(),
        started_at: ts,
        finished_at: None,
        exit_code: None,
        message: None,
    }
}

/// 便捷：构造 finished 事件
pub fn finished_event(
    task: &ScheduledTask,
    started_ts: i64,
    finished_ts: i64,
    exit_code: Option<i32>,
    stderr: &str,
) -> TaskEvent {
    TaskEvent {
        task_id: task.id.clone(),
        task_name: task.name.clone(),
        kind: if exit_code == Some(0) { "success".to_string() } else { "failed".to_string() },
        started_at: started_ts,
        finished_at: Some(finished_ts),
        exit_code,
        message: if stderr.is_empty() { None } else { Some(tail(stderr)) },
    }
}

/// 便捷：构造 skipped_running 事件（单实例互斥跳过）
pub fn skipped_event(
    task: &ScheduledTask,
    timestamp: i64,
    reason: &str,
) -> TaskEvent {
    TaskEvent {
        task_id: task.id.clone(),
        task_name: task.name.clone(),
        kind: "skipped_running".to_string(),
        started_at: timestamp,
        finished_at: Some(timestamp),
        exit_code: Some(-2),
        message: Some(reason.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_task(command: &str) -> ScheduledTask {
        ScheduledTask {
            id: "js-test-1".to_string(),
            name: "JS测试任务".to_string(),
            cron_expr: "* * * * *".to_string(),
            task_type: "js_script".to_string(),
            command: command.to_string(),
            working_dir: None,
            host_id: None,
            enabled: true,
            created_at: 0,
            updated_at: 0,
            last_run_at: None,
            last_status: None,
            notify_on: None,
            webhook_url: None,
            timeout_secs: None,
            max_retries: None,
            retry_backoff_secs: None,
            run_at: None,
            retention_days: None,
            env_vars: None,
            concurrency_policy: None,
            catchup_window_hours: None,
            on_success_task_id: None,
            on_failure_task_id: None,
        }
    }

    #[tokio::test]
    async fn test_exec_js_success() {
        let task = dummy_task("console.log('hello from scheduler'); 1 + 2;");
        let res = exec_js(&task).await.unwrap();
        assert_eq!(res.exit_code, Some(0));
        assert!(res.stdout_tail.contains("hello from scheduler"));
        assert!(res.stdout_tail.contains("[return] 3"));
        assert!(res.stderr_tail.is_empty());
    }

    #[tokio::test]
    async fn test_exec_js_error() {
        let task = dummy_task("throw new Error('boom');");
        let res = exec_js(&task).await.unwrap();
        assert_eq!(res.exit_code, Some(1));
        assert!(res.stderr_tail.contains("boom"));
    }

    #[tokio::test]
    async fn test_exec_local_env() {
        let mut task = dummy_task("echo $MY_TEST_VAR and $测试变量 and $FOO");
        task.task_type = "local_command".to_string();
        task.env_vars = Some(r#"{"MY_TEST_VAR":"val123", "测试变量":"中文值456", "$FOO":"bar789"}"#.to_string());
        let res = exec_local(&task).await.unwrap();
        assert_eq!(res.exit_code, Some(0));
        assert!(res.stdout_tail.contains("val123"), "stdout_tail: {}", res.stdout_tail);
        assert!(res.stdout_tail.contains("中文值456"), "stdout_tail: {}", res.stdout_tail);
        assert!(res.stdout_tail.contains("bar789"), "stdout_tail: {}", res.stdout_tail);
    }
}
