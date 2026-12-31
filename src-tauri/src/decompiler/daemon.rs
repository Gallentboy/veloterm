//! Vineflower 常驻守护子进程（Daemon / Worker）生命周期管理器
//!
//! - 惰性拉起：只有当首次请求反编译时才启动常驻 Java 子进程
//! - 极速响应：通过 stdin/stdout 单行管道保持长连接，JVM 预热后单次反编译只要 5ms ~ 15ms
//! - JRE 探测：支持优先探测用户裁剪的内置 JRE (resources/jre)，回落到 JAVA_HOME 与系统 PATH
//! - 优雅释放：支持空闲超时自动退出，或随应用退出时自动回收，绝无僵尸进程

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 单次反编译响应读取超时（JVM 预热后正常 5~15ms，60s 为宽容上限）
const RESPONSE_READ_TIMEOUT: Duration = Duration::from_secs(60);

/// 状态信息
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DecompilerStatus {
    pub jre_found: bool,
    pub jre_path: Option<String>,
    pub jre_version: Option<String>,
    pub worker_jar_found: bool,
    pub vineflower_jar_found: bool,
    pub is_running: bool,
}

pub struct DecompilerDaemon {
    child: Child,
    stdin: ChildStdin,
    /// 输出读取器：响应超时路径会 take 到工作线程，超时后置 None（下次 ensure 重拉）
    reader: Option<BufReader<ChildStdout>>,
    last_used: Instant,
}

pub struct DecompilerManager {
    daemon: Arc<Mutex<Option<DecompilerDaemon>>>,
    request_counter: AtomicU64,
    custom_jre_dir: Mutex<Option<PathBuf>>,
}

impl Default for DecompilerManager {
    fn default() -> Self {
        Self::new()
    }
}

impl DecompilerManager {
    pub fn new() -> Self {
        Self {
            daemon: Arc::new(Mutex::new(None)),
            request_counter: AtomicU64::new(1),
            custom_jre_dir: Mutex::new(None),
        }
    }

    /// 设置自定义/裁剪版 JRE 路径
    pub fn set_custom_jre_dir<P: AsRef<Path>>(&self, path: P) {
        let mut lock = self.custom_jre_dir.lock().unwrap();
        *lock = Some(path.as_ref().to_path_buf());
    }

    /// 探测可用的 Java 17+ 可执行文件路径
    pub fn find_java_bin(&self) -> Option<PathBuf> {
        let exe_name = if cfg!(windows) { "java.exe" } else { "java" };

        let mut candidates = Vec::new();

        // 1. 用户自定义/显式配置的 JRE
        if let Ok(guard) = self.custom_jre_dir.lock() {
            if let Some(ref dir) = *guard {
                candidates.push(dir.join("bin").join(exe_name));
                candidates.push(dir.join(exe_name));
            }
        }

        // 2. 检查程序同级或 resources/jre 目录（为用户 jlink 裁剪 JRE 预留的位置）
        let resource_roots = get_candidate_resource_roots();
        for root in &resource_roots {
            candidates.push(root.join("jre").join("bin").join(exe_name));
            candidates.push(root.join("resources").join("jre").join("bin").join(exe_name));
            candidates.push(root.join("bin").join(exe_name));
        }

        // 3. 专用环境变量 VELOTERM_JAVA_HOME
        if let Ok(val) = std::env::var("VELOTERM_JAVA_HOME") {
            candidates.push(PathBuf::from(val).join("bin").join(exe_name));
        }

        // 4. macOS 专用: /usr/libexec/java_home (智能寻找 17, 21, 25 等高版本 JDK)
        #[cfg(target_os = "macos")]
        {
            for v in &["17", "21", "25", "17+"] {
                if let Ok(out) = Command::new("/usr/libexec/java_home").arg("-v").arg(v).output() {
                    if out.status.success() {
                        let home_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
                        if !home_str.is_empty() {
                            candidates.push(PathBuf::from(home_str).join("bin").join(exe_name));
                        }
                    }
                }
            }
        }

        // 5. 常规环境变量 JAVA_HOME
        if let Ok(val) = std::env::var("JAVA_HOME") {
            candidates.push(PathBuf::from(val).join("bin").join(exe_name));
        }

        // 6. 检查系统 PATH 中的 java
        if let Ok(out) = Command::new("which").arg(exe_name).output() {
            if out.status.success() {
                let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !p.is_empty() {
                    candidates.push(PathBuf::from(p));
                }
            }
        }

        // 优先挑选存在且版本 >= 17 的 JRE
        for candidate in &candidates {
            if candidate.exists() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if let Ok(meta) = candidate.metadata() {
                        let mode = meta.permissions().mode();
                        if mode & 0o111 == 0 {
                            let mut perms = meta.permissions();
                            perms.set_mode(mode | 0o755);
                            let _ = std::fs::set_permissions(candidate, perms);
                        }
                    }
                }
                if is_java_17_or_higher(candidate) {
                    return Some(candidate.clone());
                }
            }
        }

        // 兜底：如果没找到明确 >= 17 的，但有存在的候选，也返回
        for candidate in candidates {
            if candidate.exists() {
                return Some(candidate);
            }
        }

        None
    }

    /// 定位 vineflower.jar 与 velo-worker.jar
    pub fn find_decompiler_jars(&self) -> (Option<PathBuf>, Option<PathBuf>) {
        let roots = get_candidate_resource_roots();
        let mut vineflower = None;
        let mut worker = None;

        for root in roots {
            let vf = root.join("decompiler").join("vineflower.jar");
            if vf.exists() && vineflower.is_none() {
                vineflower = Some(vf);
            }
            let wk = root.join("decompiler").join("velo-worker.jar");
            if wk.exists() && worker.is_none() {
                worker = Some(wk);
            }
        }

        (vineflower, worker)
    }

    /// 获取当前反编译器就绪状态
    pub fn get_status(&self) -> DecompilerStatus {
        let java_bin = self.find_java_bin();
        let (vf_jar, wk_jar) = self.find_decompiler_jars();

        let jre_found = java_bin.is_some();
        let jre_path = java_bin.as_ref().map(|p| p.to_string_lossy().to_string());

        let jre_version = java_bin.and_then(|bin| {
            Command::new(bin).arg("-version").output().ok().map(|out| {
                let s = String::from_utf8_lossy(&out.stderr);
                s.lines().next().unwrap_or("").to_string()
            })
        });

        let is_running = {
            if let Ok(guard) = self.daemon.lock() {
                guard.is_some()
            } else {
                false
            }
        };

        DecompilerStatus {
            jre_found,
            jre_path,
            jre_version,
            worker_jar_found: wk_jar.is_some(),
            vineflower_jar_found: vf_jar.is_some(),
            is_running,
        }
    }

    /// 确保常驻进程启动（子进程已退出或输出通道失效时自动重拉）
    fn ensure_daemon_started(&self) -> Result<(), String> {
        let mut lock = self.daemon.lock().map_err(|e| format!("锁竞争失败: {}", e))?;
        if lock.is_some() {
            let healthy = match lock.as_mut() {
                Some(daemon) => {
                    daemon.reader.is_some() && matches!(daemon.child.try_wait(), Ok(None))
                }
                None => false,
            };
            if healthy {
                return Ok(());
            }
            eprintln!("[decompiler] 常驻 Worker 已退出或通道失效，清理后重新拉起");
            if let Some(mut dead) = lock.take() {
                let _ = dead.child.kill();
                let _ = dead.child.wait();
            }
        }

        let java_bin = self.find_java_bin().ok_or_else(|| {
            "未检测到可用的 JRE / Java 运行环境，无法启动常驻反编译进程。请确保系统已安装 Java 17+ 或内置了 JRE。".to_string()
        })?;

        let (vf_jar, wk_jar) = self.find_decompiler_jars();
        let roots_repr = get_candidate_resource_roots()
            .into_iter()
            .map(|r| r.to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("; ");

        let vf_jar = vf_jar.ok_or_else(|| {
            format!(
                "未找到 vineflower.jar 资源文件。已排查候选根目录: [{}]",
                roots_repr
            )
        })?;
        let wk_jar = wk_jar.ok_or_else(|| {
            format!(
                "未找到 velo-worker.jar 资源文件。已排查候选根目录: [{}]",
                roots_repr
            )
        })?;

        // 拼接 classpath (Windows 用 ';'，Unix 用 ':')
        let cp_separator = if cfg!(windows) { ";" } else { ":" };
        let cp = format!("{}{}{}", vf_jar.to_string_lossy(), cp_separator, wk_jar.to_string_lossy());

        eprintln!("[decompiler] 启动常驻 Java Worker: java={:?}, classpath={}", java_bin, cp);

        let mut cmd = Command::new(&java_bin);
        cmd.arg("-Xms512m")
            .arg("-Xmx512m")
            .arg("-XX:+AlwaysPreTouch")
            .arg("-XX:+UseG1GC")
            .arg("-XX:MaxGCPauseMillis=20")
            .arg("-XX:+UseStringDeduplication");

        // Java 24/25 JEP 450: 紧凑对象头 (Compact Object Headers) - 开启 64 位紧凑头，大幅压缩 AST 节点体积并提升 CPU Cache 命中率
        if is_java_24_or_higher(&java_bin) {
            eprintln!("[decompiler] 激活 Java 25 专属 JEP 450: -XX:+UnlockExperimentalVMOptions -XX:+UseCompactObjectHeaders");
            cmd.arg("-XX:+UnlockExperimentalVMOptions");
            cmd.arg("-XX:+UseCompactObjectHeaders");
        }

        cmd.arg("-Djava.awt.headless=true")
            .arg("-Dfile.encoding=UTF-8")
            .arg("-cp")
            .arg(cp)
            .arg("com.veloterm.decompiler.VeloDecompilerWorker")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("启动常驻 Java Worker 失败: {}", e))?;

        let stdin = child.stdin.take().ok_or("无法捕获子进程 stdin")?;
        let stdout = child.stdout.take().ok_or("无法捕获子进程 stdout")?;
        let mut reader = BufReader::new(stdout);

        // 等待握手信号 "READY"
        let mut ready_line = String::new();
        reader
            .read_line(&mut ready_line)
            .map_err(|e| format!("等待 Worker 握手失败: {}", e))?;

        if !ready_line.trim().starts_with("READY") {
            let _ = child.kill();
            return Err(format!("Worker 握手异常: {}", ready_line));
        }

        *lock = Some(DecompilerDaemon {
            child,
            stdin,
            reader: Some(reader),
            last_used: Instant::now(),
        });

        Ok(())
    }

    /// 反编译单个 Class 的原始字节码，返回 Java 源代码
    pub fn decompile_class(&self, class_name: &str, class_bytes: &[u8]) -> Result<String, String> {
        let start = Instant::now();
        eprintln!("[decompiler] 接收到反编译请求: {}, 原始大小: {} bytes", class_name, class_bytes.len());

        self.ensure_daemon_started()?;

        let mut lock = self.daemon.lock().map_err(|e| format!("锁竞争失败: {}", e))?;
        let daemon = lock.as_mut().ok_or("常驻 Worker 未运行")?;

        let req_id = self.request_counter.fetch_add(1, Ordering::SeqCst);
        let b64_bytes = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, class_bytes);

        // 发送单行请求: REQ \t <reqId> \t <className> \t <base64Bytes> \n
        writeln!(daemon.stdin, "REQ\t{}\t{}\t{}", req_id, class_name, b64_bytes)
            .map_err(|e| format!("写入管道失败: {}", e))?;
        daemon.stdin.flush().map_err(|e| format!("刷新管道失败: {}", e))?;

        // 接收单行响应: RES \t <reqId> \t OK/ERR \t <base64Payload>
        // read_line 带超时：把 reader 交给工作线程读取，超时则杀 Worker，避免永久持锁挂死
        let reader = daemon
            .reader
            .take()
            .ok_or("常驻 Worker 输出通道不可用")?;
        let (line_tx, line_rx) = std::sync::mpsc::channel();
        let reader_thread = std::thread::spawn(move || {
            let mut reader = reader;
            let mut line = String::new();
            let res = reader.read_line(&mut line).map(|_| line);
            let _ = line_tx.send(res);
            reader
        });
        let resp_line = match line_rx.recv_timeout(RESPONSE_READ_TIMEOUT) {
            Ok(Ok(line)) => {
                if let Ok(reader) = reader_thread.join() {
                    daemon.reader = Some(reader);
                }
                line
            }
            Ok(Err(e)) => {
                let _ = reader_thread.join();
                return Err(format!("读取 Worker 响应失败: {}", e));
            }
            Err(_) => {
                let _ = daemon.child.kill();
                let _ = daemon.child.wait();
                let _ = reader_thread.join();
                return Err(format!(
                    "等待 Worker 响应超时（>{}s），已终止常驻进程",
                    RESPONSE_READ_TIMEOUT.as_secs()
                ));
            }
        };

        daemon.last_used = Instant::now();

        let resp_line_trimmed = resp_line.trim();
        let parts: Vec<&str> = resp_line_trimmed.split('\t').collect();
        if parts.len() < 4 || parts.first().copied() != Some("RES") {
            return Err(format!("Worker 响应格式错误: {}", resp_line_trimmed));
        }
        let expected_req_id = req_id.to_string();
        if parts.get(1).copied() != Some(expected_req_id.as_str()) {
            let _ = daemon.child.kill();
            return Err(format!(
                "Worker 响应 reqId 不匹配: 期望 {}，实际 {}",
                expected_req_id,
                parts.get(1).copied().unwrap_or("")
            ));
        }

        let status = parts.get(2).copied().unwrap_or("");
        let b64_payload = parts.get(3).copied().unwrap_or("");

        let payload_bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64_payload)
            .map_err(|e| format!("解码 Base64 响应失败: {}", e))?;
        let payload_text = String::from_utf8_lossy(&payload_bytes).to_string();

        eprintln!("[decompiler] 反编译响应完成: {}, status={}, 耗时: {:?}", class_name, status, start.elapsed());

        if status == "OK" {
            Ok(payload_text)
        } else {
            Err(payload_text)
        }
    }

    /// 停止常驻 Worker 进程并释放内存（宽限 500ms 后超时强杀）
    pub fn stop_daemon(&self) {
        if let Ok(mut lock) = self.daemon.lock() {
            if let Some(mut daemon) = lock.take() {
                let _ = writeln!(daemon.stdin, "EXIT");
                let _ = daemon.stdin.flush();
                // 宽限 500ms 等待优雅退出；仍未退出则强杀并回收，绝不无限 wait 阻塞调用方
                let deadline = Instant::now() + Duration::from_millis(500);
                loop {
                    match daemon.child.try_wait() {
                        Ok(Some(_)) => return,
                        Ok(None) => {
                            if Instant::now() >= deadline {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        Err(_) => break,
                    }
                }
                let _ = daemon.child.kill();
                let _ = daemon.child.wait();
            }
        }
    }
}

/// 检测 Java 版本是否大于等于 17
fn is_java_17_or_higher(java_bin: &Path) -> bool {
    if let Ok(out) = Command::new(java_bin).arg("-version").output() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        for line in stderr.lines() {
            if line.contains("version") {
                if let Some(start) = line.find('"') {
                    let ver_str = &line[start + 1..];
                    if let Some(end) = ver_str.find('"') {
                        let v = &ver_str[..end];
                        // 1.8 -> 8
                        if v.starts_with("1.") {
                            return false;
                        }
                        let major: u32 = v.split('.').next().unwrap_or("0").parse().unwrap_or(0);
                        return major >= 17;
                    }
                }
            }
        }
    }
    false
}

/// 检查 java -version 是否 >= 24 (支持 JEP 450 Compact Object Headers)
fn is_java_24_or_higher<P: AsRef<Path>>(bin: P) -> bool {
    if let Ok(out) = Command::new(bin.as_ref()).arg("-version").output() {
        let s = String::from_utf8_lossy(&out.stderr);
        for line in s.lines() {
            if line.contains("version") {
                if let Some(start) = line.find('"') {
                    let ver_str = &line[start + 1..];
                    if let Some(end) = ver_str.find('"') {
                        let v = &ver_str[..end];
                        let major: u32 = v.split('.').next().unwrap_or("0").parse().unwrap_or(0);
                        return major >= 24;
                    }
                }
            }
        }
    }
    false
}

/// 获取候选资源根目录（用于在开发态与打包态定位 resources/decompiler）
/// 顺序：可执行文件相对/打包路径优先；仅 debug 构建才考虑当前工作目录相对路径
/// （发布包若优先信任 cwd，攻击者在可写目录放同名 jar/JRE 即可导致任意代码执行）。
fn get_candidate_resource_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();

    // 1. 当前运行可执行文件所在目录及其父目录
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            roots.push(parent.join("resources"));
            roots.push(parent.to_path_buf());
            // macOS bundle Contents/Resources (与 Contents/resources)
            if let Some(grand) = parent.parent() {
                roots.push(grand.join("Resources"));
                roots.push(grand.join("resources"));
            }
        }
    }

    // 2. 仅开发构建（debug）允许从源码树相对路径定位资源
    #[cfg(debug_assertions)]
    {
        roots.push(PathBuf::from("src-tauri/resources"));
        roots.push(PathBuf::from("resources"));
    }

    roots
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_daemon_status_and_ping() {
        let mgr = DecompilerManager::new();
        let status = mgr.get_status();
        println!("Decompiler status: {:?}", status);

        // 如果环境中有 Java，则测试真实反编译
        if status.jre_found && status.worker_jar_found && status.vineflower_jar_found {
            // 用一个极简的 Hello.class 字节码做冒烟测试
            // 这里用一段简单的 class 字节
            let dummy_class = b"\xca\xfe\xba\xbe\x00\x00\x00\x3d\x00\x05\x07\x00\x03\x07\x00\x04\x01\x00\x05\x48\x65\x6c\x6c\x6f\x01\x00\x10\x6a\x61\x76\x61\x2f\x6c\x61\x6e\x67\x2f\x4f\x62\x6a\x65\x63\x74\x00\x21\x00\x01\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00";
            let res = mgr.decompile_class("Hello", dummy_class);
            println!("Decompile result: {:?}", res);
            assert!(res.is_ok());
            let src = res.unwrap();
            assert!(src.contains("public class Hello"));
            mgr.stop_daemon();
        }
    }
}
