//! tar 命令 CLI 壳（GNU 兼容核心子集），归档能力来自 vendor 的 tar-rs 0.4.46。
//!
//! 支持的形态：`tar -c|-x|-t -f FILE [-z] [-v] [-C DIR] [-h] [PATH...]`，
//! 长参数 --create/--extract/--list/--file/--gzip/--verbose/--directory/
//! --dereference/--help/--version 同义。
//!
//! 与 GNU tar 对齐的语义：
//! - `-h` 是 `--dereference`（跟随符号链接打包），**不是** help；帮助走 `--help`；
//! - 用法/参数错误（未知选项、缺值、缺 -f、多个操作模式、-C 目录不存在）退出 2；
//!   归档/文件读写等操作错误退出 1；
//! - 路径参数全程以 `PathBuf`/`OsString` 承载，不经 lossy 字符串转换（Unix 下
//!   非 UTF-8 文件名也能正常读写）。
//!
//! 安全性：解包走 tar-rs 的 `Entry::unpack_in`（`Archive::unpack` 同源），
//! 对条目路径逐组件过滤——`..` 组件整条跳过、前导 `/` 与盘符前缀被剥除，
//! 且经 canonicalize 校验目标不得逃逸解包根（Zip Slip / CVE-2001-1267
//! 一类目录穿越免疫），这正是选 tar-rs 而非老旧 C 实现的核心原因。

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// 失败原因分类：GNU tar 用法错误退出码 2，操作错误退出码 1。
enum TarError {
    /// 参数/用法错误（未知选项、缺值、缺 -f、模式冲突、-C 目录不存在等）
    Usage(String),
    /// 归档/文件读写失败
    Operational(String),
}

impl TarError {
    fn code(&self) -> i32 {
        match self {
            TarError::Usage(_) => 2,
            TarError::Operational(_) => 1,
        }
    }
}

impl std::fmt::Display for TarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TarError::Usage(msg) | TarError::Operational(msg) => f.write_str(msg),
        }
    }
}

/// 入口（run_uutils 通用臂约定：迭代器首元素为命令名，被丢弃）
pub fn tar_main<I: IntoIterator<Item = OsString>>(args: I) -> i32 {
    let argv: Vec<OsString> = args.into_iter().skip(1).collect();
    match run(&argv) {
        Ok(code) => code,
        Err(err) => {
            eprintln!("tar: {err}");
            err.code()
        }
    }
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Mode {
    Create,
    Extract,
    List,
}

/// 设置操作模式：GNU tar 只允许一个操作选项，重复/冲突报用法错误。
fn set_mode(mode: &mut Option<Mode>, new: Mode) -> Result<(), TarError> {
    if mode.is_some() {
        return Err(TarError::Usage(
            "you may not specify more than one '-c', '-x' or '-t' operation option".into(),
        ));
    }
    *mode = Some(new);
    Ok(())
}

/// 取长选项的值：优先 `--opt=value` 内联，否则消费下一个 argv 元素。
/// 返回 `OsString`（原始参数，不经过 lossy 转换），非 UTF-8 路径保持完整。
fn take_value(
    inline: Option<&str>,
    argv: &[OsString],
    i: &mut usize,
    opt: &str,
) -> Result<OsString, TarError> {
    if let Some(v) = inline {
        return Ok(OsString::from(v));
    }
    let Some(v) = argv.get(*i) else {
        return Err(TarError::Usage(format!(
            "option '{opt}' requires an argument"
        )));
    };
    *i += 1;
    Ok(v.clone())
}

fn reject_inline(inline: Option<&str>, opt: &str) -> Result<(), TarError> {
    if inline.is_some() {
        return Err(TarError::Usage(format!(
            "option '{opt}' doesn't allow an argument"
        )));
    }
    Ok(())
}

fn run(argv: &[OsString]) -> Result<i32, TarError> {
    let mut mode: Option<Mode> = None;
    let mut file: Option<PathBuf> = None;
    let mut gzip = false;
    let mut verbose = false;
    let mut dereference = false;
    let mut chdir: Option<PathBuf> = None;
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut no_more_flags = false;

    let mut i = 0;
    while let Some(arg_os) = argv.get(i) {
        i += 1;
        // 非 UTF-8 参数不可能是合法选项语法（选项均为 ASCII）→ 直接当路径操作数
        let Some(arg) = arg_os.to_str() else {
            paths.push(PathBuf::from(arg_os.clone()));
            continue;
        };
        if no_more_flags || !arg.starts_with('-') || arg == "-" {
            paths.push(PathBuf::from(arg_os.clone()));
            continue;
        }
        if arg == "--" {
            no_more_flags = true;
            continue;
        }
        if let Some(long) = arg.strip_prefix("--") {
            let (key, inline) = match long.split_once('=') {
                Some((k, v)) => (k, Some(v)),
                None => (long, None),
            };
            match key {
                "create" => {
                    reject_inline(inline, "--create")?;
                    set_mode(&mut mode, Mode::Create)?;
                }
                "extract" | "get" => {
                    reject_inline(inline, "--extract")?;
                    set_mode(&mut mode, Mode::Extract)?;
                }
                "list" => {
                    reject_inline(inline, "--list")?;
                    set_mode(&mut mode, Mode::List)?;
                }
                "gzip" => {
                    reject_inline(inline, "--gzip")?;
                    gzip = true;
                }
                "verbose" => {
                    reject_inline(inline, "--verbose")?;
                    verbose = true;
                }
                "dereference" => {
                    reject_inline(inline, "--dereference")?;
                    dereference = true;
                }
                "file" => {
                    file = Some(PathBuf::from(take_value(inline, argv, &mut i, "--file")?));
                }
                "directory" => {
                    chdir = Some(PathBuf::from(take_value(
                        inline,
                        argv,
                        &mut i,
                        "--directory",
                    )?));
                }
                "version" => {
                    reject_inline(inline, "--version")?;
                    let _ = crate::stdout_line("tar (veloterm tar-rs 0.4.46)");
                    return Ok(0);
                }
                "help" => {
                    reject_inline(inline, "--help")?;
                    print_help();
                    return Ok(0);
                }
                _ => return Err(TarError::Usage(format!("unknown option: {arg}"))),
            }
            continue;
        }
        // 短参数（可捆绑；-f/-C 可带内联值或取下一参数）
        let flags = &arg[1..];
        let chars = flags.char_indices();
        for (ci, c) in chars {
            match c {
                'c' => set_mode(&mut mode, Mode::Create)?,
                'x' => set_mode(&mut mode, Mode::Extract)?,
                't' => set_mode(&mut mode, Mode::List)?,
                'z' => gzip = true,
                'v' => verbose = true,
                // GNU tar：-h 是 --dereference（跟随符号链接打包），不是 help
                'h' => dereference = true,
                'f' | 'C' => {
                    let inline = &flags[ci + c.len_utf8()..];
                    let value = if !inline.is_empty() {
                        PathBuf::from(inline)
                    } else {
                        let v = argv.get(i).cloned().ok_or_else(|| {
                            TarError::Usage(format!("option '-{c}' requires an argument"))
                        })?;
                        i += 1;
                        PathBuf::from(v)
                    };
                    if c == 'f' {
                        file = Some(value);
                    } else {
                        chdir = Some(value);
                    }
                    break; // 内联值消费完剩余字符
                }
                _ => return Err(TarError::Usage(format!("unknown option: -{c}"))),
            }
        }
    }

    let Some(mode) = mode else {
        print_usage();
        return Ok(2);
    };
    let Some(file) = file else {
        return Err(TarError::Usage(
            "you must specify one of the '-f' or '--file' options".into(),
        ));
    };

    // -C DIR：创建模式按 GNU 语义切进程目录（影响源路径与输出文件相对解析）；
    // 解包/列表模式作为解包目标使用，不动进程目录。
    match mode {
        Mode::Create => {
            if let Some(dir) = &chdir {
                // GNU tar 只切到已存在的目录，不代为创建（旧版 create_dir_all
                // 会把拼错的 -C 静默建成空目录）
                if !dir.is_dir() {
                    return Err(TarError::Usage(format!(
                        "-C {}: Cannot open: No such file or directory",
                        dir.display()
                    )));
                }
                std::env::set_current_dir(dir)
                    .map_err(|e| TarError::Usage(format!("-C {}: {e}", dir.display())))?;
            }
            create(&file, &paths, gzip, verbose, dereference)
        }
        Mode::Extract => {
            let dest = chdir.unwrap_or_else(|| PathBuf::from("."));
            if !dest.is_dir() {
                return Err(TarError::Usage(format!(
                    "-C {}: Cannot open: No such file or directory",
                    dest.display()
                )));
            }
            extract(&file, &dest, gzip, verbose)
        }
        Mode::List => list(&file, gzip, verbose),
    }
}

fn print_usage() {
    eprintln!("usage: tar -c|-x|-t -f ARCHIVE [-z] [-v] [-C DIR] [-h] [PATH...]");
}

fn print_help() {
    let _ = crate::stdout_write(
        "Usage: tar -c|-x|-t -f ARCHIVE [-z] [-v] [-C DIR] [-h] [PATH...]\n\n\
         Options:\n  \
           -c, --create          create a new archive\n  \
           -x, --extract         extract files from an archive\n  \
           -t, --list            list the contents of an archive\n  \
           -f, --file ARCHIVE    use archive file ARCHIVE\n  \
           -C, --directory DIR   change directory to DIR\n  \
           -z, --gzip            filter the archive through gzip\n  \
           -v, --verbose         verbosely list files processed\n  \
           -h, --dereference     follow symlinks; archive the files they point to\n  \
               --help            display this help and exit\n  \
               --version         output version information and exit\n",
    );
}

fn create(
    file: &Path,
    paths: &[PathBuf],
    gzip: bool,
    verbose: bool,
    dereference: bool,
) -> Result<i32, TarError> {
    if paths.is_empty() {
        return Err(TarError::Operational(
            "cowardly refusing to create an empty archive".into(),
        ));
    }
    let out = fs::File::create(file)
        .map_err(|e| TarError::Operational(format!("cannot create {}: {e}", file.display())))?;
    let mut exit = 0;
    // GNU tar 对绝对路径仅告警一次并照常打包，告警标志跨所有路径去重
    let mut warned_absolute = false;

    if gzip {
        let enc = flate2::write::GzEncoder::new(out, flate2::Compression::default());
        let mut builder = tar::Builder::new(enc);
        builder.follow_symlinks(dereference);
        for p in paths {
            if let Err(e) =
                append_path_recursive(&mut builder, p, verbose, &mut warned_absolute)
            {
                eprintln!("tar: {}: {e}", p.display());
                exit = 1;
            }
        }
        builder
            .into_inner()
            .and_then(|enc| enc.finish())
            .map_err(|e| TarError::Operational(format!("cannot write archive: {e}")))?;
    } else {
        let mut builder = tar::Builder::new(out);
        builder.follow_symlinks(dereference);
        for p in paths {
            if let Err(e) =
                append_path_recursive(&mut builder, p, verbose, &mut warned_absolute)
            {
                eprintln!("tar: {}: {e}", p.display());
                exit = 1;
            }
        }
        builder
            .into_inner()
            .map_err(|e| TarError::Operational(format!("cannot write archive: {e}")))?;
    }
    Ok(exit)
}

/// GNU 兼容的归档条目名：剥掉路径中的非 Normal 组件——前导 `/`（含 `//`）、
/// Windows 盘符 / UNC / 根目录，以及任何位置的 `..`。tar-rs 的 `set_path`
/// 对绝对路径与 `..` 直接拒绝；GNU tar 的对应行为是去除前导 `/` 并告警、
/// 拒绝 `..`，这里取其安全并集（中间 `..` 也一并剥除，如 `a/../b` → `a/b`）。
/// 返回空路径表示输入没有有效成分（如单独一个 `/`），调用方按错误处理。
fn archive_name(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        if let Component::Normal(seg) = c {
            out.push(seg);
        }
    }
    out
}

fn append_path_recursive<W: io::Write>(
    builder: &mut tar::Builder<W>,
    path: &Path,
    verbose: bool,
    warned_absolute: &mut bool,
) -> io::Result<()> {
    let p = path;
    let name = archive_name(p);
    if name.as_os_str().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "cannot derive a relative archive member name",
        ));
    }
    if !*warned_absolute
        && p.components()
            .next()
            .is_some_and(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        eprintln!("tar: Removing leading `/' from member names");
        *warned_absolute = true;
    }
    if p.is_dir() {
        builder.append_dir_all(&name, p)?;
        if verbose {
            // 写失败（管道关闭）静默忽略：不 panic、不中断归档
            let _ = crate::stdout_line(&format!("{}/", name.display()));
        }
    } else {
        builder.append_path_with_name(p, &name)?;
        if verbose {
            let _ = crate::stdout_line(&name.display().to_string());
        }
    }
    Ok(())
}

fn open_archive(file: &Path, gzip: bool) -> Result<tar::Archive<Box<dyn io::Read>>, TarError> {
    let mut f = fs::File::open(file)
        .map_err(|e| TarError::Operational(format!("cannot open {}: {e}", file.display())))?;
    // GNU 兼容：读侧自动探测 gzip 魔数（1f 8b），-z 仅在探测不出时兜底
    let mut magic = [0u8; 2];
    let n = io::Read::read(&mut f, &mut magic).map_err(|e| TarError::Operational(e.to_string()))?;
    let f = io::Read::chain(
        io::Cursor::new(magic.get(..n).unwrap_or_default().to_vec()),
        f,
    );
    let is_gzip = gzip || (n == 2 && magic[0] == 0x1f && magic[1] == 0x8b);
    let reader: Box<dyn io::Read> = if is_gzip {
        Box::new(flate2::read::GzDecoder::new(f))
    } else {
        Box::new(f)
    };
    Ok(tar::Archive::new(reader))
}

fn extract(file: &Path, dest: &Path, gzip: bool, verbose: bool) -> Result<i32, TarError> {
    let mut archive = open_archive(file, gzip)?;
    archive.set_preserve_permissions(true);
    let mut code = 0;
    for entry in archive
        .entries()
        .map_err(|e| TarError::Operational(e.to_string()))?
    {
        let mut entry = entry.map_err(|e| TarError::Operational(e.to_string()))?;
        let path: PathBuf = entry.path().unwrap_or_default().into_owned();
        // unpack_in 与 Archive::unpack 同源的安全过滤，返回 false 表示
        // 条目被路径过滤跳过（如含 ..），不落盘
        match entry.unpack_in(dest) {
            Ok(true) => {
                if verbose {
                    let _ = crate::stdout_line(&format!("x {}", path.display()));
                }
            }
            Ok(false) => eprintln!("tar: skipping unsafe member name: {}", path.display()),
            Err(e) => {
                eprintln!("tar: {}: {e}", path.display());
                code = 1;
            }
        }
    }
    Ok(code)
}

fn list(file: &Path, gzip: bool, verbose: bool) -> Result<i32, TarError> {
    let mut archive = open_archive(file, gzip)?;
    for entry in archive
        .entries()
        .map_err(|e| TarError::Operational(e.to_string()))?
    {
        let entry = entry.map_err(|e| TarError::Operational(e.to_string()))?;
        let path: PathBuf = entry.path().unwrap_or_default().into_owned();
        let line = if verbose {
            let header = entry.header();
            let size = header.size().unwrap_or(0);
            let kind = match header.entry_type() {
                tar::EntryType::Directory => 'd',
                tar::EntryType::Symlink => 'l',
                _ => '-',
            };
            format!("{kind}rw-r--r-- {:>10} {}", size, path.display())
        } else {
            path.display().to_string()
        };
        // 下游管道关闭（`tar -tf | head`）→ 静默退出 0，不 panic
        if crate::stdout_line(&line).is_err() {
            return Ok(0);
        }
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tempdir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "veloterm-tar-test-{}-{}",
            tag,
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn s(v: &[&str]) -> Vec<OsString> {
        std::iter::once(OsString::from("tar"))
            .chain(v.iter().map(OsString::from))
            .collect()
    }

    #[test]
    fn archive_name_strips_non_normal_components() {
        use std::path::Path;
        assert_eq!(
            archive_name(Path::new("/var/folders/src")),
            Path::new("var/folders/src")
        );
        // 多重斜杠被 Components 归一，全部剥除
        assert_eq!(
            archive_name(Path::new("//double//slash")),
            Path::new("double/slash")
        );
        // 相对路径原样保留
        assert_eq!(archive_name(Path::new("rel/a.txt")), Path::new("rel/a.txt"));
        // `..` 组件剥除（中间成分同理，如 a/../b → a/b）；全 `..` 输入为空
        assert_eq!(archive_name(Path::new("..")), Path::new(""));
        assert_eq!(
            archive_name(Path::new("a/../b")),
            Path::new("a/b")
        );
        // Windows 上盘符前缀被剥除；unix 上同样的串只是普通文件名（无前缀可剥）
        if cfg!(windows) {
            assert_eq!(
                archive_name(Path::new(r"C:\Users\x")),
                Path::new(r"Users\x")
            );
        } else {
            assert_eq!(
                archive_name(Path::new(r"C:\Users\x")),
                Path::new(r"C:\Users\x")
            );
        }
    }

    #[test]
    fn create_list_extract_roundtrip() {
        let dir = tempdir("roundtrip");
        let src = dir.join("src");
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::write(src.join("a.txt"), "alpha").unwrap();
        fs::write(src.join("sub").join("b.txt"), "beta").unwrap();

        let archive = dir.join("out.tar");
        let archive_str = archive.to_string_lossy().into_owned();
        let src_str = src.to_string_lossy().into_owned();

        // 创建
        assert_eq!(
            tar_main(s(&["-cf", archive_str.as_str(), src_str.as_str()])),
            0
        );
        assert!(archive.is_file());

        // 列表包含两个文件
        assert_eq!(tar_main(s(&["-tf", archive_str.as_str()])), 0);

        // 解包到 -C 指定目录（不污染进程 cwd）并校验内容
        let dest = dir.join("dest");
        fs::create_dir_all(&dest).unwrap();
        let dest_str = dest.to_string_lossy().into_owned();
        assert_eq!(
            tar_main(s(&["-xf", archive_str.as_str(), "-C", dest_str.as_str()])),
            0
        );
        // 解包到 -C 指定目录（不污染进程 cwd）并校验内容。
        // 注意不能用 dest.join(&src)：src 是绝对路径，join 会整体替换掉 dest，
        // 断言将退化为读原文件；必须按归档名（前导 / 剥除后的相对路径）拼
        let extracted_root = dest.join(archive_name(&src));
        assert_eq!(
            fs::read_to_string(extracted_root.join("a.txt")).unwrap(),
            "alpha"
        );
        assert_eq!(
            fs::read_to_string(extracted_root.join("sub").join("b.txt")).unwrap(),
            "beta"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn gzip_roundtrip_and_flags() {
        let dir = tempdir("gzip");
        fs::write(dir.join("f.txt"), "gzip me").unwrap();

        let archive = dir.join("out.tar.gz");
        let archive_str = archive.to_string_lossy().into_owned();
        let file_str = dir.join("f.txt").to_string_lossy().into_owned();

        // 捆绑短参数
        assert_eq!(
            tar_main(s(&["-cvzf", archive_str.as_str(), file_str.as_str()])),
            0
        );
        assert!(archive.is_file());
        assert_eq!(tar_main(s(&["--list", "--file", archive_str.as_str()])), 0);

        let dest = dir.join("out");
        fs::create_dir_all(&dest).unwrap();
        let dest_str = dest.to_string_lossy().into_owned();
        assert_eq!(
            tar_main(s(&["-xzf", archive_str.as_str(), "-C", dest_str.as_str()])),
            0
        );
        // 同上：绝对路径 join 会替换 dest，按归档名拼接才是真实落盘位置
        assert_eq!(
            fs::read_to_string(dest.join(archive_name(&dir)).join("f.txt")).unwrap(),
            "gzip me"
        );

        // --version 正常；缺 -f / 缺模式 → 非零
        assert_eq!(tar_main(s(&["--version"])), 0);
        assert_ne!(tar_main(s(&["-c", "x"])), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    /// `-h` 是 --dereference 而非 help（GNU tar 语义）：`tar -cf out -h link`
    /// 必须真正产出归档且跟随符号链接；`--help` 才是帮助（stdout、退出 0）。
    #[test]
    fn hyphen_h_dereferences_instead_of_help() {
        let dir = tempdir("deref");
        let target = dir.join("target.txt");
        fs::write(&target, "payload").unwrap();
        #[cfg(unix)]
        let link = {
            let link = dir.join("link.txt");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let link = target.clone();

        let archive = dir.join("out.tar");
        let archive_str = archive.to_string_lossy().into_owned();
        let link_str = link.to_string_lossy().into_owned();
        assert_eq!(
            tar_main(s(&[
                "-cf",
                archive_str.as_str(),
                "-h",
                link_str.as_str()
            ])),
            0
        );
        assert!(archive.is_file(), "-h 不得把 -c 当成 help 短路而漏建归档");

        // 归档条目应为普通文件（跟随链接后内容为 payload），而非符号链接
        let mut a = tar::Archive::new(fs::File::open(&archive).unwrap());
        let entries: Vec<_> = a.entries().unwrap().map(|e| e.unwrap()).collect();
        assert_eq!(entries.len(), 1);
        #[cfg(unix)]
        assert_eq!(entries[0].header().entry_type(), tar::EntryType::Regular);
        let _ = target;

        // --help 写 stdout 退出 0
        assert_eq!(tar_main(s(&["--help"])), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    /// 用法错误退出码 2（GNU tar 口径）；操作错误退出码 1
    #[test]
    fn usage_errors_exit_two() {
        // 未知选项
        assert_eq!(tar_main(s(&["--bogus", "-f", "x.tar"])), 2);
        assert_eq!(tar_main(s(&["-q", "-f", "x.tar"])), 2);
        // 缺 -f
        assert_eq!(tar_main(s(&["-c", "."])), 2);
        // 冲突模式（旧版 last-wins 静默覆盖）
        assert_eq!(tar_main(s(&["-cx", "-f", "x.tar"])), 2);
        assert_eq!(tar_main(s(&["-c", "-t", "-f", "x.tar"])), 2);
        // -C 不存在：报错退出 2，且不得代为创建目录
        let dir = tempdir("chdir-missing");
        let missing = dir.join("no-such-dir");
        let archive = dir.join("a.tar");
        let archive_str = archive.to_string_lossy().into_owned();
        let missing_str = missing.to_string_lossy().into_owned();
        let code = tar_main(s(&[
            "-cf",
            archive_str.as_str(),
            "-C",
            missing_str.as_str(),
            ".",
        ]));
        assert_eq!(code, 2, "-C 指向不存在的目录应报用法错误");
        assert!(!missing.exists(), "-C 不得自动创建目录");
        let _ = fs::remove_dir_all(&dir);
    }
}
