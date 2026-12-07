//! 主机快捷运维面板（Server Ops）：复用 SFTP/SSH 旁路 exec 通道，提供
//! 监听端口、Top 进程、Systemd 服务管理与日志、磁盘/inode 与大目录定位。

use std::collections::HashMap;
use serde::Serialize;
use tauri::State;

use crate::sftp::manager::{
    connect_sftp_with_state, get_sftp_ssh_handle, resolve_host_chain, sftp_exec_capture_status,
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
}
