use crate::config::Language;
use std::sync::atomic::{AtomicBool, Ordering};

static ENGLISH: AtomicBool = AtomicBool::new(false);

pub fn set(language: Language) {
    ENGLISH.store(
        match language {
            Language::System => !system_is_chinese(),
            Language::Chinese => false,
            Language::English => true,
        },
        Ordering::Relaxed,
    );
}

#[cfg(windows)]
fn system_is_chinese() -> bool {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetUserDefaultUILanguage() -> u16;
    }
    // Windows LANGIDs reserve the low ten bits for the primary language.
    (unsafe { GetUserDefaultUILanguage() }) & 0x03ff == 0x04
}

#[cfg(not(windows))]
fn system_is_chinese() -> bool {
    std::env::var("LANG").is_ok_and(|locale| locale.starts_with("zh"))
}

pub fn is_english() -> bool {
    ENGLISH.load(Ordering::Relaxed)
}

pub fn tr(chinese: &str) -> &str {
    if !is_english() {
        return chinese;
    }
    match chinese {
        "串口调试助手" => "Serial Debugger",
        "新建串口调试助手" => "New Serial Debugger",
        "新建调试会话" => "New Debug Session",
        "查看原始字节与 HEX 数据" => "Inspect raw bytes in hex",
        "支持定时发送和收发统计" => "Timed sends and RX/TX counters",
        "例如：传感器调试" => "e.g. Sensor test",
        "收发选项" => "I/O options",
        "发送格式" => "Send format",
        "接收显示" => "Receive format",
        "默认开启时间戳和自动滚动，连接后不会自动发送。" => {
            "Timestamps and auto-scroll are on by default. Connecting sends no data."
        }
        "下一页" => "Next",
        "不追加换行" => "No ending",
        "串口设置" => "Port settings",
        "仅发送 TX" => "TX only",
        "仅接收 RX" => "RX only",
        "会话未连接或正在使用中" => "Disconnected or busy",
        "会话正在使用中" => "Session in use",
        "停止录制" => "Stop recording",
        "全部方向" => "RX + TX",
        "写入滞后，已停止录制" => "Writer stalled. Recording stopped.",
        "切换到终端" => "Terminal view",
        "十六进制数据" => "Hex data",
        "单击复制 HEX，Shift 单击复制文本，双击回填" => {
            "Click to copy hex, Shift-click for text, double-click to load"
        }
        "原始数据已保存" => "Raw data saved",
        "参数无效" => "Invalid value",
        "发送中" => "Sending",
        "发送区" => "Send",
        "发送完成" => "Sent",
        "发送队列不可用" => "Send queue unavailable",
        "固定字节分行" => "Fixed length",
        "字节数" => "Bytes",
        "按设定间隔重复发送当前内容" => {
            "Repeat the current content at the set interval"
        }
        "按设定间隔依次循环发送所有快捷指令" => {
            "Cycle through all presets at the set interval"
        }
        "定时发送" => "Repeat",
        "导出失败" => "Export failed",
        "导出记录" => "Export",
        "已淘汰记录" => "Evicted rows",
        "应用" => "Apply",
        "录制 BIN" => "Record BIN",
        "循环队列" => "Loop queue",
        "快捷发送" => "Presets",
        "指令" => "Command",
        "指令名称" => "Preset name",
        "指令数量或名称超限" => "Too many presets or name too long",
        "按 LF 分行" => "Split on LF",
        "按空闲间隔分行" => "Idle gap",
        "搜索与分行" => "Find / split",
        "搜索文本或 HEX" => "Find text or hex",
        "收发记录" => "Traffic",
        "文本" => "Text",
        "断开" => "Disconnect",
        "方向" => "Dir",
        "无法无损转换为文本" => "Invalid text for this encoding",
        "时间" => "Time",
        "时间戳" => "Timestamp",
        "暂停显示" => "Pause",
        "暂停显示，仍在接收" => "Paused. Still receiving.",
        "正在录制接收字节" => "Recording raw RX",
        "清空显示" => "Clear",
        "自动滚动" => "Follow",
        "计数清零" => "Reset counters",
        "记录已导出" => "Exported",
        "请先保存指令" => "Save a preset first",
        "请先点击「断开」，再打开串口设置" => {
            "Click Disconnect first, then open Port settings."
        }
        "请先断开串口" => "Disconnect before changing port settings",
        "请先检查发送内容" => "Check input first",
        "错误" => "Errors",
        "间隔范围 10–3600000 ms" => "Interval: 10–3600000 ms",
        "＋ 保存当前内容" => "+ Save preset",
        "HEX 只能包含 0–9、A–F 和空格" => "Use 0–9, A–F and spaces",
        "HEX 必须成对输入" => "Incomplete hex byte",
        "内容过长，请使用文件发送" => "Too long. Send a file instead.",
        "无法编码" => "Encoding failed",
        "请输入发送内容" => "Enter data",
        "无流控" => "No flow control",
        "显示详情" => "Details",
        "收起详情" => "Hide details",
        "结束" => "End",
        "请在断开后修改参数" => "Disconnect to edit settings",
        "输入数据或从下方选择快捷指令" => "Enter data or choose a preset below",
        "已复制 HEX" => "Hex copied",
        "已复制文本" => "Text copied",
        "切换到调试助手" => "Debugger view",
        "发送间隔" => "Interval",
        "终端主题" => "Terminal Theme",
        "版本" => "Version",
        "例如：KEY=VALUE" => "e.g. KEY=VALUE",
        "已完成" => "Completed",
        "已停止" => "Stopped",
        "失败" => "Failed",
        "后台运行中" => "Running in background",
        "记录" => "Log",
        "（已自定义）" => " (modified)",
        "（自定义）" => " (custom)",
        "基础：" => "Base:",
        "确定删除？" => "Delete?",
        "ShellXu · 中文与 English" => "ShellXu · English and 中文",
        "选中的文字" => "Selected text",
        "界面主要文字" => "Main text",
        "提示文字与说明" => "Hints and descriptions",
        "传输中" => "Transferring",
        "连接失败" => "Connection failed",
        "重新输入凭据" => "Re-enter credentials",
        "SSH 认证失败，请检查用户名、密码或私钥" => {
            "SSH authentication failed. Check your username, password or private key."
        }
        "目标拒绝连接，请检查地址、端口和 SSH 服务" => {
            "Connection refused. Check the address, port and SSH service."
        }
        "连接超时，请检查地址、端口和网络" => {
            "Connection timed out. Check the address, port and network."
        }
        "上传" => "Upload",
        "等待接收端" => "Waiting for receiver",
        "错误提示示例" => "Example error",
        "强调文字" => "Accent text",
        "对比偏低时仍可保存。重置不会影响其他主题。" => {
            "Low contrast is allowed. Reset affects this theme only."
        }
        "主题" => "Theme",
        "＋ 新增主题" => "+ New theme",
        "新主题名称" => "New theme name",
        "主题名称" => "Theme name",
        "基于主题" => "Based on",
        "创建主题" => "Create theme",
        "取消新建" => "Cancel creation",
        "主题名称不能为空或与其他主题重复" => {
            "Enter a unique theme name (1–40 characters)."
        }
        "请先完成或取消新建主题" => "Create or cancel the new theme first.",
        "修改仅作用于当前主题。保存后应用；程序真彩色和关键词高亮仍按各自设置显示。" => {
            "Changes apply to this theme after saving. True color and keyword highlights keep their own colors."
        }
        "对比偏低" => "Low contrast",
        "颜色格式无效" => "Invalid color",
        "请检查 HEX 或 RGB 颜色格式" => "Check HEX or RGB color values",
        "串口设备" => "Serial device",
        "新建会话分组" => "New Session Group",
        "分组已存在" => "Group already exists",
        "请输入 1 到 60 个字符的分组名称" => "Enter a group name of 1 to 60 characters",
        "确定" => "Confirm",
        "确定退出 ShellXu 吗？" => "Exit ShellXu?",
        "退出 ShellXu" => "Exit ShellXu",
        "退出将断开所有正在运行的会话，确定退出吗？" => {
            "Exit ShellXu and disconnect all running sessions?"
        }
        "关闭会话" => "Close Session",
        "确定断开并关闭会话" => "Disconnect and close session ",
        "新建快捷命令组" => "New Quick Command Group",
        "组名称" => "Group name",
        "例如：ps aux | head" => "e.g. ps aux | head",
        "你好，世界" => "Hello, world",
        "关键词" => "Keyword",
        "关键词高亮" => "Keyword Highlights",
        "添加规则" => "Add Rule",
        "支持普通文本和正则表达式，最多 30 条。" => {
            "Plain text and regular expressions, up to 30 rules."
        }
        "正则" => "Regex",
        "全局壁纸" => "Global Wallpaper",
        "壁纸透明度" => "Wallpaper Opacity",
        "未设置壁纸" => "No wallpaper selected",
        "选择壁纸" => "Choose Wallpaper",
        "应用到菜单、会话区和终端背景，最大 20 MB。" => {
            "Applies to menus, sessions and terminals. Up to 20 MB."
        }
        "上传目录" => "Upload directory",
        "下载目录" => "Download directory",
        "选择上传目录" => "Choose upload directory",
        "选择下载目录" => "Choose download directory",
        "ZMODEM 默认目录" => "ZMODEM Default Directories",
        "SSH 终端运行 rz / sz 时使用" => "Used for rz / sz in SSH terminals",
        "例如：设备调试" => "e.g. Device debugging",
        "脚本名称" => "Script name",
        "脚本名称无效" => "Invalid script name",
        "导入的脚本保存到原文件" => "Imported scripts are saved to the original file",
        "例如：查看进程" => "e.g. List processes",
        "按钮名称" => "Button name",
        "动作" => "Action",
        "发送终端命令" => "Send command",
        "脚本" => "Script",
        "请选择脚本" => "Select a script",
        "导入…" => "Import…",
        "点击按钮后，在当前已连接的会话中运行。" => {
            "Runs in the active connected session when clicked."
        }
        "命令内容" => "Command",
        "发送命令后追加回车" => "Append Enter",
        "修改内容" => "Edit preset",
        "保存修改" => "Save changes",
        "保存快捷按钮" => "Save button",
        "保存快捷命令" => "Save command",
        "背景" => "Background",
        "普通文字" => "Foreground",
        "黑色" => "Black",
        "红色" => "Red",
        "绿色" => "Green",
        "黄色" => "Yellow",
        "蓝色" => "Blue",
        "品红" => "Magenta",
        "青色" => "Cyan",
        "白色" => "White",
        "亮黑" => "Bright black",
        "亮红" => "Bright red",
        "亮绿" => "Bright green",
        "亮黄" => "Bright yellow",
        "亮蓝" => "Bright blue",
        "亮品红" => "Bright magenta",
        "亮青" => "Bright cyan",
        "亮白" => "Bright white",
        "选区背景" => "Selection BG",
        "选区文字" => "Selected text",
        "光标" => "Cursor",
        "光标内文字" => "Cursor accent",
        "主要文字" => "Text",
        "提示文字" => "Muted",
        "菜单文字" => "Menu",
        "强调色" => "Accent",
        "错误提示" => "Error",
        "主要按钮文字" => "Button text",
        "自定义颜色…" => "Customize colors…",
        "自定义颜色" => "Customize colors",
        "保存并应用" => "Save and apply",
        "重置当前主题" => "Reset current theme",
        "终端文字" => "Terminal text",
        "亮色文字" => "Bright colors",
        "选区与光标" => "Selection and cursor",
        "界面文字" => "Interface text",
        "即时预览" => "Live preview",
        "会话 编辑 视图 工具" => "Session Edit View Tools",
        "会话" => "Session",
        "编辑" => "Edit",
        "视图" => "View",
        "工具" => "Tools",
        "关于" => "About",
        "至少打开两个标签才能分屏" => "Open at least two tabs to split the terminal",
        "当前无法在此处分屏，最多支持 4 个窗格" => {
            "Cannot split here. Up to four panes are supported."
        }
        "最多支持 4 个分屏窗格" => "Up to four panes are supported.",
        "当前空间不足以分屏；每个窗格至少需要 320 × 200px" => {
            "Not enough space. Each pane needs at least 320 × 200px."
        }
        "当前空间不足以分屏；每个窗格至少需要 {0}px" => {
            "Not enough space. Each pane needs at least {0}px."
        }
        "日志继续接收中 · 回到底部" => "Output continues · Scroll to bottom",
        "松开在右侧分屏" => "Release to split on the right",
        "选择要显示的会话" => "Select a session to display",
        "选择已打开的会话…" => "Select an open session…",
        "Tab 补全 · 当前会话历史与快捷命令" => {
            "Tab completion · Session history and quick commands"
        }
        "新建快捷按钮" => "New Quick Button",
        "编辑快捷按钮" => "Edit Quick Button",
        "删除快捷按钮" => "Delete Quick Button",
        "新建分组" => "New Group",
        "删除当前组" => "Delete Current Group",
        "分组名称应为 1 至 40 个字符" => "Enter a group name of 1 to 40 characters",
        "该分组已存在" => "This group already exists",
        "最多支持 20 个分组" => "Up to 20 groups are supported",
        "运行脚本" => "Run Script",
        "脚本文件" => "Script File",
        "最小命令间隔 (ms)" => "Min. interval (ms)",
        r#"SendCommand("命令") 发送；等待用 time.sleep(秒)。最小间隔设为 0 时由脚本控制。"# => {
            r#"SendCommand("cmd") sends input. Use time.sleep(seconds) to wait. Set interval to 0 for script timing."#
        }
        r#"SendCommand "命令" 发送；等待用 Start-Sleep -Milliseconds 毫秒。最小间隔设为 0 时由脚本控制。"# => {
            r#"SendCommand "cmd" sends input. Use Start-Sleep -Milliseconds 100 to wait. Set interval to 0 for script timing."#
        }
        "请先保存脚本，再运行" => "Save the script before running.",
        "目标会话" => "Session",
        "请选择已连接的会话" => "Select a connected session",
        "运行输出" => "Output",
        "保存运行输出" => "Save output",
        "运行" => "Run",
        "另存为" => "Save As",
        "停止" => "Stop",
        "后台运行" => "Run in background",
        "运行中" => "Running",
        "语言" => "Language",
        "选择脚本" => "Select Script",
        "新建脚本（未保存）" => "New script (unsaved)",
        "新建 Python" => "New Python",
        "新建 PowerShell" => "New PowerShell",
        "启用智能体控制" => "Enable Agent Control",
        "关闭智能体控制" => "Disable Agent Control",
        "智能体控制中" => "Agent controlled",
        "本机控制" => "Local Control",
        "仅限本机，重启后保留设置" => {
            "Local only. This setting persists after restart."
        }
        "允许访问已连接的 SSH、串口和本地终端会话。" => {
            "Grants access to connected SSH, serial and local sessions."
        }
        "接管" => "Take Over",
        "接入客户端" => "Clients",
        "暂无客户端连接" => "No clients connected",
        "MCP 配置" => "MCP Configuration",
        "选择格式，复制到客户端。" => "Select the format for your MCP client.",
        "MCP 配置已复制" => "MCP configuration copied",
        "一键复制 MCP 配置" => "Copy MCP Configuration",
        "选择解释器…" => "Select interpreter…",
        "恢复自动检测" => "Use auto-detection",
        "重新检测" => "Detect again",
        "正在检测本机 Python…" => "Checking for Python…",
        "请选择已安装的 python.exe" => "Select an installed python.exe",
        "无法运行选定的 Python，请检查安装或重新选择 python.exe" => {
            "Cannot run the selected Python. Check the installation or choose another python.exe."
        }
        "无法识别或版本过低，需要 Python 3.7 或以上的 Python 3 版本" => {
            "Unsupported interpreter. Select Python 3.7 or a later Python 3 release."
        }
        "未检测到 Python，请安装 Python 3.7+ 或选择 python.exe" => {
            "Install Python 3.7+ or select python.exe"
        }
        "这里只显示所选脚本的打印和错误输出。" => {
            "Only printed output and errors from the selected script appear here."
        }
        "脚本已保存" => "Script saved",
        "已打开脚本，保存时更新源文件" => {
            "Script opened. Saving updates the source file."
        }
        "新建脚本" => "New script",
        "新建连接" => "New Connection",
        "关闭标签" => "Close Tab",
        "复制" => "Copy",
        "粘贴" => "Paste",
        "选中即复制" => "Copy on Selection",
        "断开当前会话" => "Disconnect Current Session",
        "重新连接当前会话" => "Reconnect Current Session",
        "恢复单窗格" => "Restore Single Pane",
        "显示命令窗口" => "Show Command Window",
        "显示快捷命令栏" => "Show Quick Commands",
        "清除当前终端缓冲区" => "Clear Current Terminal Buffer",
        "清除全部终端缓冲区" => "Clear All Terminal Buffers",
        "终端字体" => "Terminal Font",
        "字号" => "Font Size",
        "终端缓冲行数" => "Scrollback Lines",
        "保存设置" => "Save Settings",
        "字号范围 10–32，缓冲行数范围 0–100000" => {
            "Font size must be 10–32 and scrollback 0–100000"
        }
        "默认 3,000 行，最大 100,000 行；数值越大占用内存越多。" => {
            "Default 3,000 lines, up to 100,000. More lines use more memory."
        }
        "导入配置？" => "Import configuration?",
        "配置已导入；密码和私钥口令需重新输入" => {
            "Configuration imported. Please re-enter passwords and key passphrases."
        }
        "将导入 {0} 个会话，并替换当前偏好设置和快捷命令。" => {
            "Import {0} sessions and replace preferences and quick commands."
        }
        "同 ID 的会话配置将被更新，其他已有会话保留。密码和私钥口令不会从文件导入。" => {
            "Sessions with matching IDs will be updated. Other sessions will be kept. Passwords and key passphrases will not be imported."
        }
        "请编辑快捷按钮并重新选择脚本" => {
            "Edit the shortcut and select the script again."
        }
        "无效的 ShellXu 配置文件" => "Invalid ShellXu configuration file",
        "配置文件过大，最多支持 5 MB" => "Configuration file exceeds 5 MB",
        "· 仅用于当前会话" => "· This session only",
        "私钥口令" => "Key passphrase",
        "导入" => "Import",
        " 副本" => " Copy",
        "已复制连接配置，未复制凭据" => {
            "Connection settings copied without credentials"
        }
        "请先在终端中选择要复制的内容" => {
            "Select text in the terminal before copying"
        }
        "配置已导出" => "Configuration exported",
        "正在记录日志" => "Logging",
        "全局日志已启用" => "Global logging enabled",
        "全选" => "Select All",
        "查找" => "Find",
        "选中后自动复制" => "Copy on Selection",
        "搜索终端内容…" => "Find in Terminal…",
        "无匹配" => "No matches",
        "上一个" => "Previous",
        "下一个" => "Next",
        "单次粘贴最多支持 1 MB 文本" => "Paste is limited to 1 MB of text",
        "多行文本可能立即执行命令，是否继续？" => {
            "Pasting multiple lines may immediately run commands. Continue?"
        }
        "\n…（预览已截断）" => "\n… (preview truncated)",
        "会话管理" => "Session Manager",
        "隐藏菜单栏" => "Hide Menu Bar",
        "刷新串口" => "Refresh Serial Ports",
        "☰  隐藏菜单" => "☰  Hide Menu",
        "☰  显示菜单" => "☰  Show Menu",
        "+  新建连接" => "+  New Connection",
        "⏻  断开连接" => "⏻  Disconnect",
        "↻  重新连接" => "↻  Reconnect",
        "暂无会话" => "No sessions",
        "›_  工作台" => "›_  Workspace",
        "连接，从这里开始" => "Start with a connection",
        "选择一种连接方式，开始你的终端会话。" => {
            "Choose a connection type to start a terminal session."
        }
        "串口连接" => "Serial Connection",
        "连接开发板与串口设备" => "Connect to boards and devices",
        "新建串口会话 →" => "New Serial Session →",
        "SSH 连接" => "SSH Connection",
        "安全连接 Linux 服务器" => "Connect securely to Linux servers",
        "PowerShell、CMD、WSL 与 Git Bash" => "PowerShell, CMD, WSL and Git Bash",
        "请先打开两个会话" => "Open two sessions first",
        "请先连接会话" => "Connect the session first",
        "请检查快捷命令的名称和内容" => "Check the quick command name and text",
        "新建 SSH 会话 →" => "New SSH Session →",
        "本地终端" => "Local Terminal",
        "新建本地终端 →" => "New Local Terminal →",
        "编辑会话" => "Edit Session",
        "会话名称" => "Session Name",
        "串口" => "Serial Port",
        "请选择串口" => "Choose a serial port",
        "波特率" => "Baud Rate",
        "数据位" => "Data Bits",
        "停止位" => "Stop Bits",
        "校验位" => "Parity",
        "流控" => "Flow Control",
        "发送换行" => "Send Newline",
        "字符编码" => "Encoding",
        "接收时间戳" => "Receive Timestamp",
        "退格键" => "Backspace",
        "本地回显（仅用于设备不回显输入时）" => {
            "Local echo (for devices that do not echo input)"
        }
        "设备自身已经回显时请关闭此项，否则每个输入字符会显示两次。" => {
            "Turn this off when the device echoes input, or each character will appear twice."
        }
        "发送 Break" => "Send Break",
        "无" => "None",
        "偶校验" => "Even",
        "奇校验" => "Odd",
        "RTS/CTS 硬件流控" => "RTS/CTS Hardware",
        "XON/XOFF 软件流控" => "XON/XOFF Software",
        "GB18030（中文）" => "GB18030 (Chinese)",
        "时间（HH:mm:ss.SSS）" => "Time (HH:mm:ss.SSS)",
        "日期和时间" => "Date and Time",
        "DEL（0x7F，默认）" => "DEL (0x7F, default)",
        "主机地址" => "Host address",
        "端口" => "Port",
        "用户名" => "Username",
        "私钥路径（可选）" => "Private key path (optional)",
        "选择私钥文件" => "Choose Key File",
        "编辑快捷命令" => "Edit Quick Command",
        "搜索会话" => "Find sessions",
        "路径不存在" => "Path not found",
        "搜索名称或地址…" => "Search name or address…",
        "串口被占用或无访问权限，请关闭其他串口工具后重试" => {
            "Port busy or access denied. Close other serial tools and retry."
        }
        "会话由智能体控制，请先点击接管" => {
            "Agent control active. Click Take over first."
        }
        "文件传输中，按 Ctrl+C 取消传输" => "Transfer active. Press Ctrl+C to cancel.",
        "连接失败，按回车键重新连接。" => {
            "Connection failed. Press Enter to reconnect."
        }
        "正在连接…" => "Connecting…",
        "正在断开…" => "Disconnecting…",
        "请填写有效的连接参数" => "Enter valid connection details",
        "在终端中确认主机指纹，并按提示输入密码或私钥口令。" => {
            "Confirm the host fingerprint and enter the password or passphrase in the terminal."
        }
        "命令行类型" => "Shell",
        "起始目录（可选）" => "Working directory (optional)",
        "新增主题" => "New theme",
        "删除主题" => "Delete theme",
        "确认删除" => "Confirm deletion",
        "恢复默认" => "Reset",
        "取消" => "Cancel",
        "连接" => "Connect",
        "保存" => "Save",
        "保存并连接" => "Save and Connect",
        "关闭" => "Close",
        "个会话" => "sessions",
        "配置本地保存 · 凭据由 Windows 安全保管" => {
            "Settings stored locally · Credentials protected by Windows"
        }
        "就绪" => "Ready",
        "未连接" => "Disconnected",
        "正在打开串口…" => "Opening connection…",
        "正在释放串口…" => "Closing connection…",
        "已连接" => "Connected",
        "偏好设置" => "Preferences",
        "界面语言" => "Interface Language",
        "跟随系统" => "Use system language",
        "日志保存位置" => "Log folder",
        "去除日志里的空行" => "Remove empty log lines",
        "本地命令行已退出，按回车键重新启动。" => {
            "The local shell has exited. Press Enter to restart."
        }
        "当前会话已经断开，按回车键重新连接。" => {
            "Session disconnected. Press Enter to reconnect."
        }
        "已重新建立连接。" => "Connection re-established.",
        "已断开" => "Disconnected",
        "选择目录…" => "Browse…",
        "日志设置" => "Log Settings",
        "保存日志" => "Save Session Logs",
        "保留空行" => "Preserve Blank Lines",
        "每日零点新建日志" => "Start a new log at midnight",
        "选择目录" => "Choose Folder",
        "导入配置" => "Import Configuration",
        "导出配置" => "Export Configuration",
        "左右分屏" => "Split Right",
        "上下分屏" => "Split Down",
        "取消分屏" => "Close Split",
        "命令窗口" => "Command Window",
        "快捷命令" => "Quick Commands",
        "输入命令" => "Enter a command",
        "发送" => "Send",
        "新建快捷命令" => "New Quick Command",
        "名称" => "Name",
        "命令" => "Command",
        "分组" => "Group",
        "发送回车" => "Append Enter",
        "删除" => "Delete",
        "8 数据位 · 1 停止位 · 无校验 · 无流控 · UTF-8" => {
            "8 data bits · 1 stop bit · no parity · no flow control · UTF-8"
        }
        "输入命令；Enter 发送，Shift+Enter 换行…" => {
            "Enter to send · Shift+Enter for a new line…"
        }
        "仅用于本次连接，除非勾选记住" => "Used for this connection unless saved",
        "例如：-NoLogo" => "e.g. -NoLogo",
        "Shell 就绪后自动执行" => "Runs after the shell starts",
        "默认分组" => "Default Group",
        "选择已有私钥文件" => "Select an existing private key file",
        "留空使用用户主目录" => "Leave empty to use the home directory",
        "留空沿用已保存的凭据" => "Leave empty to use saved credentials",
        "自动化脚本" => "Automation Scripts",
        "智能体控制" => "Agent Control",
        "日志" => "Logging",
        "隐藏菜单" => "Hide Menu",
        "显示菜单" => "Show Menu",
        "断开连接" => "Disconnect",
        "重新连接" => "Reconnect",
        "还没有保存的会话" => "No saved sessions yet",
        "没有匹配的会话" => "No matching sessions",
        "创建第一个连接" => "Create a Connection",
        "复制配置" => "Duplicate Session",
        "标签名称" => "Tab name",
        "仅修改当前打开的会话，不会更改左侧保存的连接。" => {
            "Changes apply to this open session only. Saved connection settings stay the same."
        }
        "标签颜色" => "Tab color",
        "默认" => "Default",
        "工作台" => "Workspace",
        "复制当前目录" => "Copy Current Directory",
        "在资源管理器打开" => "Open in File Explorer",
        "以当前目录复制新标签" => "Duplicate Tab in Current Directory",
        "继续显示串口输出" => "Resume Serial Display",
        "暂停显示串口输出" => "Pause Serial Display",
        "远程服务器与本地设备，在同一个工作空间。" => {
            "Remote servers and local devices in one workspace."
        }
        "支持密码与私钥认证" => "Use a password or private key",
        "新建 SSH 会话" => "New SSH Session",
        "灵活配置通信参数" => "Set baud rate and flow control",
        "新建串口会话" => "New Serial Session",
        "与 Git Bash" => "and Git Bash",
        "新建本地终端" => "New Local Terminal",
        "SSH 与串口终端工作台" => "SSH and serial terminal workspace",
        "屏幕显示已暂停；串口仍在接收，文本日志仍会继续写入。" => {
            "Display paused. Serial input and text logging continue."
        }
        "继续显示" => "Resume Display",
        "例如：开发服务器" => "e.g. Development Server",
        "例如：开发板 Console" => "e.g. Board Console",
        "例如：项目 PowerShell" => "e.g. Project PowerShell",
        "私钥" => "Private key",
        "密码" => "Password",
        "认证方式" => "Authentication",
        "私钥文件" => "Private key file",
        "私钥口令（可选）" => "Key passphrase (optional)",
        "使用 Windows 凭据管理器记住口令" => {
            "Save the passphrase in Windows Credential Manager"
        }
        "使用 Windows 凭据管理器记住密码" => {
            "Save the password in Windows Credential Manager"
        }
        "连接超时（秒）" => "Connection timeout (s)",
        "启用 SSH KeepAlive" => "Enable SSH KeepAlive",
        "KeepAlive 间隔（秒）" => "KeepAlive interval (s)",
        "WSL 发行版" => "WSL distribution",
        "起始目录" => "Starting directory",
        "启动参数（每行一个）" => "Startup arguments (one per line)",
        "环境变量（每行 KEY=VALUE）" => "Environment variables (KEY=VALUE per line)",
        "启动命令（可选）" => "Startup command (optional)",
        "记录到 ShellXu 统一命令历史" => "Add commands to ShellXu command history",
        "远程服务器" => "Remote server",
        "本地设备调试" => "Debug local devices",
        "本地终端以当前 Windows 用户权限运行，不会请求管理员权限。" => {
            "The local terminal runs as the current Windows user without requesting elevation."
        }
        "连接参数保存在本机，密码不会写入普通配置文件。" => {
            "Connection settings are stored locally. Passwords are kept out of the configuration file."
        }
        "仅保存" => "Save Only",
        "新建" => "New",
        "＋ 新建分组…" => "+ New Group…",
        "命令历史" => "Command History",
        "松开以插入引用后的本地路径" => "Drop to insert quoted local paths",
        "SSH 会话暂不支持拖入本地路径" => {
            "Local path drops are unavailable in SSH sessions"
        }
        "松开发送文件到串口" => "Drop to send the file over serial",
        "发送文件" => "Send file",
        "开始发送" => "Start transfer",
        "兼容性好，单文件" => "Broad compatibility, one file",
        "携带文件名，1024 字节数据块" => "Filename included, 1024-byte blocks",
        "流式传输，需设备支持" => "Streaming, requires device support",
        "请先让设备进入对应协议的接收模式，再开始发送。传输期间将暂停普通终端输入。" => {
            "Start the matching receiver on the device first. Terminal input pauses during transfer."
        }
        "会话被占用或已断开，无法发送文件" => {
            "Session busy or disconnected. Cannot send file."
        }
        "每次请拖入一个文件" => "Drop one file at a time",
        "当前会话不支持串口文件传输" => {
            "Serial transfers are unavailable in this session"
        }
        "无法读取本地文件路径" => "Cannot read local file path",
        "模糊搜索命令或目录…" => "Search commands or directories…",
        "筛选目录" => "Filter directory",
        "全部 Shell" => "All shells",
        "全部日期" => "All dates",
        "最近 24 小时" => "Last 24 hours",
        "最近 7 天" => "Last 7 days",
        "全部状态" => "All statuses",
        "成功" => "Success",
        "未知" => "Unknown",
        "没有匹配的历史命令" => "No matching commands",
        "退出码" => "Exit code",
        "状态未知" => "Status unknown",
        "Enter 填入 · Ctrl+Enter 直接执行 · ↑↓ 选择" => {
            "Enter to insert · Ctrl+Enter to run · ↑↓ to select"
        }
        "确认清空" => "Confirm clear",
        "清空历史" => "Clear history",
        _ => chinese,
    }
}
