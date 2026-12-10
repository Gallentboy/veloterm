//! 主机快捷运维面板（Server Ops）：复用 SFTP/SSH 旁路 exec 通道，提供
//! 监听端口、Top 进程、Systemd 服务管理与日志、磁盘/inode 与大目录定位。

use std::collections::HashMap;
use serde::Serialize;
use tauri::State;

use crate::sftp::manager::{
    connect_sftp_with_state, get_sftp_ssh_handle, resolve_host_chain, sftp_exec_capture_status,
    sftp_exec_with_stdin,
};
use crate::sftp::types::SftpState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListeningPortInfo {
    pub proto: String,
    pub local_addr: String,
    pub pid: Option<u32>,
    pub process: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub user: String,
    pub cpu: String,
    pub mem: String,
    pub rss_kb: u64,
    pub command: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemdUnitInfo {
    pub unit: String,
    pub load: String,
    pub active: String,
    pub sub: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMountInfo {
    pub filesystem: String,
    pub size: String,
    pub used: String,
    pub avail: String,
    pub use_percent: u8,
    pub inode_percent: Option<u8>,
    pub mounted_on: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirUsageItem {
    pub size: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerDiskOverview {
    pub mounts: Vec<DiskMountInfo>,
    pub top_dirs: Vec<DirUsageItem>,
}

async fn exec_on_host(
    state: &State<'_, SftpState>,
    host_id: i64,
    command: &str,
    timeout_secs: u64,
) -> Result<(String, Option<u32>), String> {
    let sid = host_id.to_string();
    if get_sftp_ssh_handle(state, &sid).await.is_none() {
        let host_usize = usize::try_from(host_id).map_err(|_| "Invalid host_id".to_string())?;
        let chain = resolve_host_chain(host_usize)?;
        connect_sftp_with_state(state, &sid, chain).await?;
    }
    let ssh = get_sftp_ssh_handle(state, &sid)
        .await
        .ok_or_else(|| "SSH session handle unavailable".to_string())?;
    sftp_exec_capture_status(&ssh, command, timeout_secs).await
}

fn validate_unit_name(unit: &str) -> Result<String, String> {
    let trimmed = unit.trim();
    if trimmed.is_empty()
        || !trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '_' | '-'))
    {
        return Err(format!("Invalid systemd unit name: '{unit}'"));
    }
    Ok(trimmed.to_string())
}

fn shell_quote_single(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn parse_ports_output(raw: &str) -> Vec<ListeningPortInfo> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("Netid") || trimmed.starts_with("Proto") || trimmed.starts_with("Active") {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let proto = cols[0].to_string();
        if !(proto.starts_with("tcp") || proto.starts_with("udp")) {
            continue;
        }
        // ss 输出格式：Netid State Recv-Q Send-Q Local_Address:Port Peer_Address:Port [Process]
        let local_addr = cols.get(4).copied().unwrap_or("").to_string();
        let tail = cols.get(6..).map(|s| s.join(" ")).unwrap_or_default();
        let mut pid: Option<u32> = None;
        let mut process = String::new();
        if let Some(pid_idx) = tail.find("pid=") {
            let after = &tail[pid_idx + 4..];
            let num_str: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
            pid = num_str.parse::<u32>().ok();
        }
        if let Some(q1) = tail.find('"')
            && let Some(q2) = tail[q1 + 1..].find('"')
        {
            process = tail[q1 + 1..q1 + 1 + q2].to_string();
        }
        out.push(ListeningPortInfo {
            proto,
            local_addr,
            pid,
            process,
        });
    }
    out
}

fn parse_processes_output(raw: &str) -> Vec<ProcessInfo> {
    let mut out = Vec::new();
    for line in raw.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 6 {
            continue;
        }
        let Ok(pid) = cols[0].parse::<u32>() else {
            continue;
        };
        let user = cols[1].to_string();
        let cpu = cols[2].to_string();
        let mem = cols[3].to_string();
        let rss_kb = cols[4].parse::<u64>().unwrap_or(0);
        let command = cols[5..].join(" ");
        out.push(ProcessInfo {
            pid,
            user,
            cpu,
            mem,
            rss_kb,
            command,
        });
    }
    out
}

fn parse_systemd_output(raw: &str) -> Vec<SystemdUnitInfo> {
    let mut out = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cols: Vec<&str> = trimmed.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        out.push(SystemdUnitInfo {
            unit: cols[0].to_string(),
            load: cols[1].to_string(),
            active: cols[2].to_string(),
            sub: cols[3].to_string(),
            description: cols.get(4..).map(|s| s.join(" ")).unwrap_or_default(),
        });
    }
    out
}

fn parse_df_percent(s: &str) -> u8 {
    s.trim_end_matches('%').parse::<u8>().unwrap_or(0)
}

fn parse_disk_mounts(df_h: &str, df_i: &str) -> Vec<DiskMountInfo> {
    let mut inode_map = std::collections::HashMap::new();
    for line in df_i.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 6 {
            let pct = cols[4].trim_end_matches('%').parse::<u8>().ok();
            let mount = cols[5..].join(" ");
            if let Some(p) = pct {
                inode_map.insert(mount, p);
            }
        }
    }

    let mut out = Vec::new();
    for line in df_h.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 6 {
            continue;
        }
        let mounted_on = cols[5..].join(" ");
        let inode_percent = inode_map.get(&mounted_on).copied();
        out.push(DiskMountInfo {
            filesystem: cols[0].to_string(),
            size: cols[1].to_string(),
            used: cols[2].to_string(),
            avail: cols[3].to_string(),
            use_percent: parse_df_percent(cols[4]),
            inode_percent,
            mounted_on,
        });
    }
    out
}

#[tauri::command]
pub async fn server_ops_ports(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<Vec<ListeningPortInfo>, String> {
    let (out, _) = exec_on_host(
        &state,
        host_id,
        "LC_ALL=C ss -tulnp 2>/dev/null || LC_ALL=C netstat -tulnp 2>/dev/null",
        10,
    )
    .await?;
    Ok(parse_ports_output(&out))
}

#[tauri::command]
pub async fn server_ops_processes(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<Vec<ProcessInfo>, String> {
    let (out, _) = exec_on_host(
        &state,
        host_id,
        "LC_ALL=C ps -eo pid,user,%cpu,%mem,rss,args --sort=-%cpu 2>/dev/null | head -n 51 || LC_ALL=C ps -eo pid,user,%cpu,%mem,rss,comm | head -n 51",
        10,
    )
    .await?;
    Ok(parse_processes_output(&out))
}

#[tauri::command]
pub async fn server_ops_kill_pid(
    host_id: i64,
    pid: u32,
    force: bool,
    state: State<'_, SftpState>,
) -> Result<(), String> {
    if pid <= 1 {
        return Err("Refusing to kill PID <= 1".to_string());
    }
    let sig = if force { "-9" } else { "-15" };
    let cmd = format!("kill {sig} {pid}");
    let (out, code) = exec_on_host(&state, host_id, &cmd, 10).await?;
    if code.unwrap_or(0) != 0 {
        return Err(if out.trim().is_empty() {
            format!("kill failed with exit code {:?}", code)
        } else {
            out.trim().to_string()
        });
    }
    Ok(())
}

#[tauri::command]
pub async fn server_ops_systemd_list(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<Vec<SystemdUnitInfo>, String> {
    let (out, code) = exec_on_host(
        &state,
        host_id,
        "LC_ALL=C systemctl list-units --type=service --all --no-pager --no-legend --plain 2>&1",
        12,
    )
    .await?;
    if code.unwrap_or(0) != 0 && out.contains("not found") {
        return Err("systemctl is not available on this host".to_string());
    }
    Ok(parse_systemd_output(&out))
}

#[tauri::command]
pub async fn server_ops_systemd_action(
    host_id: i64,
    unit: String,
    action: String,
    state: State<'_, SftpState>,
) -> Result<String, String> {
    let safe_unit = validate_unit_name(&unit)?;
    let safe_action = match action.trim() {
        "start" | "stop" | "restart" | "reload" => action.trim(),
        other => return Err(format!("Unsupported systemd action: '{other}'")),
    };
    let cmd = format!("systemctl {safe_action} {safe_unit} 2>&1");
    let (out, code) = exec_on_host(&state, host_id, &cmd, 20).await?;
    if code.unwrap_or(0) != 0 {
        return Err(if out.trim().is_empty() {
            format!("systemctl {safe_action} failed")
        } else {
            out.trim().to_string()
        });
    }
    Ok(out)
}

#[tauri::command]
pub async fn server_ops_journal_tail(
    host_id: i64,
    unit: String,
    lines: Option<u32>,
    state: State<'_, SftpState>,
) -> Result<String, String> {
    let safe_unit = validate_unit_name(&unit)?;
    let n = lines.unwrap_or(150).min(1000);
    let cmd = format!("journalctl -u {safe_unit} -n {n} --no-pager 2>&1");
    let (out, _) = exec_on_host(&state, host_id, &cmd, 15).await?;
    Ok(out)
}

#[tauri::command]
pub async fn server_ops_disk_overview(
    host_id: i64,
    scan_path: Option<String>,
    state: State<'_, SftpState>,
) -> Result<ServerDiskOverview, String> {
    let (df_h, _) = exec_on_host(&state, host_id, "LC_ALL=C df -hP 2>/dev/null", 10).await?;
    let (df_i, _) = exec_on_host(&state, host_id, "LC_ALL=C df -iP 2>/dev/null", 10).await?;
    let mounts = parse_disk_mounts(&df_h, &df_i);

    let mut top_dirs = Vec::new();
    if let Some(p) = scan_path.filter(|s| !s.trim().is_empty()) {
        let quoted = shell_quote_single(p.trim());
        let cmd = format!(
            "LC_ALL=C du -sh -- {quoted}/* 2>/dev/null | sort -hr | head -n 30"
        );
        let (du_out, _) = exec_on_host(&state, host_id, &cmd, 25).await?;
        for line in du_out.lines() {
            if let Some((sz, path)) = line.split_once('\t') {
                top_dirs.push(DirUsageItem {
                    size: sz.trim().to_string(),
                    path: path.trim().to_string(),
                });
            }
        }
    }

    Ok(ServerDiskOverview { mounts, top_dirs })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DockerContainerInfo {
    pub runtime: String,
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub ports: String,
    pub cpu_percent: String,
    pub mem_usage: String,
    pub mem_percent: String,
}

fn validate_container_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("Invalid container ID".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        return Err(format!("Unsafe container ID: '{trimmed}'"));
    }
    Ok(trimmed.to_string())
}

fn validate_runtime(runtime: &str) -> Result<&'static str, String> {
    match runtime.trim() {
        "docker" => Ok("docker"),
        "podman" => Ok("podman"),
        other => Err(format!("Unsupported container runtime: '{other}'")),
    }
}

fn parse_docker_ps_output(runtime: &str, raw: &str) -> Vec<DockerContainerInfo> {
    let mut items = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("__RT__:") || trimmed == "__NO_RUNTIME__" {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 5 {
            continue;
        }
        let full_id = cols[0].trim();
        let short_id = if full_id.len() > 12 {
            &full_id[..12]
        } else {
            full_id
        };
        items.push(DockerContainerInfo {
            runtime: runtime.to_string(),
            id: short_id.to_string(),
            name: cols[1].trim().trim_start_matches('/').to_string(),
            image: cols[2].trim().to_string(),
            state: cols[3].trim().to_lowercase(),
            status: cols[4].trim().to_string(),
            ports: cols.get(5).map(|s| s.trim().to_string()).unwrap_or_default(),
            cpu_percent: "-".to_string(),
            mem_usage: "-".to_string(),
            mem_percent: "-".to_string(),
        });
    }
    items
}

fn parse_docker_stats_output(raw: &str) -> HashMap<String, (String, String, String)> {
    let mut map = HashMap::new();
    for line in raw.lines() {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 5 {
            continue;
        }
        let id = cols[0].trim();
        let short_id = if id.len() > 12 { &id[..12] } else { id };
        let name = cols[1].trim().trim_start_matches('/');
        let tuple = (
            cols[2].trim().to_string(),
            cols[3].trim().to_string(),
            cols[4].trim().to_string(),
        );
        if !short_id.is_empty() {
            map.insert(short_id.to_string(), tuple.clone());
        }
        if !name.is_empty() {
            map.insert(name.to_string(), tuple);
        }
    }
    map
}

#[tauri::command]
pub async fn server_ops_docker_list(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<Vec<DockerContainerInfo>, String> {
    let ps_cmd = "LC_ALL=C sh -c 'if command -v docker >/dev/null 2>&1; then echo __RT__:docker; docker ps -a --no-trunc --format \"{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}\\t{{.Ports}}\" 2>&1; elif command -v podman >/dev/null 2>&1; then echo __RT__:podman; podman ps -a --no-trunc --format \"{{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.State}}\\t{{.Status}}\\t{{.Ports}}\" 2>&1; else echo __NO_RUNTIME__; fi'";
    let (out, code) = exec_on_host(&state, host_id, ps_cmd, 12).await?;
    if out.contains("__NO_RUNTIME__") {
        return Err("Neither docker nor podman is available on this host".to_string());
    }
    let runtime = if out.contains("__RT__:podman") {
        "podman"
    } else {
        "docker"
    };
    let mut containers = parse_docker_ps_output(runtime, &out);
    if containers.is_empty() && code.unwrap_or(0) != 0 {
        let err_msg = out
            .lines()
            .filter(|l| !l.trim().starts_with("__RT__:"))
            .collect::<Vec<_>>()
            .join("\n");
        if !err_msg.trim().is_empty() {
            return Err(err_msg.trim().to_string());
        }
    }

    if containers.iter().any(|c| c.state == "running") {
        let stats_cmd = format!(
            "LC_ALL=C {runtime} stats --no-stream --format '{{{{.ID}}}}\\t{{{{.Name}}}}\\t{{{{.CPUPerc}}}}\\t{{{{.MemUsage}}}}\\t{{{{.MemPerc}}}}' 2>/dev/null"
        );
        if let Ok((stats_out, _)) = exec_on_host(&state, host_id, &stats_cmd, 12).await {
            let stats_map = parse_docker_stats_output(&stats_out);
            for item in &mut containers {
                if let Some((cpu, mem_usage, mem_pct)) =
                    stats_map.get(&item.id).or_else(|| stats_map.get(&item.name))
                {
                    item.cpu_percent = cpu.clone();
                    item.mem_usage = mem_usage.clone();
                    item.mem_percent = mem_pct.clone();
                }
            }
        }
    }

    Ok(containers)
}

#[tauri::command]
pub async fn server_ops_docker_action(
    host_id: i64,
    runtime: String,
    container_id: String,
    action: String,
    state: State<'_, SftpState>,
) -> Result<String, String> {
    let rt = validate_runtime(&runtime)?;
    let cid = validate_container_id(&container_id)?;
    let safe_action = match action.trim() {
        "start" | "stop" | "restart" => action.trim(),
        other => return Err(format!("Unsupported container action: '{other}'")),
    };
    let cmd = format!("{rt} {safe_action} {cid} 2>&1");
    let (out, code) = exec_on_host(&state, host_id, &cmd, 25).await?;
    if code.unwrap_or(0) != 0 {
        return Err(if out.trim().is_empty() {
            format!("{rt} {safe_action} failed")
        } else {
            out.trim().to_string()
        });
    }
    Ok(out)
}

#[tauri::command]
pub async fn server_ops_docker_logs(
    host_id: i64,
    runtime: String,
    container_id: String,
    lines: Option<u32>,
    state: State<'_, SftpState>,
) -> Result<String, String> {
    let rt = validate_runtime(&runtime)?;
    let cid = validate_container_id(&container_id)?;
    let n = lines.unwrap_or(200).min(2000);
    let cmd = format!("{rt} logs --tail {n} --timestamps {cid} 2>&1");
    let (out, _) = exec_on_host(&state, host_id, &cmd, 15).await?;
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NginxLocationInfo {
    pub path: String,
    pub proxy_pass: Option<String>,
    pub root: Option<String>,
    pub alias: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NginxServerBlock {
    pub server_names: Vec<String>,
    pub listens: Vec<String>,
    pub ssl: bool,
    pub ssl_cert: Option<String>,
    pub source_file: String,
    pub locations: Vec<NginxLocationInfo>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NginxUpstreamServer {
    pub addr: String,
    pub params: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NginxUpstreamBlock {
    pub name: String,
    pub servers: Vec<NginxUpstreamServer>,
    pub source_file: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NginxOverview {
    pub version: String,
    pub config_test_ok: bool,
    pub config_test_output: String,
    pub servers: Vec<NginxServerBlock>,
    pub upstreams: Vec<NginxUpstreamBlock>,
    pub config_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NginxActionResult {
    pub ok: bool,
    pub output: String,
}

const NGINX_PATH_PREFIX: &str =
    "PATH=\"$PATH:/usr/sbin:/sbin:/usr/local/sbin:/usr/local/nginx/sbin\"";

fn strip_nginx_comment(line: &str) -> &str {
    let mut in_single = false;
    let mut in_double = false;
    let bytes = line.as_bytes();
    for i in 0..bytes.len() {
        match bytes[i] {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b'#' if !in_single && !in_double => return &line[..i],
            _ => {}
        }
    }
    line
}

fn parse_nginx_dump(
    raw_dump: &str,
) -> (Vec<NginxServerBlock>, Vec<NginxUpstreamBlock>, Vec<String>) {
    let mut servers = Vec::new();
    let mut upstreams = Vec::new();
    let mut config_files = Vec::new();

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum BlockKind {
        Other,
        Server,
        Location,
        Upstream,
    }

    let mut current_file = String::from("/etc/nginx/nginx.conf");
    let mut stack: Vec<BlockKind> = Vec::new();
    let mut cur_server: Option<NginxServerBlock> = None;
    let mut cur_location: Option<NginxLocationInfo> = None;
    let mut cur_upstream: Option<NginxUpstreamBlock> = None;
    let mut stmt = String::new();

    for raw_line in raw_dump.lines() {
        let trimmed_raw = raw_line.trim();
        if let Some(rest) = trimmed_raw.strip_prefix("# configuration file ") {
            if let Some(path) = rest.strip_suffix(':') {
                let path_str = path.trim().to_string();
                if !path_str.is_empty() {
                    if !config_files.contains(&path_str) {
                        config_files.push(path_str.clone());
                    }
                    current_file = path_str;
                }
            }
            continue;
        }

        let code = strip_nginx_comment(raw_line).trim();
        if code.is_empty() {
            continue;
        }

        for ch in code.chars() {
            match ch {
                '{' => {
                    let header = stmt.trim().to_string();
                    stmt.clear();
                    let parts: Vec<&str> = header.split_whitespace().collect();
                    let kind = match parts.first().copied() {
                        Some("server") if parts.len() == 1 => {
                            cur_server = Some(NginxServerBlock {
                                server_names: Vec::new(),
                                listens: Vec::new(),
                                ssl: false,
                                ssl_cert: None,
                                source_file: current_file.clone(),
                                locations: Vec::new(),
                            });
                            BlockKind::Server
                        }
                        Some("location") if cur_server.is_some() => {
                            let loc_path = if parts.len() >= 2 {
                                parts[1..].join(" ")
                            } else {
                                "/".to_string()
                            };
                            cur_location = Some(NginxLocationInfo {
                                path: loc_path,
                                proxy_pass: None,
                                root: None,
                                alias: None,
                            });
                            BlockKind::Location
                        }
                        Some("upstream") if parts.len() >= 2 => {
                            cur_upstream = Some(NginxUpstreamBlock {
                                name: parts[1].to_string(),
                                servers: Vec::new(),
                                source_file: current_file.clone(),
                            });
                            BlockKind::Upstream
                        }
                        _ => BlockKind::Other,
                    };
                    stack.push(kind);
                }
                '}' => {
                    stmt.clear();
                    if let Some(kind) = stack.pop() {
                        match kind {
                            BlockKind::Location => {
                                if let (Some(srv), Some(loc)) =
                                    (cur_server.as_mut(), cur_location.take())
                                {
                                    srv.locations.push(loc);
                                }
                            }
                            BlockKind::Server => {
                                if let Some(srv) = cur_server.take() {
                                    servers.push(srv);
                                }
                            }
                            BlockKind::Upstream => {
                                if let Some(up) = cur_upstream.take() {
                                    upstreams.push(up);
                                }
                            }
                            BlockKind::Other => {}
                        }
                    }
                }
                ';' => {
                    let line_stmt = stmt.trim().to_string();
                    stmt.clear();
                    let parts: Vec<&str> = line_stmt.split_whitespace().collect();
                    if parts.is_empty() {
                        continue;
                    }
                    let directive = parts[0];
                    let args = &parts[1..];
                    match stack.last().copied() {
                        Some(BlockKind::Server) => {
                            if let Some(srv) = cur_server.as_mut() {
                                match directive {
                                    "listen" if !args.is_empty() => {
                                        let joined = args.join(" ");
                                        if args.iter().any(|a| *a == "ssl") {
                                            srv.ssl = true;
                                        }
                                        srv.listens.push(joined);
                                    }
                                    "server_name" => {
                                        for name in args {
                                            srv.server_names.push((*name).to_string());
                                        }
                                    }
                                    "ssl_certificate" if !args.is_empty() => {
                                        srv.ssl = true;
                                        srv.ssl_cert = Some(args[0].to_string());
                                    }
                                    _ => {}
                                }
                            }
                        }
                        Some(BlockKind::Location) => {
                            if let Some(loc) = cur_location.as_mut() {
                                match directive {
                                    "proxy_pass" if !args.is_empty() => {
                                        loc.proxy_pass = Some(args[0].to_string());
                                    }
                                    "root" if !args.is_empty() => {
                                        loc.root = Some(args[0].to_string());
                                    }
                                    "alias" if !args.is_empty() => {
                                        loc.alias = Some(args[0].to_string());
                                    }
                                    _ => {}
                                }
                            }
                        }
                        Some(BlockKind::Upstream) => {
                            if let Some(up) = cur_upstream.as_mut()
                                && directive == "server"
                                && !args.is_empty()
                            {
                                up.servers.push(NginxUpstreamServer {
                                    addr: args[0].to_string(),
                                    params: args[1..].join(" "),
                                });
                            }
                        }
                        _ => {}
                    }
                }
                _ => stmt.push(ch),
            }
            if ch == '\n' {
                stmt.push(' ');
            }
        }
        stmt.push(' ');
    }

    (servers, upstreams, config_files)
}

fn validate_nginx_file_path(path: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || !trimmed.starts_with('/') {
        return Err("Nginx config path must be an absolute path".to_string());
    }
    if trimmed.contains('\0') || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err("Invalid characters in Nginx config path".to_string());
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub async fn server_ops_nginx_overview(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<NginxOverview, String> {
    let cmd = format!(
        "LC_ALL=C sh -c '{NGINX_PATH_PREFIX}; if ! command -v nginx >/dev/null 2>&1; then echo __NO_NGINX__; exit 0; fi; echo __VER__; nginx -v 2>&1; echo __TEST__; nginx -t 2>&1; echo __TEST_RC__:$?; echo __DUMP__; nginx -T 2>/dev/null'"
    );
    let (out, _) = exec_on_host(&state, host_id, &cmd, 15).await?;
    if out.contains("__NO_NGINX__") {
        return Err("nginx is not installed on this host".to_string());
    }

    let mut version = String::new();
    let mut test_lines = Vec::new();
    let mut dump_lines = Vec::new();
    let mut test_ok = false;

    #[derive(Clone, Copy)]
    enum Section {
        None,
        Ver,
        Test,
        Dump,
    }
    let mut sec = Section::None;

    for line in out.lines() {
        let t = line.trim();
        if t == "__VER__" {
            sec = Section::Ver;
            continue;
        }
        if t == "__TEST__" {
            sec = Section::Test;
            continue;
        }
        if let Some(rc_str) = t.strip_prefix("__TEST_RC__:") {
            test_ok = rc_str.trim() == "0";
            continue;
        }
        if t == "__DUMP__" {
            sec = Section::Dump;
            continue;
        }
        match sec {
            Section::Ver if version.is_empty() && !t.is_empty() => {
                version = t.to_string();
            }
            Section::Test => test_lines.push(line),
            Section::Dump => dump_lines.push(line),
            _ => {}
        }
    }

    let dump_str = dump_lines.join("\n");
    let (servers, upstreams, config_files) = parse_nginx_dump(&dump_str);

    Ok(NginxOverview {
        version,
        config_test_ok: test_ok,
        config_test_output: test_lines.join("\n").trim().to_string(),
        servers,
        upstreams,
        config_files,
    })
}

#[tauri::command]
pub async fn server_ops_nginx_test(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<NginxActionResult, String> {
    let cmd = format!("LC_ALL=C sh -c '{NGINX_PATH_PREFIX}; nginx -t 2>&1'");
    let (out, code) = exec_on_host(&state, host_id, &cmd, 12).await?;
    Ok(NginxActionResult {
        ok: code.unwrap_or(1) == 0,
        output: out.trim().to_string(),
    })
}

#[tauri::command]
pub async fn server_ops_nginx_reload(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<NginxActionResult, String> {
    let cmd = format!("LC_ALL=C sh -c '{NGINX_PATH_PREFIX}; nginx -t 2>&1 && nginx -s reload 2>&1'");
    let (out, code) = exec_on_host(&state, host_id, &cmd, 15).await?;
    Ok(NginxActionResult {
        ok: code.unwrap_or(1) == 0,
        output: out.trim().to_string(),
    })
}

#[tauri::command]
pub async fn server_ops_nginx_read_file(
    host_id: i64,
    path: String,
    state: State<'_, SftpState>,
) -> Result<String, String> {
    let safe_path = validate_nginx_file_path(&path)?;
    let quoted = shell_quote_single(&safe_path);
    let cmd = format!("cat {quoted} 2>&1");
    let (out, code) = exec_on_host(&state, host_id, &cmd, 10).await?;
    if code.unwrap_or(0) != 0 {
        return Err(out.trim().to_string());
    }
    Ok(out)
}

#[tauri::command]
pub async fn server_ops_nginx_save_file(
    host_id: i64,
    path: String,
    content: String,
    state: State<'_, SftpState>,
) -> Result<NginxActionResult, String> {
    let safe_path = validate_nginx_file_path(&path)?;
    let hid = usize::try_from(host_id).map_err(|_| format!("Invalid host_id: {host_id}"))?;
    let session_id = hid.to_string();
    let ssh = match get_sftp_ssh_handle(&state, &session_id).await {
        Some(h) => h,
        None => {
            let chain = resolve_host_chain(hid)?;
            connect_sftp_with_state(&state, &session_id, chain).await?;
            get_sftp_ssh_handle(&state, &session_id)
                .await
                .ok_or_else(|| "SSH connection unavailable".to_string())?
        }
    };

    let quoted = shell_quote_single(&safe_path);
    let write_cmd = format!("cat > {quoted}");
    let (write_out, write_code) =
        sftp_exec_with_stdin(&ssh, &write_cmd, content.as_bytes(), 15).await?;
    if write_code.unwrap_or(0) != 0 {
        return Err(if write_out.trim().is_empty() {
            "Failed to write Nginx config file".to_string()
        } else {
            write_out.trim().to_string()
        });
    }

    let test_cmd = format!("LC_ALL=C sh -c '{NGINX_PATH_PREFIX}; nginx -t 2>&1'");
    let (test_out, test_code) = exec_on_host(&state, host_id, &test_cmd, 12).await?;
    Ok(NginxActionResult {
        ok: test_code.unwrap_or(1) == 0,
        output: test_out.trim().to_string(),
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JvmProcessInfo {
    pub pid: u32,
    pub main_class: String,
    pub args: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JvmGcStats {
    pub s0: String,
    pub s1: String,
    pub eden: String,
    pub old: String,
    pub metaspace: String,
    pub ccs: String,
    pub ygc: String,
    pub ygct: String,
    pub fgc: String,
    pub fgct: String,
    pub gct: String,
    pub raw: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JvmHotThread {
    pub tid: u32,
    pub nid_hex: String,
    pub cpu_percent: String,
    pub state: String,
    pub thread_name: String,
    pub stack_preview: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JvmDiagnosisReport {
    pub pid: u32,
    pub gc: Option<JvmGcStats>,
    pub hot_threads: Vec<JvmHotThread>,
    pub deadlock_detected: bool,
    pub jstack_full: String,
    pub jmap_histo_top: String,
}

const JDK_PATH_SNIPPET: &str = r#"if [ -n "$JAVA_HOME" ] && [ -d "$JAVA_HOME/bin" ]; then PATH="$JAVA_HOME/bin:$PATH"; fi; if ! command -v jps >/dev/null 2>&1 && command -v java >/dev/null 2>&1; then _jbin=$(dirname "$(readlink -f "$(command -v java)" 2>/dev/null || command -v java)"); PATH="$_jbin:$PATH"; fi"#;

fn parse_jps_output(raw: &str) -> Vec<JvmProcessInfo> {
    let mut items = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(2, char::is_whitespace);
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        let rest = parts.next().unwrap_or("").trim();
        if rest.is_empty() || rest.starts_with("sun.tools.jps.") || rest.starts_with("jdk.jcmd.") {
            continue;
        }
        let mut rest_parts = rest.splitn(2, char::is_whitespace);
        let main_class = rest_parts.next().unwrap_or("").trim().to_string();
        if main_class == "Jps" || main_class.ends_with(".Jps") {
            continue;
        }
        let args = rest_parts.next().unwrap_or("").trim().to_string();
        items.push(JvmProcessInfo {
            pid,
            main_class,
            args,
        });
    }
    items
}

fn parse_jstat_gcutil(raw: &str) -> Option<JvmGcStats> {
    let mut lines = raw.lines().map(str::trim).filter(|l| !l.is_empty());
    let header_line = lines.next()?;
    let value_line = lines.next()?;
    let headers: Vec<&str> = header_line.split_whitespace().collect();
    let values: Vec<&str> = value_line.split_whitespace().collect();
    if headers.len() < 8 || values.len() < headers.len() {
        return None;
    }
    let find_col = |name: &str| -> String {
        headers
            .iter()
            .position(|&h| h.eq_ignore_ascii_case(name))
            .and_then(|idx| values.get(idx))
            .map(|v| (*v).to_string())
            .unwrap_or_else(|| "-".to_string())
    };
    Some(JvmGcStats {
        s0: find_col("S0"),
        s1: find_col("S1"),
        eden: find_col("E"),
        old: find_col("O"),
        metaspace: find_col("M"),
        ccs: find_col("CCS"),
        ygc: find_col("YGC"),
        ygct: find_col("YGCT"),
        fgc: find_col("FGC"),
        fgct: find_col("FGCT"),
        gct: find_col("GCT"),
        raw: raw.trim().to_string(),
    })
}

fn parse_jstack_hot_threads(top_threads_raw: &str, jstack_raw: &str) -> Vec<JvmHotThread> {
    let mut tid_cpus: Vec<(u32, String)> = Vec::new();
    for line in top_threads_raw.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() >= 2
            && let Ok(tid) = cols[0].parse::<u32>()
        {
            tid_cpus.push((tid, cols[1].to_string()));
        }
    }

    // 把 jstack 输出拆成按 `"..." ... nid=0x...` 开头的线程块
    let mut blocks: Vec<(String, String, String, String)> = Vec::new();
    let mut cur_nid = String::new();
    let mut cur_name = String::new();
    let mut cur_state = String::new();
    let mut cur_lines: Vec<String> = Vec::new();

    for line in jstack_raw.lines() {
        if line.starts_with('"') && line.contains("nid=") {
            if !cur_nid.is_empty() {
                blocks.push((
                    cur_nid.clone(),
                    cur_name.clone(),
                    cur_state.clone(),
                    cur_lines.join("\n"),
                ));
            }
            cur_lines.clear();
            cur_name = line
                .split('"')
                .nth(1)
                .unwrap_or("thread")
                .to_string();
            cur_nid = line
                .split("nid=")
                .nth(1)
                .and_then(|s| s.split_whitespace().next())
                .unwrap_or("")
                .to_lowercase();
            cur_state = String::new();
            cur_lines.push(line.to_string());
        } else if !cur_nid.is_empty() {
            let trimmed = line.trim();
            if cur_state.is_empty() && trimmed.starts_with("java.lang.Thread.State:") {
                cur_state = trimmed
                    .trim_start_matches("java.lang.Thread.State:")
                    .trim()
                    .to_string();
            }
            if !trimmed.is_empty() && cur_lines.len() < 18 {
                cur_lines.push(line.to_string());
            } else if trimmed.is_empty() && !cur_lines.is_empty() {
                blocks.push((
                    cur_nid.clone(),
                    cur_name.clone(),
                    cur_state.clone(),
                    cur_lines.join("\n"),
                ));
                cur_nid.clear();
            }
        }
    }
    if !cur_nid.is_empty() {
        blocks.push((cur_nid, cur_name, cur_state, cur_lines.join("\n")));
    }

    let mut result = Vec::new();
    for (tid, cpu) in tid_cpus {
        let nid_hex = format!("0x{:x}", tid);
        if let Some((_, name, state, preview)) = blocks.iter().find(|(nid, _, _, _)| *nid == nid_hex)
        {
            result.push(JvmHotThread {
                tid,
                nid_hex,
                cpu_percent: cpu,
                state: if state.is_empty() {
                    "RUNNABLE".to_string()
                } else {
                    state.clone()
                },
                thread_name: name.clone(),
                stack_preview: preview.clone(),
            });
        }
    }
    result
}

#[tauri::command]
pub async fn server_ops_jvm_list(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<Vec<JvmProcessInfo>, String> {
    let cmd = format!(
        "LC_ALL=C sh -c '{JDK_PATH_SNIPPET}; if ! command -v jps >/dev/null 2>&1; then echo __NO_JPS__; exit 0; fi; jps -lv 2>&1'"
    );
    let (out, code) = exec_on_host(&state, host_id, &cmd, 12).await?;
    if out.contains("__NO_JPS__") {
        return Err("JDK tools (jps) not found on this host".to_string());
    }
    let items = parse_jps_output(&out);
    if items.is_empty() && code.unwrap_or(0) != 0 && !out.trim().is_empty() {
        return Err(out.trim().to_string());
    }
    Ok(items)
}

#[tauri::command]
pub async fn server_ops_jvm_diagnose(
    host_id: i64,
    pid: u32,
    include_histo: Option<bool>,
    state: State<'_, SftpState>,
) -> Result<JvmDiagnosisReport, String> {
    let histo_cmd = if include_histo.unwrap_or(false) {
        format!("echo __HISTO__; jmap -histo:live {pid} 2>&1 | head -n 45")
    } else {
        "echo __HISTO__".to_string()
    };
    let cmd = format!(
        "LC_ALL=C sh -c '{JDK_PATH_SNIPPET}; echo __GC__; jstat -gcutil {pid} 2>&1; echo __TOP__; ps -L -p {pid} -o tid=,pcpu= --sort=-pcpu 2>/dev/null | head -n 15; echo __JSTACK__; jstack -l {pid} 2>&1; {histo_cmd}'"
    );
    let (out, _) = exec_on_host(&state, host_id, &cmd, 25).await?;

    let mut gc_lines = Vec::new();
    let mut top_lines = Vec::new();
    let mut jstack_lines = Vec::new();
    let mut histo_lines = Vec::new();

    #[derive(Clone, Copy)]
    enum Sec {
        None,
        Gc,
        Top,
        Jstack,
        Histo,
    }
    let mut sec = Sec::None;
    for line in out.lines() {
        match line.trim() {
            "__GC__" => {
                sec = Sec::Gc;
                continue;
            }
            "__TOP__" => {
                sec = Sec::Top;
                continue;
            }
            "__JSTACK__" => {
                sec = Sec::Jstack;
                continue;
            }
            "__HISTO__" => {
                sec = Sec::Histo;
                continue;
            }
            _ => {}
        }
        match sec {
            Sec::Gc => gc_lines.push(line),
            Sec::Top => top_lines.push(line),
            Sec::Jstack => jstack_lines.push(line),
            Sec::Histo => histo_lines.push(line),
            Sec::None => {}
        }
    }

    let gc_raw = gc_lines.join("\n");
    let top_raw = top_lines.join("\n");
    let jstack_full = jstack_lines.join("\n").trim().to_string();
    let jmap_histo_top = histo_lines.join("\n").trim().to_string();

    let gc = parse_jstat_gcutil(&gc_raw);
    let hot_threads = parse_jstack_hot_threads(&top_raw, &jstack_full);
    let deadlock_detected =
        jstack_full.contains("Found one Java-level deadlock") || jstack_full.contains("deadlock:");

    Ok(JvmDiagnosisReport {
        pid,
        gc,
        hot_threads,
        deadlock_detected,
        jstack_full,
        jmap_histo_top,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrontabEntry {
    pub id: String,
    pub source: String,
    pub line_index: usize,
    pub raw_line: String,
    pub enabled: bool,
    pub schedule: String,
    pub command: String,
    pub user: Option<String>,
    pub description: String,
    pub next_runs_ms: Vec<i64>,
    pub editable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrontabOverview {
    pub entries: Vec<CrontabEntry>,
    pub raw_user_crontab: String,
}

fn expand_cron_macro(schedule: &str) -> Option<&'static str> {
    match schedule.trim() {
        "@yearly" | "@annually" => Some("0 0 1 1 *"),
        "@monthly" => Some("0 0 1 * *"),
        "@weekly" => Some("0 0 * * 0"),
        "@daily" | "@midnight" => Some("0 0 * * *"),
        "@hourly" => Some("0 * * * *"),
        _ => None,
    }
}

fn compute_cron_next_5(schedule: &str) -> Result<Vec<i64>, String> {
    let trimmed = schedule.trim();
    if trimmed == "@reboot" {
        return Ok(Vec::new());
    }
    let normalized = expand_cron_macro(trimmed).unwrap_or(trimmed);
    let cron = croner::parser::CronParser::builder()
        .seconds(croner::parser::Seconds::Disallowed)
        .dom_and_dow(true)
        .build()
        .parse(normalized)
        .map_err(|e| format!("Invalid cron expression '{trimmed}': {e}"))?;
    let now = chrono::Local::now();
    let runs = cron
        .iter_from(now, croner::Direction::Forward)
        .take(5)
        .map(|dt| dt.timestamp_millis())
        .collect();
    Ok(runs)
}

fn describe_cron_schedule(schedule: &str) -> String {
    let s = schedule.trim();
    match s {
        "@reboot" => return "At system reboot".to_string(),
        "@hourly" => return "Every hour (at :00)".to_string(),
        "@daily" | "@midnight" => return "Daily at 00:00".to_string(),
        "@weekly" => return "Weekly (Sunday 00:00)".to_string(),
        "@monthly" => return "Monthly (1st 00:00)".to_string(),
        "@yearly" | "@annually" => return "Yearly (Jan 1st 00:00)".to_string(),
        _ => {}
    }
    let fields: Vec<&str> = s.split_whitespace().collect();
    if fields.len() != 5 {
        return s.to_string();
    }
    let (m, h, dom, mon, dow) = (fields[0], fields[1], fields[2], fields[3], fields[4]);
    if m == "*" && h == "*" && dom == "*" && mon == "*" && dow == "*" {
        return "Every minute".to_string();
    }
    if let Some(step) = m.strip_prefix("*/")
        && h == "*"
        && dom == "*"
        && mon == "*"
        && dow == "*"
    {
        return format!("Every {step} min");
    }
    if m.chars().all(|c| c.is_ascii_digit())
        && h == "*"
        && dom == "*"
        && mon == "*"
        && dow == "*"
    {
        return format!("Hourly at :{m:0>2}");
    }
    if m.chars().all(|c| c.is_ascii_digit())
        && h.chars().all(|c| c.is_ascii_digit())
        && dom == "*"
        && mon == "*"
    {
        if dow == "*" {
            return format!("Daily at {h:0>2}:{m:0>2}");
        }
        if dow == "1-5" {
            return format!("Weekdays at {h:0>2}:{m:0>2}");
        }
    }
    s.to_string()
}

fn parse_crontab_line(
    source: &str,
    line_index: usize,
    raw_line: &str,
    has_user_col: bool,
) -> Option<CrontabEntry> {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let (enabled, body) = if let Some(after_hash) = trimmed.strip_prefix('#') {
        (false, after_hash.trim())
    } else {
        (true, trimmed)
    };
    if body.is_empty() {
        return None;
    }
    // 跳过环境变量设置如 SHELL=/bin/bash、PATH=...
    if let Some(eq_pos) = body.find('=') {
        let before_eq = &body[..eq_pos];
        if !before_eq.contains(char::is_whitespace) && before_eq.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return None;
        }
    }

    let tokens: Vec<&str> = body.split_whitespace().collect();
    let (schedule, rest_idx) = if tokens.first().is_some_and(|t| t.starts_with('@')) {
        let macro_tok = tokens[0];
        if macro_tok != "@reboot" && expand_cron_macro(macro_tok).is_none() {
            return None;
        }
        (macro_tok.to_string(), 1usize)
    } else if tokens.len() >= 6 {
        let expr = tokens[..5].join(" ");
        if compute_cron_next_5(&expr).is_err() {
            return None;
        }
        (expr, 5usize)
    } else {
        return None;
    };

    let (user, command) = if has_user_col {
        if tokens.len() <= rest_idx + 1 {
            return None;
        }
        (
            Some(tokens[rest_idx].to_string()),
            tokens[rest_idx + 1..].join(" "),
        )
    } else {
        if tokens.len() <= rest_idx {
            return None;
        }
        (None, tokens[rest_idx..].join(" "))
    };

    let next_runs_ms = compute_cron_next_5(&schedule).unwrap_or_default();
    let description = describe_cron_schedule(&schedule);

    Some(CrontabEntry {
        id: format!("{source}:{line_index}"),
        source: source.to_string(),
        line_index,
        raw_line: raw_line.to_string(),
        enabled,
        schedule,
        command,
        user,
        description,
        next_runs_ms,
        editable: source == "user",
    })
}

fn parse_crontab_entries(source: &str, raw: &str, has_user_col: bool) -> Vec<CrontabEntry> {
    raw.lines()
        .enumerate()
        .filter_map(|(idx, line)| parse_crontab_line(source, idx, line, has_user_col))
        .collect()
}

#[tauri::command]
pub async fn server_ops_crontab_list(
    host_id: i64,
    state: State<'_, SftpState>,
) -> Result<CrontabOverview, String> {
    let cmd = "LC_ALL=C sh -c 'echo __USER_CRON__; crontab -l 2>/dev/null || true; for f in /etc/cron.d/*; do [ -f \"$f\" ] && echo \"__CROND__:$f\" && cat \"$f\" 2>/dev/null; done'";
    let (out, _) = exec_on_host(&state, host_id, cmd, 12).await?;

    let mut user_lines: Vec<&str> = Vec::new();
    let mut crond_files: Vec<(String, Vec<&str>)> = Vec::new();
    let mut in_user = false;

    for line in out.lines() {
        let trimmed = line.trim();
        if trimmed == "__USER_CRON__" {
            in_user = true;
            continue;
        }
        if let Some(path) = trimmed.strip_prefix("__CROND__:") {
            in_user = false;
            crond_files.push((path.trim().to_string(), Vec::new()));
            continue;
        }
        if in_user {
            user_lines.push(line);
        } else if let Some((_, lines)) = crond_files.last_mut() {
            lines.push(line);
        }
    }

    let raw_user_crontab = user_lines.join("\n");
    let mut entries = parse_crontab_entries("user", &raw_user_crontab, false);
    for (path, lines) in crond_files {
        let content = lines.join("\n");
        entries.extend(parse_crontab_entries(&path, &content, true));
    }

    Ok(CrontabOverview {
        entries,
        raw_user_crontab,
    })
}

#[tauri::command]
pub async fn server_ops_crontab_save_user(
    host_id: i64,
    raw_crontab: String,
    state: State<'_, SftpState>,
) -> Result<(), String> {
    let hid = usize::try_from(host_id).map_err(|_| format!("Invalid host_id: {host_id}"))?;
    let session_id = hid.to_string();
    let ssh = match get_sftp_ssh_handle(&state, &session_id).await {
        Some(h) => h,
        None => {
            let chain = resolve_host_chain(hid)?;
            connect_sftp_with_state(&state, &session_id, chain).await?;
            get_sftp_ssh_handle(&state, &session_id)
                .await
                .ok_or_else(|| "SSH connection unavailable".to_string())?
        }
    };

    if raw_crontab.trim().is_empty() {
        let _ = exec_on_host(&state, host_id, "crontab -r 2>/dev/null || true", 10).await?;
        return Ok(());
    }

    let mut payload = raw_crontab.replace("\r\n", "\n");
    if !payload.ends_with('\n') {
        payload.push('\n');
    }
    let (out, code) = sftp_exec_with_stdin(&ssh, "crontab - 2>&1", payload.as_bytes(), 12).await?;
    if code.unwrap_or(0) != 0 {
        return Err(if out.trim().is_empty() {
            "crontab update failed".to_string()
        } else {
            out.trim().to_string()
        });
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrontabPreviewResult {
    pub description: String,
    pub next_runs_ms: Vec<i64>,
}

#[tauri::command]
pub fn server_ops_crontab_preview(schedule: String) -> Result<CrontabPreviewResult, String> {
    let next_runs_ms = compute_cron_next_5(&schedule)?;
    let description = describe_cron_schedule(&schedule);
    Ok(CrontabPreviewResult {
        description,
        next_runs_ms,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ss_listening_ports() {
        let raw = "Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n\
tcp LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:((\"sshd\",pid=1024,fd=3))\n\
tcp LISTEN 0 511 127.0.0.1:8080 0.0.0.0:* users:((\"java\",pid=2233,fd=12))\n";
        let ports = parse_ports_output(raw);
        assert_eq!(ports.len(), 2);
        assert_eq!(ports[0].local_addr, "0.0.0.0:22");
        assert_eq!(ports[0].pid, Some(1024));
        assert_eq!(ports[0].process, "sshd");
        assert_eq!(ports[1].local_addr, "127.0.0.1:8080");
        assert_eq!(ports[1].pid, Some(2233));
        assert_eq!(ports[1].process, "java");
    }

    #[test]
    fn validates_unit_name_against_injection() {
        assert!(validate_unit_name("nginx.service").is_ok());
        assert!(validate_unit_name("user@1000.service").is_ok());
        assert!(validate_unit_name("nginx; rm -rf /").is_err());
        assert!(validate_unit_name("$(whoami)").is_err());
    }

    #[test]
    fn parses_disk_mounts_and_inodes() {
        let df_h = "Filesystem Size Used Avail Capacity Mounted on\n/dev/sda1 100G 40G 60G 40% /\n";
        let df_i = "Filesystem Inodes IUsed IFree IUse% Mounted on\n/dev/sda1 1000 250 750 25% /\n";
        let mounts = parse_disk_mounts(df_h, df_i);
        assert_eq!(mounts.len(), 1);
        assert_eq!(mounts[0].use_percent, 40);
        assert_eq!(mounts[0].inode_percent, Some(25));
        assert_eq!(mounts[0].mounted_on, "/");
    }

    #[test]
    fn parses_docker_ps_and_stats() {
        let ps = "__RT__:docker\n\
            abcdef1234567890\tweb-api\tnginx:1.25\trunning\tUp 2 hours\t0.0.0.0:80->80/tcp\n\
            9988776655443322\tredis-cache\tredis:7\texited\tExited (0) 1 day ago\t\n";
        let mut items = parse_docker_ps_output("docker", ps);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, "abcdef123456");
        assert_eq!(items[0].name, "web-api");
        assert_eq!(items[0].state, "running");
        assert_eq!(items[1].state, "exited");

        let stats = "abcdef123456\tweb-api\t1.25%\t64MiB / 8GiB\t0.78%\n";
        let map = parse_docker_stats_output(stats);
        let entry = map.get(&items[0].id).expect("stats for container");
        items[0].cpu_percent = entry.0.clone();
        items[0].mem_usage = entry.1.clone();
        items[0].mem_percent = entry.2.clone();
        assert_eq!(items[0].cpu_percent, "1.25%");
        assert_eq!(items[0].mem_percent, "0.78%");
    }

    #[test]
    fn validates_container_id_against_injection() {
        assert!(validate_container_id("web-api_1.0").is_ok());
        assert!(validate_container_id("abcdef123456").is_ok());
        assert!(validate_container_id("foo; rm -rf /").is_err());
        assert!(validate_container_id("").is_err());
    }

    #[test]
    fn parses_nginx_dump_servers_and_upstreams() {
        let dump = "\
# configuration file /etc/nginx/conf.d/app.conf:
upstream backend_api {
    server 10.0.0.11:8080 weight=3;
    server 10.0.0.12:8080 backup;
}

server {
    listen 443 ssl http2;
    server_name api.example.com www.example.com;
    ssl_certificate /etc/ssl/certs/api.pem;

    location /api/ {
        proxy_pass http://backend_api;
    }

    location /static/ {
        root /var/www/html;
    }
}
";
        let (servers, upstreams, files) = parse_nginx_dump(dump);
        assert_eq!(files, vec!["/etc/nginx/conf.d/app.conf"]);
        assert_eq!(upstreams.len(), 1);
        assert_eq!(upstreams[0].name, "backend_api");
        assert_eq!(upstreams[0].servers.len(), 2);
        assert_eq!(upstreams[0].servers[0].addr, "10.0.0.11:8080");
        assert_eq!(upstreams[0].servers[0].params, "weight=3");

        assert_eq!(servers.len(), 1);
        assert!(servers[0].ssl);
        assert_eq!(
            servers[0].server_names,
            vec!["api.example.com", "www.example.com"]
        );
        assert_eq!(servers[0].locations.len(), 2);
        assert_eq!(
            servers[0].locations[0].proxy_pass.as_deref(),
            Some("http://backend_api")
        );
        assert_eq!(
            servers[0].locations[1].root.as_deref(),
            Some("/var/www/html")
        );
    }

    #[test]
    fn parses_jps_gcutil_and_hot_threads() {
        let jps_raw = "12345 com.example.OrderApp -Xmx2g\n67890 jdk.jcmd/sun.tools.jps.Jps -lv\n";
        let procs = parse_jps_output(jps_raw);
        assert_eq!(procs.len(), 1);
        assert_eq!(procs[0].pid, 12345);
        assert_eq!(procs[0].main_class, "com.example.OrderApp");
        assert_eq!(procs[0].args, "-Xmx2g");

        let gc_raw = "  S0     S1     E      O      M     CCS    YGC     YGCT    FGC    FGCT     GCT\n  0.00  50.00  42.10  68.55  94.20  90.10    120    1.234     3    0.456    1.690\n";
        let gc = parse_jstat_gcutil(gc_raw).expect("gc stats");
        assert_eq!(gc.eden, "42.10");
        assert_eq!(gc.old, "68.55");
        assert_eq!(gc.fgc, "3");

        let top_raw = "12346 87.5\n";
        let jstack_raw = "\"http-nio-8080-exec-1\" #24 daemon prio=5 os_prio=0 tid=0x0001 nid=0x303a runnable [0x000]\n   java.lang.Thread.State: RUNNABLE\n\tat com.example.HotLoop.run(HotLoop.java:42)\n\n";
        let hot = parse_jstack_hot_threads(top_raw, jstack_raw);
        assert_eq!(hot.len(), 1);
        assert_eq!(hot[0].nid_hex, "0x303a");
        assert_eq!(hot[0].cpu_percent, "87.5");
        assert_eq!(hot[0].thread_name, "http-nio-8080-exec-1");
    }

    #[test]
    fn parses_crontab_entries_and_computes_next_runs() {
        let raw = "\
# Regular comment header
SHELL=/bin/bash
*/5 * * * * /usr/local/bin/check.sh >> /var/log/check.log 2>&1
# 0 2 * * * /usr/local/bin/backup.sh
@daily /usr/local/bin/cleanup.sh
";
        let entries = parse_crontab_entries("user", raw, false);
        assert_eq!(entries.len(), 3);
        assert!(entries[0].enabled);
        assert_eq!(entries[0].schedule, "*/5 * * * *");
        assert_eq!(entries[0].next_runs_ms.len(), 5);
        assert!(!entries[1].enabled);
        assert_eq!(entries[1].schedule, "0 2 * * *");
        assert_eq!(entries[2].schedule, "@daily");
        assert_eq!(entries[2].next_runs_ms.len(), 5);

        let crond = "15 3 * * 1-5 root /usr/bin/certbot renew --quiet\n";
        let crond_entries = parse_crontab_entries("/etc/cron.d/certbot", crond, true);
        assert_eq!(crond_entries.len(), 1);
        assert_eq!(crond_entries[0].user.as_deref(), Some("root"));
        assert!(!crond_entries[0].editable);
    }
}
