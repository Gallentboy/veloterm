//! VeloTerm 内置 Unix 工具集：单一 `coreutils` 多呼叫二进制（BusyBox 模式）。
//!
//! 本 crate 是**独立 member**，主程序（app）不依赖它——这样 uutils / ripgrep /
//! openssl-app / putty-telnet 的整张依赖图只进入 coreutils.exe，主程序保持轻量，
//! 且改工具与改 UI 的增量构建互不牵连。命令名清单在零依赖的 `tools-catalog`。
//!
//! 命令实现全部来自工程 vendor 源码：uutils/coreutils 0.12.0（GNU coreutils
//! 全集）、uutils/grep、uutils/sed、uutils/findutils（find/xargs）、
//! uutils/diffutils（diff/cmp/sdiff）、ripgrep（rg）、fd-find（fd）、chmln/sd（sd）、
//! frawk（awk，Cranelift JIT）、rust-parallel（parallel，tokio 并行执行器）、
//! onefetch（onefetch，git 仓库信息面板，gix/tokei 纯 Rust 栈）、
//! tar-rs（tar，CLI 壳在 tar_impl.rs）、eza（eza/tree）、
//! data-encoding（base32hex/base64url/hex/hexupper，CLI 壳在 encodings_impl.rs，
//! 仅注册进 Windows 清单）、
//! wget-rs（wget，rustls）、openssl 与 telnet（仅 Windows：vcpkg 静态库 FFI、
//! PuTTY 源码内嵌，见 vendor/openssl-app 与 vendor/putty-telnet）、
//! yq 与 fzf（仅 Windows：Go 源码 vendor/yq + vendor/fzf，合并为单一
//! veloterm_goffi.dll 运行时按符号加载 FFI，fzf 是交互式模糊查找器，
//! 见 goffi_impl.rs），
//! qalc（仅 Windows：libqalculate 源码 vendor/libqalculate + MinGW 构建的
//! qalcffi.dll 运行时加载 FFI，见 qalc_impl.rs）、
//! nmap（仅 Windows：nmap 源码 vendor/nmap + MinGW 构建的 nmapffi.dll
//! 运行时加载 FFI，数据文件树随包放安装根 nmap-data/，见 nmap_impl.rs；
//! 完整原始包扫描能力需用户自装 Npcap，未装时降级 connect 扫描）、
//! urlencode / urldecode（仅 Windows：crates.io urlencoding 库封装，见
//! urlcoding_impl.rs）、
//! zoxide（仅 Windows：ajeetdsouza/zoxide 源码 vendor/zoxide 纯 Rust 静态链入，
//! lib.rs 可注入入口，eza 同型）、
//! vim（仅 Windows：vim 源码 vendor/vim 走上游官方 VIMDLL 形态，nmake 产出
//! vim64.dll 运行时加载 FFI 直调 VimMain，数据树随包放安装根 vim-runtime/，
//! 见 vim_impl.rs；属 OWN_ARGV 家族，仅硬链接短名模式可用）；
//! which / ps / top 为自研（unix_extras.rs / ps.rs / top.rs）；free
//! （内存/交换查看，GNU procps free 兼容子集）为 sysinfo 数据源自研
//! （free_impl.rs，仅注册进 Windows 清单，同 data-encoding 家族的门控形态）。
//!
//! 安装侧：主程序启动时在 `tools/` 下为本二进制创建硬链接短名入口
//! （`ls.exe`/`grep.exe`/…），PATH 注入后用户直接敲短名即用；无任何 .bat 转发，
//! 不依赖 Git Bash / MSYS2。

mod coreutils;
mod dll_paths;
mod encodings_impl;
mod free_impl;
mod goffi_impl;
mod ncat_impl;
mod nmap_impl;
mod nping_impl;
mod ps;
mod qalc_impl;
mod tar_impl;
mod top;
mod unix_extras;
mod urlcoding_impl;
mod vim_impl;

use std::io::Write;
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, ProcessStatus, System, UpdateKind};

fn main() {
    std::process::exit(coreutils::coreutils_main());
}

/// 下游管道关闭判定：Unix 的 EPIPE（BrokenPipe）以及 Windows 的
/// ERROR_BROKEN_PIPE / ERROR_NO_DATA / ERROR_PIPE_NOT_CONNECTED。
pub(crate) fn is_broken_pipe(e: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        e.kind() == std::io::ErrorKind::BrokenPipe
            || matches!(e.raw_os_error(), Some(109 | 232 | 233))
    }
    #[cfg(not(windows))]
    {
        e.kind() == std::io::ErrorKind::BrokenPipe
    }
}

/// 向 stdout 写一段文本（不自动补换行）。下游管道关闭时静默返回 `Err(())`，
/// 其他写错误打印诊断后同样返回 `Err(())`；调用方见到 `Err` 应停止输出，
/// 管道关闭场景直接返回 0 静默退出（对齐 GNU 被 SIGPIPE 终止的观感，且不
/// 产生 panic 噪音）。
///
/// 为什么必须走本函数：Rust 运行期默认忽略 SIGPIPE，`println!/print!` 在
/// 下游关闭（`ps | head`、`tar -tf | head`）时会 panic（退出码 101），故本
/// crate 自研命令的 stdout 输出统一经 [`stdout_write`] / [`stdout_line`]。
pub(crate) fn stdout_write(s: &str) -> Result<(), ()> {
    let mut out = std::io::stdout().lock();
    match out.write_all(s.as_bytes()) {
        Ok(()) => Ok(()),
        Err(e) if is_broken_pipe(&e) => Err(()),
        Err(e) => {
            eprintln!("coreutils: write error: {e}");
            Err(())
        }
    }
}

/// 写一行到 stdout（自动补换行），语义同 [`stdout_write`]。
pub(crate) fn stdout_line(line: &str) -> Result<(), ()> {
    let mut out = std::io::stdout().lock();
    match writeln!(out, "{line}") {
        Ok(()) => Ok(()),
        Err(e) if is_broken_pipe(&e) => Err(()),
        Err(e) => {
            eprintln!("coreutils: write error: {e}");
            Err(())
        }
    }
}

/// 刷新全部进程（ps 与 top 共用），显式指明刷新内容。
///
/// **不能用 `System::refresh_processes` 快捷法**：其默认种类是
/// `with_memory().with_cpu().with_disk_usage().with_exe()`，**不含 cmd**——
/// 不刷新则 `Process::cmd()` 恒为空，COMMAND 列退化为进程名，
/// `ps -C` 按命令行参数搜索也永远命中不了（Windows/macOS 表现一致）。
/// 同时去掉 ps/top 用不到的 disk_usage 与 exe，少读两类内核数据。
pub(crate) fn refresh_all_processes(sys: &mut System) {
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All,
        ProcessRefreshKind::new()
            .with_memory()
            .with_cpu()
            .with_cmd(UpdateKind::Always),
    );
}

/// 将 sysinfo 的进程状态映射为 GNU ps/top 的 STAT 单字母码（ps 与 top 共用）。
///
/// sysinfo 0.31 的 `ProcessStatus` 未实现 `Display`，而其 `Debug` 名
/// （如 `UninterruptibleDiskSleep`，23 字符）会撑爆定宽 STAT 列，故自行映射。
/// 语义对齐 procps-ng 的 `ps` STAT 码表。
pub(crate) fn status_code(status: ProcessStatus) -> &'static str {
    use sysinfo::ProcessStatus::{
        Dead, Idle, LockBlocked, Parked, Run, Sleep, Stop, Tracing, UninterruptibleDiskSleep,
        Unknown, Wakekill, Waking, Zombie,
    };

    match status {
        Idle => "I",                     // 空闲内核线程
        Run => "R",                      // 运行或可运行（在运行队列）
        Sleep => "S",                    // 可中断睡眠（等待事件完成）
        Stop => "T",                     // 已停止（作业控制信号或调试）
        Zombie => "Z",                   // 僵尸（已终止但未被父进程回收）
        Tracing => "t",                  // 被调试器追踪而停止
        Dead => "X",                     // 已死亡
        Wakekill => "K",                 // 唤醒即被杀死
        Waking => "W",                   // 唤醒中
        Parked => "P",                   // 已停驻
        LockBlocked => "L",              // 等待内核锁
        UninterruptibleDiskSleep => "D", // 不可中断睡眠（通常为磁盘 IO）
        Unknown(_) => "?",               // 平台未识别的状态码
    }
}
