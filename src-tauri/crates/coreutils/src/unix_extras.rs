//! 自研 Unix 工具补充：which。
//!
//! which 不属于 GNU coreutils / findutils / diffutils（是独立小工具），各
//! uutils 仓库均未提供，由本文件实现编入 coreutils 多呼叫二进制（分发见
//! `coreutils.rs`）。grep/sed/rg/fd/sd/awk/diff 家族均来自 vendor 源码，
//! 不在本文件。
//!
//! which：按 `PATH`（Windows 含 PATHEXT 后缀）查找可执行文件。

use std::env;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

// ── which ──
pub fn cmd_which(args: &[OsString]) -> i32 {
    if args.is_empty() {
        eprintln!("Usage: which <command>");
        return 1;
    }
    // PATH 走 OsString 通道：split_paths 直接按平台分隔符拆，不经 lossy 字符串
    let path_var = env::var_os("PATH").unwrap_or_default();
    let mut code = 0;
    for cmd in args {
        let Some(found) = find_in_path(&path_var, cmd) else {
            eprintln!(
                "which: no {} in ({})",
                cmd.to_string_lossy(),
                path_var.to_string_lossy()
            );
            code = 1;
            continue;
        };
        // 写失败（如管道下游已关闭）静默结束，不 panic
        if crate::stdout_line(&found.to_string_lossy()).is_err() {
            return 0;
        }
    }
    code
}

/// 在 PATH 各目录中查找命令：仅接受**普通文件**（目录不算），Unix 额外要求
/// 任一执行位（`0o111`）。候选路径全程 PathBuf/OsString 拼接，不经 lossy
/// 字符串转换（Unix 非 UTF-8 文件名也能正确命中）。
fn find_in_path(path_var: &OsStr, cmd: &OsStr) -> Option<PathBuf> {
    for dir in env::split_paths(path_var) {
        #[cfg(windows)]
        {
            for ext in ["", ".exe", ".bat", ".cmd", ".com"] {
                let mut name = cmd.to_os_string();
                name.push(ext);
                let candidate = dir.join(name);
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
        #[cfg(not(windows))]
        {
            let candidate = dir.join(cmd);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "veloterm-extras-test-{}-{}",
            tag,
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn which_finds_executable_on_path() {
        let dir = tempdir("which");
        let bin_dir = dir.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let exe = bin_dir.join("veloterm-test-cmd-4815162342");
        fs::write(&exe, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&exe, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // 操纵 PATH 后校验命中/未命中退出码（测试进程内串行执行，结束时恢复）
        let original = env::var_os("PATH").unwrap_or_default();
        unsafe {
            env::set_var("PATH", &bin_dir);
        }
        let found = cmd_which(&[OsString::from("veloterm-test-cmd-4815162342")]);
        let missing = cmd_which(&[OsString::from("veloterm-no-such-cmd-4815162342")]);
        unsafe {
            env::set_var("PATH", &original);
        }
        assert_eq!(found, 0);
        assert_eq!(missing, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    /// 目录与（Unix）无执行位文件不得被 which 命中
    #[test]
    fn which_rejects_directories_and_non_executables() {
        let dir = tempdir("which-kind");
        let dir_named = dir.join("veloterm-dir-cmd");
        fs::create_dir_all(&dir_named).unwrap();
        assert!(!is_executable_file(&dir_named), "目录不算可执行文件");

        let file = dir.join("veloterm-file-cmd");
        fs::write(&file, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(!is_executable_file(&file), "无执行位不得命中");
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(is_executable_file(&file));
        let _ = fs::remove_dir_all(&dir);
    }
}
