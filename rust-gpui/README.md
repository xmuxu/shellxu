# ShellXu GPUI 工作台

这是 Windows x64 原生程序。升级时请先备份旧版的 ShellXuData，避免不同版本直接共用配置。通过「新建连接」或工作台上的串口卡片选择或输入 COM 口和波特率，再配置通信格式、编码、换行、退格、时间戳及本地回显。默认 115200 bps、UTF-8、8N1。每个标签有独立连接和缓冲，切换标签和同标签重连保留缓冲。

以 `master` 为行为和界面基准，按阶段补齐功能。原型使用现有 ShellXu Windows 图标、默认 Sublime Classic 配色和 Courier New 终端字体。

各功能的核对结果与剩余验收项见 [与 Electron 版的差异](PARITY.md)。

## 从旧版迁移

在原版 ShellXu 里选择「会话 → 导出配置」，在 GPUI 版选择「会话 → 导入配置」，选取导出的 JSON 并核对会话数量。点「导入」后，同 ID 的会话会更新，其他已有会话保留。偏好设置和快捷命令会替换，建议先导出当前配置以备恢复。取消不会写入文件。

原版导出的脚本按钮只记录脚本名称和语言。将对应的 .py 或 .ps1 文件也复制到新电脑，并在「工具 → 自动化脚本」中导入。能唯一匹配的按钮会使用该脚本。找不到文件或存在重名时，右键编辑快捷按钮，重新选择脚本。导入配置不会自动执行脚本。

配置不携带 SSH 密码、私钥口令或本地环境变量。迁移后请检查私钥和日志目录是否仍可用。当前电脑的 Python 解释器设置和智能体控制开关保持不变。

## 自动化与智能体

从「工具」打开自动化脚本，选择 PowerShell 或已安装的 Python 3.7 及以上版本。导入脚本后直接编辑原文件，保存后才能运行。脚本可使用 SendCommand、SendText、WaitForOutput 和 ReadOutput。只运行可信脚本，它们具有当前用户的本机权限。

在「工具」的智能体控制窗口启用服务，复制当前程序生成的 MCP 配置。移动程序后请重新复制配置。人工接管会撤销原控制权，已经发送到设备的命令无法撤回。

## 构建和运行

在已安装 Rust stable、MSVC C++ Build Tools 和 Windows SDK 的 Windows x64 环境执行：

```powershell
cargo build --locked --release --manifest-path rust-gpui/Cargo.toml
.\rust-gpui\package.ps1
& .\release\win-unpacked\ShellXu.exe
```

终端保留 3,000 行回看。按 `Ctrl+Shift+C` 复制选区，`Ctrl+Shift+V` 粘贴文本，多行粘贴需确认。按 `Ctrl+Shift+F` 打开搜索，`Ctrl+左键拖动` 选取矩形。方向键、Tab 和 `Ctrl+C` 通过串口发送，主终端的历史和补全由设备端提供。默认 `Backspace` 发送 DEL，`Ctrl+Backspace` 发送 BS。

真实设备验收时，先释放其他程序占用的 COM 口。测试中文输入法时分别走候选词提交、Shift 提交英文、组字期间切换窗口后再输入三条路径，并检查设备实际收到的内容。持续刷日志时测试滚轮回看、选区复制、Tab 补全和上翻历史。

## 日常工作台

- **SSH** 使用内置 SSH 客户端，支持同步远端窗口大小与二进制文件传输。选择主机、端口和用户名，可指定私钥。可以在连接表单中填写密码或私钥口令，并选择是否使用 Windows 凭据管理器保存。首次连接时请核对主机指纹。接受的主机密钥保存在 GPUI 的 `ssh-known-hosts`，请在切换版本后重新核对首次出现的指纹。
- **本地终端** 通过 Windows ConPTY 启动 CMD、Windows PowerShell、PowerShell 7、WSL 或 Git Bash。后面三类需本机已有相应 Shell。支持起始目录、按行填写的参数和环境变量、启动命令及 WSL 发行版。环境变量由 Windows DPAPI 保护，导出时自动排除。Ctrl+R 由当前 Shell 处理。在 Bash 中按 Ctrl+R 后输入关键词可反向搜索历史命令。ShellXu 的「命令历史」仍可从本地终端右上角的更多菜单打开，Enter 填入、Ctrl+Enter 执行。命令历史单独加密保存到 history.dat。
- **工作台** 支持保存、编辑、搜索会话配置，双窗格左右或上下分屏，独立命令输入框，分组快捷命令，以及中英文界面设置。命令窗口默认两行，拖动上边缘可调整，设置随重启保留；命令窗口和快捷命令发出的命令按会话记录，可用方向键翻选。日志可以指定目录、选择保留空行并按本地日期轮转。
- **数据目录** 默认是 EXE 旁的 `ShellXuData`。可通过菜单导入或导出 0.3.46 格式的连接配置及 GPUI 支持的设置。原版的 Windows 凭据管理器条目、指纹缓存和 GPUI 数据目录分开。配置中不写入密码和私钥口令。

## 模拟日志与性能测试

```powershell
.\rust-gpui\package.ps1
& .\release\win-unpacked\ShellXu.exe --simulate
& .\rust-gpui\benchmark.ps1 -Executable .\rust-gpui\target\release\shellxu-gpui.exe -Seconds 120
```

模拟模式运行五个会话，每个会话每秒输出 100 行中英文 ANSI 日志，并在回车后显示输入回显。性能测试还会循环切换标签、滚动回看、检查行序号和命令回执，同时采集进程专用内存、工作集和 CPU。可以用 `-Output` 为每次运行指定新的结果目录。它与 Electron 的 `scripts/soak-test.ts` 使用相同日志文本和频率，Electron 通过本机 SSH 注入日志，GPUI 通过模拟串口注入日志。

对照 Electron 版时，先构建或解压 0.3.46 到 `release/win-unpacked`，然后分别运行两种测试：

```powershell
pnpm exec tsx scripts/soak-test.ts --duration-seconds 120 --sample-seconds 5 --batch-ms 50 --wall-rate true --ui-seconds 2 --visible true --isolated true --output test-results/gpui-electron-comparison
```

终端网格和回看使用 Apache-2.0 的 `alacritty_terminal`，文字绘制复用 MIT 的 `gpui_xterm` 渲染器，窗口和原生输入来自 GPUI Kit 的 Windows 后端。
