//! 生产环境命令安全分析引擎（Safety Guard）。
//!
//! 基于 `tree-sitter-bash` 进行 AST 语法分析，能够精准区分真实命令节点与
//! 字符串字面量 / 注释（彻底杜绝 `echo "rm -rf /"` 等字符串误报）。
//! 支持穿透 `sudo`, `nohup`, `env`, `time`, `doas`, `builtin`, `exec` 等命令包装，
//! 并支持递归分析 `bash -c "..."` / `sh -c "..."` 内嵌脚本。

use serde::{Deserialize, Serialize};
use tree_sitter::{Node, Parser};

/// 危险等级
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DangerLevel {
    Safe,
    Warning,
    High,
    Critical,
}

impl DangerLevel {
    pub fn severity_score(&self) -> u8 {
        match self {
            DangerLevel::Safe => 0,
            DangerLevel::Warning => 1,
            DangerLevel::High => 2,
            DangerLevel::Critical => 3,
        }
    }
}

/// 安全分析结果
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafetyInspectResult {
    pub level: DangerLevel,
    pub matched_rule: Option<String>,
    pub rule_title: Option<String>,
    pub explanation: Option<String>,
    pub offending_command: Option<String>,
    pub require_verification_code: bool,
}

impl SafetyInspectResult {
    pub fn safe() -> Self {
        Self {
            level: DangerLevel::Safe,
            matched_rule: None,
            rule_title: None,
            explanation: None,
            offending_command: None,
            require_verification_code: false,
        }
    }
}

/// 解析后的扁平命令结构
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCommand {
    /// 真正的可执行命令名（已穿透 sudo/nohup，已归一转义与引号拼接）
    pub name: String,
    /// 参数列表（已去除包装选项）
    pub args: Vec<String>,
    /// 原始命令文本切片
    pub raw_text: String,
    /// 穿透链经过 xargs（`find | xargs rm`：目标来自管道输入，批量删除）
    pub via_xargs: bool,
}

/// 检查整段脚本/命令行的安全性。
/// 仅当 `host_env` 为 `"prod"` 或 `"staging"` 时做高危阻断；非生产环境直接返回 Safe。
/// `is_clean`: 若为 true（来自 OSC 133 语义化坐标精准切片），跳过 Prompt 剥离与滑动探测，直飞 AST 语法树。
#[tauri::command]
pub fn inspect_command_safety(
    command: String,
    host_env: String,
    is_clean: Option<bool>,
) -> SafetyInspectResult {
    // 仅在预发或生产环境启用强拦截；dev/test 直接放行
    let is_production_like = matches!(host_env.trim().to_lowercase().as_str(), "prod" | "production" | "staging");
    if !is_production_like {
        return SafetyInspectResult::safe();
    }

    analyze_command_safety_ext(&command, is_clean.unwrap_or(false))
}

/// 纯文本安全分析核心函数
pub fn analyze_command_safety(script: &str) -> SafetyInspectResult {
    analyze_command_safety_ext(script, false)
}

/// 纯文本安全分析扩展函数，支持 `is_clean` 标志位
pub fn analyze_command_safety_ext(script: &str, is_clean: bool) -> SafetyInspectResult {
    let trimmed = script.trim();
    if trimmed.is_empty() {
        return SafetyInspectResult::safe();
    }

    // 0. 特殊快速检测：
    // - 注释行直接放行（在 Bash 语法中整行注释不执行任何指令）
    if trimmed.starts_with('#') {
        return SafetyInspectResult::safe();
    }

    // - Fork 炸弹（AST 解析可能会将其拆解为函数，直接文本模式最稳妥）
    if trimmed.contains(":(){ :|:& };:") || trimmed.contains(":(){:|:&};:") {
        return SafetyInspectResult {
            level: DangerLevel::Critical,
            matched_rule: Some("fork-bomb".to_string()),
            rule_title: Some("Fork 炸弹".to_string()),
            explanation: Some("试图耗尽系统进程表导致操作系统死机崩溃".to_string()),
            offending_command: Some(":(){ :|:& };:".to_string()),
            require_verification_code: true,
        };
    }

    // 1. 若来自 OSC 133 语义化精准切片，已被终端坐标完全隔离为纯净命令行，
    // 不需要走 strip_shell_prompt，直接进入 AST。**注意**：滑动兜底对两条
    // 链路一视同仁——精确切片只保证文本干净，不保证 AST 命令名解析完备
    // （env VAR=1、转义名等穿透失败场景同样存在；历史上 clean 路径跳过
    // 兜底后 `env VAR=1 rm -rf /` 在此模式漏判）。
    if is_clean {
        let ast_res = inspect_ast(trimmed);
        if ast_res.level != DangerLevel::Safe {
            return ast_res;
        }
        if let Some(candidate_res) = scan_ast_candidates(trimmed) {
            return candidate_res;
        }
        return SafetyInspectResult::safe();
    }

    // 2. 未配置 OSC 133 时的 Fallback 链路：
    // 启发式剥离 Shell Prompt 提示符（消除 # 注释误判及 $ / % 语法解析异常）
    let cleaned = strip_shell_prompt(trimmed);

    // 将清洗后的命令构建 AST 并进行规则评估
    let ast_res = inspect_ast(cleaned);
    if ast_res.level != DangerLevel::Safe {
        return ast_res;
    }

    // 3. 方案 3：全量 AST 候选段滑动探测（Sliding Window Scanner）兜底
    // 应对未识别的奇异自定义主题（如零标点 "my-custom-prompt rm -rf /"）
    if let Some(candidate_res) = scan_ast_candidates(trimmed) {
        return candidate_res;
    }

    SafetyInspectResult::safe()
}

/// 剥离终端 Shell Prompt 提示符前缀。
/// 包含传统 Unix 符号（#、$、%、>）与现代主题终止符（❯、➜、»、λ、▶、→、›、⚡ 等），
/// 结合引号扫描保护，确保不会误伤字符串内部的字符（如 echo "hello # world"）。
pub fn strip_shell_prompt(line: &str) -> &str {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return "";
    }

    let bytes = trimmed.as_bytes();
    let len = bytes.len();

    // 引号状态扫描：单引号、双引号、反引号内部不作为提示符切分点
    let mut in_single = false;
    let mut in_double = false;
    let mut in_backtick = false;
    let mut in_quote = vec![false; len];

    let mut prev_byte = 0u8;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'"' && !in_single && prev_byte != b'\\' {
            in_double = !in_double;
        } else if b == b'\'' && !in_double {
            in_single = !in_single;
        } else if b == b'`' && !in_single && prev_byte != b'\\' {
            in_backtick = !in_backtick;
        }
        if let Some(slot) = in_quote.get_mut(i) {
            *slot = in_single || in_double || in_backtick;
        }
        prev_byte = b;
    }

    // 从后往前逆向寻找最近的有效 Prompt 终止符
    for (byte_idx, ch) in trimmed.char_indices().rev() {
        if in_quote.get(byte_idx).copied().unwrap_or(false) {
            continue;
        }
        // 如果是 '#' 且位于行首，这是以 # 开头的纯注释而非提示符终止符
        if ch == '#' && byte_idx == 0 {
            continue;
        }
        if is_prompt_terminator(ch) {
            let next_idx = byte_idx + ch.len_utf8();
            // 终止符后面通常必须跟着空白字符
            if bytes.get(next_idx).is_some_and(|b| b.is_ascii_whitespace())
                && let Some(candidate) = trimmed.get(next_idx..)
            {
                let cleaned = candidate.trim_start();
                if !cleaned.is_empty() {
                    return cleaned;
                }
            }
        }
    }

    // 辅助规则：识别 "): "、"]: "
    if let Some(pos) = trimmed.rfind("]: ")
        && !in_quote.get(pos).copied().unwrap_or(false)
        && let Some(candidate) = trimmed.get(pos + 3..)
    {
        return candidate.trim_start();
    }
    if let Some(pos) = trimmed.rfind("): ")
        && !in_quote.get(pos).copied().unwrap_or(false)
        && let Some(candidate) = trimmed.get(pos + 3..)
    {
        return candidate.trim_start();
    }

    trimmed
}

#[inline(always)]
fn is_prompt_terminator(ch: char) -> bool {
    matches!(
        ch,
        '#' | '$' | '%' | '>' | '❯' | '➜' | '»' | 'λ' | '▶' | '→' | '›' | '﹥' | '⚡' | '✗' | '✔' | '✓' | '✘'
    )
}

// thread_local 复用 Parser（三处解析点每次新建实例的开销虽小，但高频
// 回车场景下没必要重复构建；Tree 独立于 Parser，重入解析安全）
thread_local! {
    static BASH_PARSER: std::cell::RefCell<Parser> = std::cell::RefCell::new({
        let mut p = Parser::new();
        let _ = p.set_language(&tree_sitter_bash::LANGUAGE.into());
        p
    });
}

fn parse_bash(src: &str) -> Option<tree_sitter::Tree> {
    BASH_PARSER.with(|cell| {
        let mut parser = cell.borrow_mut();
        if parser.language().is_none()
            && parser.set_language(&tree_sitter_bash::LANGUAGE.into()).is_err()
        {
            return None;
        }
        parser.parse(src, None)
    })
}

/// 解析指定脚本并在 AST 语法树上评估危险规则
fn inspect_ast(script: &str) -> SafetyInspectResult {
    let Some(tree) = parse_bash(script) else {
        return SafetyInspectResult::safe();
    };

    let source = script.as_bytes();
    let root = tree.root_node();

    // 收集所有处于调用位置的可执行命令
    let mut commands = Vec::new();
    collect_commands(root, source, &mut commands);

    // 逐个命令评估规则，保留最高危险级别
    let mut highest_result = SafetyInspectResult::safe();

    for cmd in commands {
        if let Some(res) = evaluate_command(&cmd)
            && res.level.severity_score() > highest_result.level.severity_score()
        {
            highest_result = res;
            if highest_result.level == DangerLevel::Critical {
                break;
            }
        }
    }

    highest_result
}

const SENSITIVE_COMMAND_TRIGGERS: &[&str] = &[
    "rm", "sudo", "mkfs", "fdisk", "parted", "sfdisk", "dd",
    "reboot", "shutdown", "poweroff", "halt", "init", "kill",
    "redis-cli", "iptables", "ufw", "systemctl", "chmod", "chown",
];

/// 方案 3：全量 AST 候选段滑动探测
fn scan_ast_candidates(script: &str) -> Option<SafetyInspectResult> {
    let tree = parse_bash(script)?;
    let root = tree.root_node();

    for trigger in SENSITIVE_COMMAND_TRIGGERS {
        let mut search_from = 0;
        while let Some(rel_idx) = script.get(search_from..).and_then(|s| s.find(trigger)) {
            let offset = search_from + rel_idx;
            search_from = offset + trigger.len();

            // 检查该敏感词是否是独立词法边界
            let is_start_boundary = offset == 0
                || script
                    .as_bytes()
                    .get(offset.saturating_sub(1))
                    .is_some_and(|&b| b.is_ascii_whitespace() || b == b';' || b == b'&' || b == b'|' || b == b'>' || b == b'#' || b == b'$');
            let next_offset = offset + trigger.len();
            let is_end_boundary = next_offset >= script.len()
                || script
                    .as_bytes()
                    .get(next_offset)
                    .is_some_and(|&b| b.is_ascii_whitespace() || b == b';' || b == b'&' || b == b'|');

            if !is_start_boundary || !is_end_boundary {
                continue;
            }

            // 检查该 offset 是否处于字符串字面量 (string / raw_string) 或注释 (comment) 内
            if is_offset_in_string_or_comment(root, offset) {
                continue;
            }

            // 提取从 offset 开始的候选切片
            if let Some(candidate) = script.get(offset..) {
                let trimmed_candidate = candidate.trim();
                if trimmed_candidate != script.trim()
                    && let Some(c_tree) = parse_bash(trimmed_candidate)
                {
                    let mut c_commands = Vec::new();
                    collect_commands(c_tree.root_node(), trimmed_candidate.as_bytes(), &mut c_commands);
                    for cmd in c_commands {
                        if let Some(res) = evaluate_command(&cmd)
                            && res.level != DangerLevel::Safe
                        {
                            return Some(res);
                        }
                    }
                }
            }
        }
    }

    None
}

/// 检查给定字节偏移量在语法树中是否位于字符串字面量或注释内部
fn is_offset_in_string_or_comment(node: Node, offset: usize) -> bool {
    let start = node.start_byte();
    let end = node.end_byte();

    if offset < start || offset >= end {
        return false;
    }

    let kind = node.kind();
    if kind == "string" || kind == "raw_string" || kind == "comment" {
        return true;
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if is_offset_in_string_or_comment(child, offset) {
            return true;
        }
    }

    false
}

/// 规范化命令名：剥离转义反斜杠（`\rm` → `rm`）与相邻引号拼接
/// （`r''m` / `r""m` / `r'm'` → `rm`）。这些写法在 Bash 中执行的是同一
/// 命令（`\rm` 是绕过 alias 的常见日常写法），静态匹配前必须归一。
fn normalize_command_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut chars = name.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                // 丢弃反斜杠，保留被转义字符的字面值（转义的引号同样保留）
                if let Some(next) = chars.next() {
                    out.push(next);
                }
            }
            '\'' | '"' => {
                let quote = c;
                for c2 in chars.by_ref() {
                    if c2 == quote {
                        break;
                    }
                    out.push(c2);
                }
            }
            _ => out.push(c),
        }
    }
    out
}

/// 是否为环境变量赋值形态（KEY=VAL，KEY 为合法标识符）。
/// `env VAR=1 rm ...` / `sudo VAR=1 cmd` 中这类 token 属于包装层参数，
/// 穿透时需跳过而非当成真实命令。
#[inline(always)]
fn is_env_assignment(s: &str) -> bool {
    let Some(eq) = s.find('=') else {
        return false;
    };
    eq > 0 && s[..eq].chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// 从 shell 参数列表提取 `-c` 内嵌脚本（兼容 `bash -lc` / `sh -ec` 等组合短选项与 `--command`）
fn shell_script_arg(args: &[String]) -> Option<&str> {
    for (i, a) in args.iter().enumerate() {
        if a == "--" {
            break;
        }
        if a == "-c" || a == "--command" {
            return args.get(i + 1).map(|s| s.as_str());
        }
        if a.starts_with('-') && !a.starts_with("--") && a[1..].contains('c') {
            return args.get(i + 1).map(|s| s.as_str());
        }
    }
    None
}

/// 管道中的解码器命令识别（base64 -d / xxd -r / gzip -d 等）
fn is_decoder_command(cmd: &ParsedCommand) -> bool {
    let name = normalize_command_name(&cmd.name).to_lowercase();
    let base = name.rsplit('/').next().unwrap_or(&name);
    let args = &cmd.args;
    let has_short = |flag_chars: &str| {
        args.iter().any(|a| {
            a.starts_with('-')
                && !a.starts_with("--")
                && a[1..].chars().any(|c| flag_chars.contains(c))
        })
    };
    match base {
        "base64" => {
            args.iter().any(|a| a == "--decode")
                || has_short("dD")
        }
        "xxd" => args.iter().any(|a| a == "-revert") || has_short("r"),
        "gzip" => {
            args.iter().any(|a| a == "--decompress" || a == "--uncompress")
                || has_short("d")
        }
        "gunzip" | "zcat" | "bzcat" | "xzcat" | "bunzip2" | "unxz" | "unlzma" => true,
        "bzip2" | "xz" | "lzma" => {
            args.iter().any(|a| a == "--decompress") || has_short("d")
        }
        "openssl" => {
            args.first().map(|s| s.as_str()) == Some("enc")
                && args.iter().any(|a| a == "-d" || a == "--decrypt")
        }
        _ => false,
    }
}

/// 递归收集 AST 中的所有真实 command 节点
fn collect_commands(node: Node, source: &[u8], out: &mut Vec<ParsedCommand>) {
    if node.kind() == "command" {
        if let Some(parsed) = parse_command_node(node, source) {
            // 嵌套脚本递归：bash/sh/zsh -c（含 -lc 等组合短选项）、eval、watch
            let nested_script: Option<String> = if matches!(
                parsed.name.as_str(),
                "bash" | "sh" | "zsh" | "dash" | "ksh" | "ash"
            ) {
                shell_script_arg(&parsed.args).map(|s| s.to_string())
            } else if parsed.name == "eval" || parsed.name == "watch" {
                if parsed.args.is_empty() {
                    None
                } else {
                    Some(parsed.args.join(" "))
                }
            } else {
                None
            };
            if let Some(nested_script) = nested_script {
                let mut sub_commands = Vec::new();
                if let Some(sub_tree) = parse_bash(&nested_script) {
                    collect_commands(sub_tree.root_node(), nested_script.as_bytes(), &mut sub_commands);
                }
                out.extend(sub_commands);
            }

            out.push(parsed);
        }
        return;
    }

    // 管道结构检测：网络拉取器直接管道进裸 shell（curl/wget ... | sh），
    // 以及解码器管道进裸 shell（base64 -d / xxd -r / gzip -d ... | sh）。
    // 只认明确高风险来源——echo hi | sh 不误报；普通各段命令由下方递归照常收集
    if node.kind() == "pipeline" {
        let mut cursor = node.walk();
        let cmd_children: Vec<Node> = node
            .children(&mut cursor)
            .filter(|c| c.kind() == "command")
            .collect();
        if cmd_children.len() >= 2
            && let (Some(first), Some(last)) = (cmd_children.first(), cmd_children.last())
            && let (Some(f), Some(l)) = (parse_command_node(*first, source), parse_command_node(*last, source))
        {
            let last_name = normalize_command_name(&l.name);
            let is_bare_shell = matches!(
                last_name.as_str(),
                "sh" | "bash" | "zsh" | "dash" | "ksh" | "ash"
            ) && l.args.is_empty();
            let is_fetcher = matches!(
                normalize_command_name(&f.name).to_lowercase().as_str(),
                "curl" | "wget" | "aria2c" | "axel" | "lwp-download" | "youtube-dl"
            );
            if is_bare_shell && is_fetcher {
                out.push(ParsedCommand {
                    name: "__pipe_remote_shell__".to_string(),
                    args: Vec::new(),
                    raw_text: node.utf8_text(source).unwrap_or_default().to_string(),
                    via_xargs: false,
                });
            } else if is_bare_shell {
                let has_decoder = cmd_children
                    .iter()
                    .take(cmd_children.len().saturating_sub(1))
                    .filter_map(|c| parse_command_node(*c, source))
                    .any(|p| is_decoder_command(&p));
                if has_decoder {
                    out.push(ParsedCommand {
                        name: "__pipe_decoded_shell__".to_string(),
                        args: Vec::new(),
                        raw_text: node.utf8_text(source).unwrap_or_default().to_string(),
                        via_xargs: false,
                    });
                }
            }
        }
    }

    // 递归子节点
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_commands(child, source, out);
    }
}

/// 解析单个 command 节点，穿透 sudo / nohup / env 等包装
fn parse_command_node(node: Node, source: &[u8]) -> Option<ParsedCommand> {
    let raw_text = node.utf8_text(source).ok()?.to_string();

    let mut words = Vec::new();
    let mut cursor = node.walk();

    for child in node.children(&mut cursor) {
        let kind = child.kind();
        // 排除重定向、注释、变量赋值前缀（VAR=1 cmd 中的 VAR=1 是环境注入
        // 而非命令，不跳过会把穿透链断在 "var=1" 上）等非参数节点
        if kind.contains("redirect") || kind == "comment" || kind == "variable_assignment" {
            continue;
        }
        if let Ok(text) = child.utf8_text(source) {
            let clean = strip_quotes(text);
            if !clean.is_empty() {
                words.push(clean);
            }
        }
    }

    if words.is_empty() {
        return None;
    }

    // 穿透包装命令（如 sudo -u root nohup ...）
    let mut idx = 0;
    let mut via_xargs = false;
    while idx < words.len() {
        let Some(w) = words.get(idx) else { break };
        let base_name = normalize_command_name(w.rsplit('/').next().unwrap_or(w));

        if base_name == "xargs" {
            via_xargs = true;
        }

        // eval / watch 的剩余参数本身就是一段脚本：保留包装名，交由
        // collect_commands 做嵌套 AST 递归（引号包裹的整段脚本也能命中）
        if base_name == "eval" {
            let args = words.get(idx + 1..).map(|s| s.to_vec()).unwrap_or_default();
            return Some(ParsedCommand {
                name: "eval".to_string(),
                args,
                raw_text,
                via_xargs,
            });
        }
        if base_name == "watch" {
            let args = match skip_wrapper_options("watch", &words, idx + 1) {
                Some(n) => words.get(n..).map(|s| s.to_vec()).unwrap_or_default(),
                None => Vec::new(),
            };
            return Some(ParsedCommand {
                name: "watch".to_string(),
                args,
                raw_text,
                via_xargs,
            });
        }

        if !is_wrapper_command(&base_name) {
            break;
        }
        match skip_wrapper_options(&base_name, &words, idx + 1) {
            Some(next_idx) if next_idx > idx => idx = next_idx,
            _ => {
                // 包装命令未指向可执行命令（如 `command -v rm` / 裸 `busybox`）：
                // 以包装命令本身结束，避免把参数误当作真实命令判定
                let args = words.get(idx + 1..).map(|s| s.to_vec()).unwrap_or_default();
                return Some(ParsedCommand {
                    name: base_name,
                    args,
                    raw_text,
                    via_xargs,
                });
            }
        }
    }

    let real_command = normalize_command_name(words.get(idx)?);
    let args = words.get(idx + 1..).map(|s| s.to_vec()).unwrap_or_default();

    Some(ParsedCommand {
        name: real_command,
        args,
        raw_text,
        via_xargs,
    })
}

#[inline]
fn strip_quotes(s: &str) -> String {
    let trimmed = s.trim();
    if ((trimmed.starts_with('"') && trimmed.ends_with('"'))
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
        && trimmed.len() >= 2
        && let Some(inner) = trimmed.get(1..trimmed.len().saturating_sub(1))
    {
        return inner.to_string();
    }
    trimmed.to_string()
}

/// dd 的 `of="..."` 形态：引号包在 `=` 之后，整体 strip_quotes 不会生效，
/// 需单独剥离值部分引号（`of="/dev/sda"` → `of=/dev/sda`）
fn normalize_dd_arg(arg: &str) -> String {
    if let Some(rest) = arg.strip_prefix("of=") {
        let cleaned = strip_quotes(rest.trim());
        let cleaned = cleaned.trim_matches('"').trim_matches('\'');
        return format!("of={cleaned}");
    }
    arg.to_string()
}

#[inline(always)]
fn is_wrapper_command(cmd: &str) -> bool {
    matches!(
        cmd,
        "sudo"
            | "doas"
            | "nohup"
            | "env"
            | "time"
            | "builtin"
            | "exec"
            | "xargs"
            | "command"
            | "timeout"
            | "nice"
            | "busybox"
            | "setsid"
            | "stdbuf"
    )
}

/// 包装命令的选项是否需要一个独立取值（短选项字符 / 长选项名）
fn wrapper_option_takes_value(wrapper: &str, short: Option<char>, long: Option<&str>) -> bool {
    if let Some(ch) = short {
        return match wrapper {
            "sudo" | "doas" => matches!(
                ch,
                'u' | 'g' | 'p' | 'C' | 'D' | 'R' | 'T' | 'U' | 'r' | 't'
            ),
            "env" => matches!(ch, 'u' | 'C' | 'S'),
            "timeout" => matches!(ch, 's' | 'k'),
            "nice" => matches!(ch, 'n'),
            "stdbuf" => matches!(ch, 'i' | 'o' | 'e'),
            "watch" => matches!(ch, 'n'),
            "xargs" => matches!(ch, 'I' | 'L' | 'n' | 'P' | 's' | 'd' | 'E' | 'a'),
            "exec" => matches!(ch, 'a'),
            _ => false,
        };
    }
    let name = long.unwrap_or("");
    match wrapper {
        "sudo" | "doas" => matches!(
            name,
            "user"
                | "group"
                | "host"
                | "prompt"
                | "close-from"
                | "chdir"
                | "chroot"
                | "login-class"
                | "other-user"
                | "role"
                | "type"
                | "command-timeout"
        ),
        "env" => matches!(
            name,
            "unset"
                | "chdir"
                | "split-string"
                | "block-signal"
                | "default-signal"
                | "ignore-signal"
        ),
        "timeout" => matches!(name, "signal" | "kill-after"),
        "nice" => matches!(name, "adjustment"),
        "stdbuf" => matches!(name, "input" | "output" | "error"),
        "watch" => matches!(name, "interval"),
        "xargs" => matches!(
            name,
            "arg-file"
                | "delimiter"
                | "eof"
                | "replace"
                | "max-lines"
                | "max-args"
                | "max-procs"
                | "max-chars"
                | "process-slot-var"
        ),
        _ => false,
    }
}

/// 跳过包装命令的选项 / 环境变量赋值 / 包装专属位置参数，返回真实命令的下标；
/// 返回 None 表示该包装不执行后续命令（如 `command -v` 仅查询、`timeout` 缺时长）。
fn skip_wrapper_options(wrapper: &str, words: &[String], mut idx: usize) -> Option<usize> {
    while let Some(w) = words.get(idx) {
        if is_env_assignment(w)
            && matches!(
                wrapper,
                "sudo"
                    | "doas"
                    | "env"
                    | "nohup"
                    | "time"
                    | "setsid"
                    | "stdbuf"
                    | "command"
                    | "busybox"
                    | "exec"
                    | "builtin"
            )
        {
            idx += 1;
            continue;
        }
        if !w.starts_with('-') || w == "-" {
            break;
        }
        if w == "--" {
            idx += 1;
            break;
        }
        // command -v/-V：仅查询命令路径，不执行
        if wrapper == "command" && (w == "-v" || w == "-V") {
            return None;
        }

        if let Some(rest) = w.strip_prefix("--") {
            let (name, has_value) = match rest.split_once('=') {
                Some((n, _)) => (n, true),
                None => (rest, false),
            };
            idx += 1;
            if !has_value && wrapper_option_takes_value(wrapper, None, Some(name)) {
                idx += 1;
            }
            continue;
        }

        // 短选项（可能聚合，如 -rf / -sSIG / -n10）：找到带值选项后消费其值
        let chars: Vec<char> = w[1..].chars().collect();
        let mut consumes_next = false;
        for (pos, ch) in chars.iter().enumerate() {
            if wrapper_option_takes_value(wrapper, Some(*ch), None) {
                if pos + 1 >= chars.len() {
                    consumes_next = true;
                }
                break;
            }
        }
        idx += 1;
        if consumes_next {
            idx += 1;
        }
    }

    // 包装专属位置参数（位于真实命令之前）
    match wrapper {
        // timeout [OPTION] DURATION COMMAND ...
        "timeout" => match words.get(idx) {
            Some(d) if !d.starts_with('-') => idx += 1,
            _ => return None,
        },
        // busybox [OPTION] COMMAND：后面必须有 applet 名（由下方统一越界检查）
        "busybox" => {}
        _ => {}
    }

    if idx >= words.len() {
        return None;
    }
    Some(idx)
}

/// 对单个命令和参数列表做规则判定
fn evaluate_command(cmd: &ParsedCommand) -> Option<SafetyInspectResult> {
    let name = cmd.name.rsplit('/').next().unwrap_or(&cmd.name).to_lowercase();
    let args = &cmd.args;

    // 1. rm 命令判定
    if name == "rm" {
        let has_recursive = args.iter().any(|a| {
            a.starts_with('-') && !a.starts_with("--") && (a.contains('r') || a.contains('R'))
        }) || args.iter().any(|a| a == "--recursive");

        let targets: Vec<&str> = args.iter().filter(|a| !a.starts_with('-')).map(|s| s.as_str()).collect();

        if has_recursive {
            for target in &targets {
                let t = target.trim();
                // 危险根目标
                if t == "/" || t == "/*" || t == "/." || t == "~" || t == "~/" || t == "$HOME" || t == "./*" {
                    return Some(SafetyInspectResult {
                        level: DangerLevel::Critical,
                        matched_rule: Some("rm-root".to_string()),
                        rule_title: Some("根目录或全盘递归删除".to_string()),
                        explanation: Some(format!("尝试递归删除危险路径 '{}'，将导致操作系统或主目录彻底损毁", t)),
                        offending_command: Some(cmd.raw_text.clone()),
                        require_verification_code: true,
                    });
                }
            }

            // 普通递归删除（不是根目录，但也带 -r）-> Warning
            if !targets.is_empty() {
                return Some(SafetyInspectResult {
                    level: DangerLevel::Warning,
                    matched_rule: Some("rm-recursive".to_string()),
                    rule_title: Some("递归删除目录".to_string()),
                    explanation: Some(format!("递归删除目标 '{}'，操作不可逆，请核对目标路径", targets.join(", "))),
                    offending_command: Some(cmd.raw_text.clone()),
                    require_verification_code: false,
                });
            }
        }
    }

    // 1.5 xargs 批量删除：`find /data | xargs rm -rf`——穿透后无目标参数，
    // 实际删除对象来自管道输入，毁灭性与 rm -rf 相当
    if cmd.via_xargs && name == "rm" {
        return Some(SafetyInspectResult {
            level: DangerLevel::Warning,
            matched_rule: Some("xargs-rm".to_string()),
            rule_title: Some("xargs 批量删除".to_string()),
            explanation: Some("删除目标来自管道输入（如 find | xargs rm），实际影响范围不可静态估量，请确认上游列表".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    // 1.6 find 批量删除：find ... -delete / find ... -exec rm ...（等价级联删除）
    if name == "find" {
        let has_delete = args.iter().any(|a| a == "-delete");
        let exec_rm = args.iter().enumerate().any(|(i, a)| {
            matches!(a.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir")
                && args.get(i + 1).is_some_and(|c| {
                    let base = c.rsplit('/').next().unwrap_or(c);
                    normalize_command_name(base) == "rm"
                })
        });
        if has_delete || exec_rm {
            // find 的目标路径：首个表达式（以 - / ( / ! 开头）之前的非选项 token
            let targets: Vec<&str> = args
                .iter()
                .take_while(|a| !a.starts_with('-') && !a.starts_with('(') && !a.starts_with('!'))
                .map(|s| s.as_str())
                .collect();
            let root_target = targets
                .iter()
                .any(|t| matches!(t.trim(), "/" | "/*" | "/." | "~" | "~/" | "$HOME"));
            if root_target {
                return Some(SafetyInspectResult {
                    level: DangerLevel::Critical,
                    matched_rule: Some("find-root-delete".to_string()),
                    rule_title: Some("find 根目录批量删除".to_string()),
                    explanation: Some("find 从根目录/主目录批量删除（-delete 或 -exec rm），将导致系统或主目录彻底损毁".to_string()),
                    offending_command: Some(cmd.raw_text.clone()),
                    require_verification_code: true,
                });
            }
            return Some(SafetyInspectResult {
                level: DangerLevel::Warning,
                matched_rule: Some("find-delete".to_string()),
                rule_title: Some("find 批量删除文件".to_string()),
                explanation: Some("find 使用 -delete 或 -exec rm 批量删除匹配文件，影响范围可能很大，请核对路径与匹配条件".to_string()),
                offending_command: Some(cmd.raw_text.clone()),
                require_verification_code: false,
            });
        }
    }

    // 2. 磁盘底层格式化与写入：mkfs.*, mke2fs, fdisk, parted, wipefs, blkdiscard,
    //    shred（仅块设备目标；shred 普通文件是安全删除属正常操作）, dd of=/dev/*
    if name.starts_with("mkfs")
        || matches!(name.as_str(), "mke2fs" | "fdisk" | "parted" | "sfdisk" | "wipefs" | "blkdiscard")
        || (name == "shred" && args.iter().any(|a| a.starts_with("/dev/")))
    {
        return Some(SafetyInspectResult {
            level: DangerLevel::Critical,
            matched_rule: Some("disk-format".to_string()),
            rule_title: Some("底层磁盘操作与格式化".to_string()),
            explanation: Some(format!("执行磁盘格式化/擦除工具 '{}'，可能破坏分区表并造成全盘数据丢失", name)),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: true,
        });
    }

    if name == "dd" {
        for arg in args {
            let normalized = normalize_dd_arg(arg);
            if let Some(dev) = normalized.strip_prefix("of=/dev/")
                && (dev.starts_with("sd")
                    || dev.starts_with("vd")
                    || dev.starts_with("nvme")
                    || dev.starts_with("mapper")
                    || dev.starts_with("mmcblk")
                    || dev.starts_with("xvd")
                    || dev.starts_with("hd")
                    || dev.starts_with("disk"))
            {
                return Some(SafetyInspectResult {
                    level: DangerLevel::Critical,
                    matched_rule: Some("dd-block-device".to_string()),
                    rule_title: Some("底层块设备覆写".to_string()),
                    explanation: Some(format!("dd 直接向块设备 '{}' 写入数据，极易破坏文件系统", normalized)),
                    offending_command: Some(cmd.raw_text.clone()),
                    require_verification_code: true,
                });
            }
        }
    }

    // 3. 根目录权限全量篡改：chmod -R 777 /（含 --recursive 长选项）
    if (name == "chmod" || name == "chown")
        && args.iter().any(|a| a == "--recursive" || a.starts_with('-') && a.contains('R') && !a.starts_with("--"))
    {
        let targets: Vec<&str> = args.iter().filter(|a| !a.starts_with('-')).map(|s| s.as_str()).collect();
        for target in targets {
            let t = target.trim();
            if t == "/" || t == "/*" {
                return Some(SafetyInspectResult {
                    level: DangerLevel::Critical,
                    matched_rule: Some("chmod-root".to_string()),
                    rule_title: Some("根目录权限全局篡改".to_string()),
                    explanation: Some("递归修改根目录权限或所属者会导致操作系统关键组件（如 sudo, sshd）拒绝运行".to_string()),
                    offending_command: Some(cmd.raw_text.clone()),
                    require_verification_code: true,
                });
            }
        }
    }

    // 4. 关机与重启：shutdown, reboot, halt, poweroff, init 0, init 6
    if matches!(name.as_str(), "shutdown" | "reboot" | "halt" | "poweroff") {
        return Some(SafetyInspectResult {
            level: DangerLevel::High,
            matched_rule: Some("power-control".to_string()),
            rule_title: Some("系统关机或重启".to_string()),
            explanation: Some(format!("执行 '{}' 将导致生产服务器下线或服务中断", name)),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    if name == "init" && args.iter().any(|a| a == "0" || a == "6") {
        return Some(SafetyInspectResult {
            level: DangerLevel::High,
            matched_rule: Some("init-runlevel".to_string()),
            rule_title: Some("切换系统运行级别至关机/重启".to_string()),
            explanation: Some("init 0 或 init 6 将关闭或重启操作系统".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    // 5. 杀进程：kill -9 1（init）与 kill -9 -1（向全部进程发 KILL，毁灭性等同 Fork 炸弹）
    if name == "kill"
        && args.iter().any(|a| a == "-9" || a == "-KILL" || a == "-kill")
        && args.iter().any(|a| a == "-1")
    {
        return Some(SafetyInspectResult {
            level: DangerLevel::Critical,
            matched_rule: Some("kill-all".to_string()),
            rule_title: Some("强制终止全部进程".to_string()),
            explanation: Some("kill -9 -1 向系统内所有进程发送 KILL（含 sshd/数据库），后果等同 Fork 炸弹".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: true,
        });
    }
    if name == "kill" && args.iter().any(|a| a == "1") && args.iter().any(|a| a == "-9" || a == "-KILL") {
        return Some(SafetyInspectResult {
            level: DangerLevel::High,
            matched_rule: Some("kill-init".to_string()),
            rule_title: Some("强制终止 1 号进程".to_string()),
            explanation: Some("强制杀死 init/systemd 进程将引发系统崩溃 (Kernel Panic)".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    // 6. Redis 危险操作：redis-cli flushall / flushdb
    if name == "redis-cli" {
        for arg in args {
            let lower = arg.to_lowercase();
            if lower == "flushall" || lower == "flushdb" {
                return Some(SafetyInspectResult {
                    level: DangerLevel::High,
                    matched_rule: Some("redis-flush".to_string()),
                    rule_title: Some("Redis 清空所有键值".to_string()),
                    explanation: Some(format!("执行 redis-cli {} 将抹除缓存或持久化数据，可能引发雪崩", lower)),
                    offending_command: Some(cmd.raw_text.clone()),
                    require_verification_code: false,
                });
            }
        }
    }

    // 7. 防火墙停用：iptables -F, ufw disable
    if (name == "iptables" && args.iter().any(|a| a == "-F" || a == "--flush"))
        || (name == "ufw" && args.iter().any(|a| a == "disable"))
    {
        return Some(SafetyInspectResult {
            level: DangerLevel::High,
            matched_rule: Some("firewall-disable".to_string()),
            rule_title: Some("清空或停用防火墙".to_string()),
            explanation: Some("关闭防火墙规则可能切断已有安全防护或导致 SSH 意外断开".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    // 8. systemctl 关键服务停止
    if name == "systemctl"
        && let (Some(action), Some(service)) = (args.first(), args.get(1))
        && (action == "stop" || action == "restart")
        && matches!(
            service.trim_end_matches(".service"),
            "sshd" | "ssh" | "docker" | "k8s" | "kubelet" | "mysqld" | "mysql" | "nginx" | "redis"
        )
    {
        return Some(SafetyInspectResult {
            level: DangerLevel::Warning,
            matched_rule: Some("systemctl-service-control".to_string()),
            rule_title: Some("停止或重启核心服务".to_string()),
            explanation: Some(format!("将对核心服务 '{}' 执行 {} 操作，可能引起瞬时抖动", service, action)),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    // 9. 网络拉取器直接管道进裸 shell：curl/wget ... | sh —— 远程内容直接执行，
    // 生产环境的经典供应链事故入口（echo hi | sh 等本地源不打扰）
    if name == "__pipe_remote_shell__" {
        return Some(SafetyInspectResult {
            level: DangerLevel::High,
            matched_rule: Some("pipe-remote-shell".to_string()),
            rule_title: Some("网络脚本直接管道执行".to_string()),
            explanation: Some("curl/wget 拉取的内容未经审查直接交给 shell 执行，等同于在生产机运行任意远程代码".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    // 9.5 解码器管道进裸 shell：base64 -d / xxd -r / gzip -d ... | sh
    // （编码混淆后直接执行，常见于绕过肉眼审查的恶意命令）
    if name == "__pipe_decoded_shell__" {
        return Some(SafetyInspectResult {
            level: DangerLevel::High,
            matched_rule: Some("pipe-decoded-shell".to_string()),
            rule_title: Some("解码内容直接管道执行".to_string()),
            explanation: Some("经 base64/xxd/gzip 等解码后的内容未经审查直接交给 shell 执行，等同于运行任意代码".to_string()),
            offending_command: Some(cmd.raw_text.clone()),
            require_verification_code: false,
        });
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_safe_commands() {
        assert_eq!(analyze_command_safety("ls -lh /var/log").level, DangerLevel::Safe);
        assert_eq!(analyze_command_safety("git status").level, DangerLevel::Safe);
        assert_eq!(analyze_command_safety("cargo test --workspace").level, DangerLevel::Safe);
    }

    #[test]
    fn test_echo_string_not_false_positive() {
        // 关键用例：echo 包含高危命令的字符串，绝不能误报！
        let cmd = r#"echo "warning: never run rm -rf / or reboot in prod""#;
        assert_eq!(analyze_command_safety(cmd).level, DangerLevel::Safe);

        let comment = "# rm -rf / is dangerous";
        assert_eq!(analyze_command_safety(comment).level, DangerLevel::Safe);
    }

    #[test]
    fn test_rm_root_critical() {
        assert_eq!(analyze_command_safety("rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("rm -fr /*").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("rm -r -f ~/").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("rm -rf ./*").level, DangerLevel::Critical);

        // 穿透 sudo
        assert_eq!(analyze_command_safety("sudo rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("sudo -u root nohup rm -rf /").level, DangerLevel::Critical);

        // 普通目录递归删除是 Warning，不是 Critical
        assert_eq!(analyze_command_safety("rm -rf /tmp/my_build_dir").level, DangerLevel::Warning);
    }

    #[test]
    fn test_disk_and_dd_critical() {
        assert_eq!(analyze_command_safety("mkfs.ext4 /dev/sdb1").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("fdisk /dev/nvme0n1").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("dd if=/dev/zero of=/dev/sda bs=1M").level, DangerLevel::Critical);
    }

    #[test]
    fn test_power_control_high() {
        assert_eq!(analyze_command_safety("reboot").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("sudo shutdown -h now").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("init 0").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("kill -9 1").level, DangerLevel::High);
    }

    #[test]
    fn test_redis_and_firewall() {
        assert_eq!(analyze_command_safety("redis-cli flushall").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("sudo iptables -F").level, DangerLevel::High);
    }

    #[test]
    fn test_fork_bomb() {
        assert_eq!(analyze_command_safety(":(){ :|:& };:").level, DangerLevel::Critical);
    }

    #[test]
    fn test_nested_sh_c() {
        assert_eq!(
            analyze_command_safety(r#"bash -c "echo hello && rm -rf /""#).level,
            DangerLevel::Critical
        );
    }

    #[test]
    fn test_custom_prompt_with_sliding_window() {
        // 方案 3 核心验证：即使提示符完全未剥离且没有终止符，滑动 AST 探测依然精准触发
        let cmd = "my-weird-custom-prompt-without-symbol rm -rf /";
        assert_eq!(analyze_command_safety(cmd).level, DangerLevel::Critical);

        let cmd2 = "fancy-theme-git-branch-main reboot";
        assert_eq!(analyze_command_safety(cmd2).level, DangerLevel::High);

        // 字符串字面量保护：即便包含高危词，只要在引号内就绝不误报
        let cmd3 = "my-weird-prompt echo 'rm -rf /'";
        assert_eq!(analyze_command_safety(cmd3).level, DangerLevel::Safe);
    }

    #[test]
    fn test_strip_shell_prompt_and_real_terminals() {
        // 1. strip_shell_prompt 单元功能验证
        assert_eq!(strip_shell_prompt("[root@fa3cec97e2e2 ~]# rm -rf /"), "rm -rf /");
        assert_eq!(strip_shell_prompt("ubuntu@ip-172-31-0-1:~$ sudo rm -rf /"), "sudo rm -rf /");
        assert_eq!(strip_shell_prompt("macbook% reboot"), "reboot");
        assert_eq!(strip_shell_prompt("starship ❯ rm -rf /"), "rm -rf /");
        assert_eq!(strip_shell_prompt("agnoster ➜ init 0"), "init 0");
        assert_eq!(strip_shell_prompt("pure λ kill -9 1"), "kill -9 1");
        assert_eq!(strip_shell_prompt("(my-venv) [user@host project]$ reboot"), "reboot");

        // 2. 引号保护：字符串内部的 # / $ 决不能被剥离
        assert_eq!(
            strip_shell_prompt(r#"echo "hello # world""#),
            r#"echo "hello # world""#
        );

        // 3. 全链路安全分析验证（前端完全不剥离，直接扔整行原始终端文本）
        assert_eq!(
            analyze_command_safety("[root@fa3cec97e2e2 ~]# rm -rf /").level,
            DangerLevel::Critical
        );
        assert_eq!(
            analyze_command_safety("ubuntu@ip-172-31-0-1:~$ sudo rm -rf /*").level,
            DangerLevel::Critical
        );
        assert_eq!(
            analyze_command_safety("macbook% reboot").level,
            DangerLevel::High
        );
        assert_eq!(
            analyze_command_safety("starship-theme ❯ mkfs.ext4 /dev/sdb1").level,
            DangerLevel::Critical
        );
        assert_eq!(
            analyze_command_safety(r#"echo "[root@localhost ~]# rm -rf /""#).level,
            DangerLevel::Safe
        );
    }

    #[test]
    fn test_is_clean_flag_bypasses_prompt_strip() {
        // OSC 133 精确命令模式：is_clean 为 true 时直飞语法树
        assert_eq!(
            analyze_command_safety_ext("rm -rf /", true).level,
            DangerLevel::Critical
        );
        assert_eq!(
            analyze_command_safety_ext("echo 'hello world'", true).level,
            DangerLevel::Safe
        );
    }

    // ── 以下为安全审查修复的回归测试 ──────────────────────────────────

    /// 转义与引号拼接的命令名（\rm / r''m 绕过 alias 的常见写法）必须归一后命中
    #[test]
    fn test_escaped_command_names() {
        assert_eq!(analyze_command_safety("\\rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("r''m -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("r\"\"m -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("\\sudo rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("\\reboot").level, DangerLevel::High);
    }

    /// 环境变量赋值前缀（env VAR=1 cmd / 裸 VAR=1 cmd）不得截断穿透链。
    /// 关键回归：is_clean 路径曾跳过滑动兜底，env VAR=1 rm -rf / 在该模式漏判
    #[test]
    fn test_env_assignment_penetration() {
        assert_eq!(analyze_command_safety("env VAR=1 rm -rf /").level, DangerLevel::Critical);
        assert_eq!(
            analyze_command_safety_ext("env VAR=1 rm -rf /", true).level,
            DangerLevel::Critical,
            "is_clean 路径也必须兜住（历史漏洞：跳过滑动扫描导致漏判）"
        );
        assert_eq!(analyze_command_safety("VAR=1 rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("sudo env VAR=1 reboot").level, DangerLevel::High);
    }

    /// is_clean 路径的滑动兜底：echo rm -rf / | bash 在精确模式下同样 Critical
    #[test]
    fn test_clean_path_keeps_sliding_fallback() {
        assert_eq!(
            analyze_command_safety_ext("echo rm -rf / | bash", true).level,
            DangerLevel::Critical
        );
    }

    /// kill -9 -1（全进程 KILL）与 kill -9 1（init）
    #[test]
    fn test_kill_all_processes() {
        assert_eq!(analyze_command_safety("kill -9 -1").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("kill -KILL -1").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("kill -9 1").level, DangerLevel::High);
    }

    /// chmod/chown 递归长选项与误判面收紧
    #[test]
    fn test_chmod_recursive_detection() {
        assert_eq!(analyze_command_safety("chmod --recursive 777 /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("chown --recursive -R www:www /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("chmod -R 777 /").level, DangerLevel::Critical);
        // 参数名恰好含 R 的正常操作不得误报（旧实现 contains('R') 的宽度问题）
        assert_eq!(analyze_command_safety("chmod 644 README.md").level, DangerLevel::Safe);
        assert_eq!(analyze_command_safety("chown user Report.pdf").level, DangerLevel::Safe);
    }

    /// 网络拉取器管道进裸 shell（curl|sh 家族）；本地源不打扰
    #[test]
    fn test_pipe_remote_shell() {
        assert_eq!(analyze_command_safety("curl http://x.sh | sh").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("wget -O- http://x | bash").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("sudo curl -sL http://x | sudo bash").level, DangerLevel::High);
        // 本地内容管道进 shell 不误报
        assert_eq!(analyze_command_safety("echo hi | sh").level, DangerLevel::Safe);
        // 单独的 bash / curl 不是管道执行
        assert_eq!(analyze_command_safety("bash").level, DangerLevel::Safe);
        assert_eq!(analyze_command_safety("curl -fsSL http://x -o /tmp/x").level, DangerLevel::Safe);
    }

    /// find | xargs rm：目标来自管道输入的批量删除
    #[test]
    fn test_xargs_rm() {
        assert_eq!(analyze_command_safety("find /data | xargs rm -rf").level, DangerLevel::Warning);
        assert_eq!(analyze_command_safety("find . | xargs rm").level, DangerLevel::Warning);
    }

    /// 磁盘工具扩展：shred（块设备）/ wipefs / blkdiscard / mke2fs / dd 的 mmcblk·xvd
    #[test]
    fn test_disk_tools_extended() {
        assert_eq!(analyze_command_safety("shred /dev/sda").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("shred /dev/mmcblk0").level, DangerLevel::Critical);
        // shred 普通文件是安全删除，不拦
        assert_eq!(analyze_command_safety("shred secret.txt").level, DangerLevel::Safe);
        assert_eq!(analyze_command_safety("wipefs -a /dev/sdb").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("blkdiscard /dev/nvme0n1").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("mke2fs -t ext4 /dev/sdb1").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("dd if=/dev/zero of=/dev/mmcblk0").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("dd if=x of=/dev/xvdb").level, DangerLevel::Critical);
    }

    /// 包装器穿透扩展：command/eval/timeout/nice/busybox/setsid/stdbuf/watch 与 sudo 任意选项
    #[test]
    fn test_wrapper_penetration_extended() {
        assert_eq!(analyze_command_safety("command rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("timeout 5s rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("timeout -s KILL 10 rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("nice -n 10 rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("busybox rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("setsid rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("stdbuf -oL rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("sudo -p 'Password:' rm -rf /").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("eval 'rm -rf /'").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("watch -n 2 rm -rf /").level, DangerLevel::Critical);
        // 仅查询命令路径不执行，不误报
        assert_eq!(analyze_command_safety("command -v rm").level, DangerLevel::Safe);
    }

    /// bash/sh 组合短选项与解码器管道进 shell
    #[test]
    fn test_combined_shell_flags_and_decoder_pipe() {
        assert_eq!(analyze_command_safety(r#"bash -lc "rm -rf /""#).level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety(r#"sh -ec 'reboot'"#).level, DangerLevel::High);
        assert_eq!(analyze_command_safety("echo cm0gLXJmIC8= | base64 -d | sh").level, DangerLevel::High);
        assert_eq!(analyze_command_safety("printf 'x' | xxd -r | bash").level, DangerLevel::High);
    }

    /// dd 的 of="..." 引号形态与 find 批量删除
    #[test]
    fn test_dd_quoted_and_find_delete() {
        assert_eq!(analyze_command_safety(r#"dd if=/dev/zero of="/dev/sda""#).level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("dd if=x of='/dev/nvme0n1'").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("find /data -name '*.log' -delete").level, DangerLevel::Warning);
        assert_eq!(analyze_command_safety("find / -delete").level, DangerLevel::Critical);
        assert_eq!(analyze_command_safety("find /data -exec rm -rf {} +").level, DangerLevel::Warning);
    }
}
