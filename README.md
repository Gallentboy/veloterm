# VeloTerm

VeloTerm 是快速、精致的跨平台桌面终端（Tauri 2 + React 19），面向远程运维场景：SSH 终端、SFTP 双栏文件管理、远端文件编辑器、常用命令库、自托管 SSH 中继（relay）与多终端协同广播。Windows 版额外内置完整的 Unix 工具链（coreutils/grep/sed/find/diff/ripgrep/jq/yq 等 100+ 命令），安装后开箱即用，不依赖 Git Bash / MSYS2。

## 功能概览

| 模块 | 能力 |
| --- | --- |
| 终端 | 本地终端（继承系统 Shell Profile）与 SSH 远程终端；标签页 / 九宫格平铺两种布局；⌘T 新建、⌘R 重连断开会话；协同广播（一输入多终端执行、Ctrl+C 中断广播、清屏同步）；复制/粘贴快捷键 + 右键菜单键位指示；拖拽文件进终端自动写入路径（Windows 按需引号 / POSIX 转义，对齐原生 cmd/zsh）；SSH 远程主机资源监控条（延迟/CPU/内存/SWAP/网络速率/磁盘，默认关闭、终端工具栏一键开关，随宽度响应式展开）；输出智能高亮（ERROR/WARN/成功符/diff 等着色、IP/URL 悬停可点击）；断线重连保留滚动缓冲（快照恢复 + -- Reconnected -- 分隔线） |
| 文件管理 | SFTP 双栏对照，左右拖拽互拷（跨主机直连不落盘）；上传 / 下载 / 断点续传 / 限速；uid/gid 自动解析为用户/组名；右键「在此目录打开终端」「计算目录大小」（远端 du）「在包编辑中打开」；文件 Monaco 只读预览（可切换编辑并 ⌘S 保存回远端）与「尝试编辑」（内容嗅探，非白名单文本也能打开）；「属性」弹窗——权限九宫格（预设/八进制联动/SUID 等特殊位）、属主与属组修改、递归应用（智能模式防目录丢执行位）；目录递归删除（纯 SFTP 逐文件 / Shell 极速两路） |
| 文件比对 & 包编辑 | 「文件比对」支持本地文件与已连接 SFTP 远端文件互比（本地 vs 线上、服务器 A vs 服务器 B），Monaco Diff 高亮差异；「包编辑」支持本地及 SFTP 远端 `.jar`/`.war`/`.zip`/`.tar.gz`/`.7z` 归档浏览、JAR 类结构透视与反编译、在线修改配置后自动重打包并带 mtime 冲突检测回传覆盖远端 |
| 主机运维（Server Ops） | 复用 SSH 旁路通道提供免敲命令可视化运维：监听端口（ss/netstat）与 CPU/内存 Top 进程（支持一键 kill）、Systemd 服务启停重载与 `journalctl` 日志、Docker / Podman 容器状态与 `stats` 资源监控（启停/重启/日志/一键「进入容器终端」）、Nginx 配置解析与可视化管理（虚拟主机/Upstream 路由视图、在线编辑配置、`nginx -t` 校验与一键 `reload`）、JVM 线上诊断（`jps` / `jstat -gcutil` / `top -Hp` + `jstack` 热点线程与死锁检测 / `jmap -histo`）、Crontab 可视化管理（读取 `crontab -l` 与 `/etc/cron.d/*`、推演下 5 次执行时间、增删改与一键注释启停）、磁盘挂载点与 inode 告警及目录占用 Top 30 扫描 |
| 隧道转发 & 对象存储 | 「隧道转发」集中管理全部主机的 Local (`-L`) / Remote (`-R`) / SOCKS5 (`-D`) 隧道，提供 MySQL/Redis/PostgreSQL/K8s 一键预设与实时连接数/字节吞吐监控；「对象存储」支持 S3 / MinIO / OSS / R2 浏览（AWS SigV4 签名）、上传下载、批量删除、文本/图片预览与预签名 URL 生成 |
| 日志聚合（Live Tail） | 多台服务器多路径并行 `tail -F` 实时聚合为统一时间线，带主机彩色徽章、级别快捷筛选（ALL/ERROR/WARN/INFO）、关键词/正则过滤与自定义高亮正则（如 `ERROR`/`WARN`/`TraceId`） |
| 开发工具 & HTTP 调试 | 「开发工具」提供 YAML ↔ Properties ↔ JSON 互转、JWT 解码 / Base64 / URL / 时间戳互转、Cron 下 5 次执行时间推演、在线 SSL/TLS 证书检测；「HTTP 调试」支持环境变量 `{{变量}}` 与经指定 SSH 主机内网代发请求 |
| 配置加密备份 | 设置页支持将主机、数据库/ZK 连接、命令库、定时任务与 WebHook 规则打包为 AES-256-GCM 密码加密的 `.vtbak` 备份文件，换机一键校验恢复 |
| 编辑器 | Monaco 内嵌（81 种语言高亮、TS/JS/JSON 智能提示全离线）；远端文件在线编辑、冲突检测（本地 vs 远端 baseHash）、草稿防抖暂存；SQLCipher 加密保存 |
| 主机库 | 分组树 + 跳板机链 + 三种认证（密码 / 私钥 / Agent）+ 自托管中继（TCP/WS/UDP/QUIC 四传输，独立 veloterm_relay 服务端、终端/端口转发/SFTP 全链路支持）；「终端就绪钩子」——连接建立后自动执行命令库中的指定命令 |
| 命令库 | 常用命令收藏，支持 `{{参数}}` 占位符模板、危险级别、Markdown 详细说明；内置 192 条按官方文档求证的预置用法（分类分组、平台适配标注）；全局命令面板快捷执行 |
| 命令历史 | 每条执行命令自动入库（命令 + 主机 + 时间 + 退出码）；被动采集——shell 片段（bash/zsh/fish）由用户自注入服务器 rc 文件或就绪钩子、应用只识别不入侵；按主机/仅本地/只看失败检索，按范围清空 |
| 内置工具链（仅 Windows） | 单一 `coreutils.exe` 多呼叫二进制 + NTFS 硬链接短名入口（`ls` `grep` `rg` `awk` `bat` `bc` `jq` `yq` `qalc` `nmap` `ncat` `nping` `zoxide` `fzf` `dog` `vim` `onefetch` … 130 个命令），BusyBox 模式零拷贝分发 |

## 安装与内网分发提示（Windows）

安装包从 [Releases](https://github.com/Gallentboy/veloterm/releases) 下载，未做代码签名：联网机器首次双击可能出现 SmartScreen「Windows 已保护你的电脑」，点「更多信息 → 仍要运行」即可；**离线机器会先等云端信誉查询超时（表现为卡很久）才弹出该提示**。提前去掉网络标记（Mark of the Web）可完全绕过这项检查：

- 右键安装包 → 属性 → 「常规」选项卡底部勾选**「解除锁定」**（仅带网络标记的文件才显示这一行）；
- 或 PowerShell：`Unblock-File "<安装包路径>"`；整个目录批量处理：`Get-ChildItem "<目录>" -Recurse -File | Unblock-File`；
- 检查文件是否带标记：`Get-Item "<文件>" -Stream Zone.Identifier`（报错「找不到流」= 无标记，不会触发 SmartScreen）。

**内网/离线分发**（如分卷压缩传出后解压使用）：7-Zip 21.07+ / WinRAR 6.11+ 解压时会把压缩包自带的网络标记**传播给解压出的文件**，离线机器上解压出的安装包照样触发云端等待——对解压目录批量 `Unblock-File`（命令见上）。经企业 IM / 网盘客户端 / 内网共享直接传输的文件通常不带标记、不触发。公司管控机器（VDI / 域环境）上若双击仍长时间无响应，多为终端安全软件（EDR）自己的云端信誉查询，需 IT 加白名单，与安装包无关。

## 环境要求

- Node.js ≥ 22、pnpm ≥ 11、Rust stable（edition 2024，rustc ≥ 1.90）
- macOS 开发：直接按下方命令运行；Windows 交叉编译**严禁**在 macOS 上进行（见 AGENTS.md 平台约束）

## 开发与运行

```bash
pnpm install        # 安装前端依赖
pnpm veloterm:dev   # Tauri 开发模式（前端热更 + Rust 增量编译）
```

`veloterm:dev` 内部执行 `tauri dev`，只构建主程序 `app`（内置工具链是独立 workspace member，不参与 dev 构建）。默认窗口标题 VeloTerm，开发服务器端口 3000。

常用命令（均在仓库根目录执行）：

| 命令 | 用途 |
| --- | --- |
| `pnpm veloterm:dev` | Tauri 开发模式（macOS 日常开发入口） |
| `pnpm veloterm:build` | 出本机平台安装包；非 Windows 目标自动跳过 coreutils 构建 |
| `pnpm veloterm:build:mac-arm` | 出 macOS arm64 app 包 |
| `pnpm run dev` / `build` / `preview` | 仅前端（Rsbuild）开发 / 构建 / 预览 |
| `pnpm run typecheck` | TypeScript 全量类型检查（提交前必过） |
| `pnpm tools:build` | 手动触发 coreutils 多呼叫二进制构建（仅 Windows 目标生效） |

### Rust 侧（src-tauri）

`src-tauri` 是 Cargo workspace 根，包含三个成员：

| 成员 | 职责 |
| --- | --- |
| 根包 `app` | Tauri 主程序：终端 PTY/SSH、SFTP、SQLCipher 存储与全部 IPC 命令。**刻意不依赖任何工具 crate**，保持轻量 |
| `crates/tools-catalog` | 零依赖的命令名清单（单一事实来源），app 与 coreutils 双侧共用 |
| `crates/coreutils` | Windows 内置工具链多呼叫二进制（BusyBox 模式），全部工具依赖只进这里 |

```bash
cargo test --workspace        # 全部单测（app + coreutils + tools-catalog）
cargo test -p coreutils       # 工具链单测（argv0 分发 / tar / ps / top 等）
cargo clippy --workspace --all-targets
```

注意：`cargo build` / `cargo test` 不带 `-p` 时默认只作用于根包 `app`；工具链需显式 `-p coreutils`。

### 内置工具链（仅 Windows）

工具链在 Windows 安装包中随主程序分发（`binaries/coreutils-<triple>.exe`），应用启动时在主程序同级 `tools/` 目录创建 130 个硬链接短名入口并注入 PATH——用户在 cmd 中直接敲 `ls`、`grep`、`rg` 即用。macOS 上不构建、不分发（系统自带完整工具链）。

本地 cmd 会话启动时还会注入 doskey 宏，把交互输入的 `cd`/`chdir` 自动补上 `/d` 开关——跨盘符直达（`cd D:\proj` 一步到位，无需手写 `cd /d`），批处理脚本与 `cmd /c` 不受影响。

工具实现来源（`src-tauri/vendor/`，全部源码锁定随仓库分发）：

| 来源 | 提供的命令 |
| --- | --- |
| uutils/coreutils 0.12.0 | GNU coreutils 全集（90 命令） |
| uutils/grep · sed · findutils · diffutils | grep、sed、find/xargs、diff/cmp/sdiff |
| ripgrep · fd-find · chmln/sd · frawk | rg、fd、sd、awk（Cranelift JIT） |
| sharkdp/bat | bat（0.26.1：语法高亮 cat，vendor 源码纯 Rust 静态链入，fancy-regex 后端，OWN_ARGV 短名 argv[0] 分发） |
| rust-parallel | parallel（v1.9.1，tokio 并行执行器，GNU parallel 风格接口；短名 argv[0] 分发） |
| onefetch | onefetch（v3.0.0，git 仓库信息面板：语言统计（tokei）/依赖/作者/churn/许可证识别，gix 纯 Rust git 栈；短名 argv[0] 分发，vendor 树自带 ascii/image/manifest 三个 path 子 crate） |
| tar-rs · eza · wget-rs | tar（自研 GNU 兼容 CLI 壳）、eza/tree、wget |
| openssl-app + openssl-src | openssl CLI（vcpkg 3.6.4 静态库 + 锁版本源码，仅 Windows） |
| putty-telnet | telnet（PuTTY 源码内嵌 + C 层 GNU 参数解析，仅 Windows） |
| jq-app | jq（jqlang/jq 1.8.2 + 捆绑 oniguruma 6.9.10，vendor 源码 cc 现场编译 FFI 直调 umain，仅 Windows；vendor 树含本地修补清单，见 `src-tauri/vendor/jq/README.md`） |
| bc-app | bc（gavinhoward/bc 7.1.0，vendor 源码 cc 现场编译 FFI 直调改名 main，上游自带官方 MSVC 工程零修补，仅 Windows） |
| yq + fzf（Go） | 合并为单一 `veloterm_goffi.dll`（yq v4.54.1 + fzf 0.74.5：源码内 vendor + `vendor/go.work` 跨模块聚合、运行时按符号动态导入 FFI，仅 Windows；GOAMD64=v3 以 AVX2 为基线、单次 CLI 关闭常规 GC；Go 官方不支持 MSVC 链接 c-archive，DLL 是 extern 链接的唯一形态；fzf 是交互式模糊查找器，渲染直接落在 veloterm 终端上） |
| libqalculate（C++） | qalc（5.13.1：源码内 vendor + MSYS2 MinGW64 构建 + `qalcffi.dll` 动态导入 FFI，仅 Windows；上游无 MSVC 工程且官方 Windows 版即 MinGW 构建，依赖全静态打入、定义 XML 编进二进制） |
| nmap 三件套（C/C++） | nmap 7.992（源码内 vendor，裁掉 zenmap GUI）+ MSVC x64 构建 + `nmapffi`/`ncatffi`/`npingffi.dll` 动态导入 FFI，仅 Windows：**nmap**（扫描器）、**ncat**（netcat 替代）、**nping**（报文探测）同属 Nmap 项目、共享 nbase/nsock/OpenSSL 依赖，由 `veloterm-win/CMakeLists.txt` 一次 CMake 构建出三个 DLL——走官方 MSVC 路径：直接链 Npcap SDK 的 wpcap.lib/packet.lib + 原生 `/DELAYLOAD` 延迟加载，不编译 bundled libpcap；NSE 数据文件树随包放安装根 `nmap-data/`、ncat 的 `ca-bundle.crt` 随包放安装根；未装 Npcap 时三命令均降级（nmap 退 connect 扫描）；NPSL 许可义务见 `src-tauri/vendor/nmap/README.md` |
| zoxide | zoxide（0.10.0：ajeetdsouza/zoxide 纯 Rust 源码 vendor 静态链入，lib.rs 可注入入口 eza 同型，仅 Windows 清单；数据库落在 `%LOCALAPPDATA%\zoxide`，上游无 cmd.exe 钩子，`zoxide init powershell` 等可用） |
| dog | dog（ogham/dog 0.2.0-pre @ master tip 721440b：命令行 DNS 客户端（dig 替代），纯 Rust 源码 vendor 静态链入（自带 dns / dns-transport 两个 path 子 crate），lib.rs 可注入入口 eza/zoxide 同型，仅 Windows 清单；TLS/DoT/DoH 走 native-tls（Windows schannel），系统默认名字服务器经 ipconfig crate 探测） |
| vim | vim（9.2.1202：官方 `VIMDLL=yes` MSVC nmake 形态，源码 vendor **零修补**，产出 `vim64.dll` 运行时加载 FFI 直调 VimMain，仅 Windows；运行文件树随包放 `vim-runtime/`，控制台/ GUI 形态由宿主进程 PE subsystem 自动选为控制台 vim；属 OWN_ARGV 家族，仅硬链接短名 `vim` 可用，详见 `src-tauri/vendor/vim/README.md`） |
| 自研 | which、ps、top（sysinfo + crossterm） |

版本锁定与升级流程见 `src-tauri/vendor/openssl-src/README.md`。

## 打包与发布

正式安装包由 GitHub Actions 出（`.github/workflows/publish.yml`）：**推版本 tag 触发**（`v1.0.1` 或 `1.0.1` 形态；release 分支常规推送不出包）。矩阵四腿：Windows x64（windows-latest，NSIS 安装包）+ Windows ARM64（windows-11-arm，工具链全套同构：MSYS2 CLANGARM64 / vcpkg arm64-windows-static / Npcap SDK 自带 Lib/ARM64）+ macOS（M 芯片 macos-26 出 aarch64 dmg、Intel 芯片 macos-26-intel 出 x86_64 dmg，各自原生 runner；无签名证书，首次打开需右键绕过 Gatekeeper）。产物发布为 Release（tag 用 GitHub 通用的 `v<version>` 形态，如 `v1.0.3`；触发用的版本 tag 可带或不带 v 前缀）。vcpkg 依赖（OpenSSL 静态库）走 GitHub Packages NuGet 二进制缓存，首次冷编译后续秒级恢复。

主二进制名为 `VeloTerm.exe`（`mainBinaryName` 配置），任务管理器与 `ps` 可按 `VeloTerm` 检索。

macOS 本地打包：`pnpm veloterm:build`，产物在 `src-tauri/target/release/bundle/`。

## 仓库结构

| 目录 | 职责 |
| --- | --- |
| `src/` | React 前端（AppShell 页面框架 + 各功能模块） |
| `src/components/terminal/` | 终端屏、宫格容器、会话卡（xterm.js + WebGL）、广播栏 |
| `src/components/files/` | SFTP 双栏文件管理、传输队列 |
| `src/components/editor/` | Monaco 编辑器宿主、标签栏 |
| `src/components/hosts/` | 主机库、分组、主机 / 分组编辑对话框 |
| `src/components/commands/` | 命令库、命令面板、命令编辑 |
| `src/services/` | 前端服务层：SSH 生命周期、SFTP、传输队列、命令存储 |
| `src/i18n/locales/` | 中英文案（zh-CN / en-US，结构必须一致） |
| `src-tauri/` | Rust 后端（workspace 根） |
| `src-tauri/src/` | Tauri 主程序：terminal / sftp / commands / db（SQLCipher）等模块 |
| `src-tauri/crates/` | tools-catalog（命令清单）与 coreutils（工具链二进制） |
| `src-tauri/vendor/` | 全部工具链上游源码（锁定版本，见各目录 README） |
| `scripts/` | build-tools（coreutils 构建脚本）、sync-version（版本号同步） |
| `docs/` | Linux 命令行参考手册（按文件 / 文本 / 进程 / 网络 / 包管理分类） |

数据全部落在本机 SQLCipher 加密数据库 `veloterm.db`（应用数据目录），含主机凭据、命令库、编辑器草稿与面板状态。

## 协作规约

AI 协作与工程硬性规约（文件写入规范、验证门禁、平台约束、架构不变量）见 [AGENTS.md](AGENTS.md)。
