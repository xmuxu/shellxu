# ShellXu

Windows x64 桌面 SSH / 串口客户端。Electron + React + TypeScript，终端使用 xterm.js，通信使用 ssh2 和 serialport。

## 直接运行

构建后的程序位于 `release/win-unpacked/ShellXu.exe`。整个 `win-unpacked` 文件夹一起保留或复制，双击 EXE 即可运行，无需安装 Node.js。该版本尚未进行代码签名。

默认数据保存在程序旁的 `ShellXuData` 文件夹；开发模式保存在项目的 `.shellxu-data`。因此请放在有写入权限的 D/E 盘目录中。可通过环境变量 `SHELLXU_DATA_DIR` 指定其他数据位置。连接不会随应用重启自动恢复。

## 开发

需要 Windows x64、Node.js 22.12+（或 24 LTS）、pnpm 11。使用本机已有的 Node.js 与 pnpm，不进行全局安装。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/setup.ps1
pnpm dev
```

`setup.ps1` 将 Electron 下载缓存、构建缓存和临时目录定向到 `D:\ProgramFiles\ShellXuDev`；依赖保存在项目的 `node_modules`，pnpm 元数据缓存也在 D 盘。不需要安装 .NET SDK、Rust、Python 或 Visual Studio C++ 工具链。serialport 使用随包附带的 Windows x64 Node-API 二进制；ssh2 使用纯 JavaScript 后备实现。

前端代码支持热更新。修改主进程或 preload 后，停止并重新运行 `pnpm dev`。

```powershell
pnpm build          # 类型检查、前端与 Electron 主进程构建
pnpm start          # 启动已构建版本
pnpm test           # 单元与通信集成测试
pnpm test:ui        # 启动真实 Electron 的桌面自动化；无需下载 Chromium
pnpm dist           # 生成 release/win-unpacked
pnpm format:check
```

## 功能

- 界面语言：在“偏好设置”即时切换跟随系统、简体中文或 English，重启后保留选择。设备和脚本输出保留原文。
- SSH2：密码、私钥及带口令私钥认证；连接超时与取消；SHA256 主机指纹首次确认、持久信任与变化阻止；交互式 PTY 与窗口尺寸同步。
- 串口：枚举/刷新 COM 端口，自定义波特率、数据位、停止位、校验和流控；Break、本地回显、CR/LF/CRLF。默认 115200 / 8N1 / 无流控。
- 会话：保存、编辑、复制、删除、单层分组和名称/地址搜索；多标签独立运行、手动断开与重连，切回断线标签后可按 Enter 重连。
- 终端：ANSI/VT 控制序列、颜色、光标、备用屏幕、默认 5,000 行回看；选择、复制粘贴、搜索和清屏。默认 UTF-8，可选 GB18030，支持跨通信分块解码，默认主题为 Sublime Classic。
- 命令窗口：高度可拖动，支持多行编辑，按 Enter 发送、Shift+Enter 换行；快捷命令支持创建、删除和分组，默认使用 `default` 组，并可从“查看”菜单隐藏。
- 自动化脚本：在“工具 → 自动化脚本”新建或导入 PowerShell（`.ps1`）和 Python（`.py`）脚本。两种语言均可向选定的 SSH 或串口会话发送命令，分别使用 `SendCommand "status"` 和 `SendCommand("status")`。支持后台运行、定向停止、实时输出及可选日志。导入的脚本保存到原文件。
- Python 脚本需要本机安装 Python 3.7 或以上的 Python 3 版本，新安装推荐 Python 3.14。绿色版不含 Python。ShellXu 可自动检测已安装的解释器，也可手动选择 `python.exe`（包括虚拟环境）；脚本需要第三方库时请安装到所选环境。
- 外观：Solarized Dark、One Monokai、Solarized Light、GitHub Light、淡绿护眼、中性灰、经典灰、Sublime Classic、Sublime Spectrum 和 Monokai Pro统一作用于整个应用；支持字体、字号、0–9,999,999 行终端缓冲、全局壁纸及透明度、侧栏宽度及折叠状态、窗口位置/尺寸/最大化恢复。
- 标签拖动：在标签栏内左右拖动可排序；拖到终端区或标签栏右侧边缘可左右分屏，Esc 取消拖动。
- 自定义颜色：在“偏好设置 → 自定义颜色…”中调整当前主题的终端颜色和界面文字，或基于已有主题新建、重命名及删除自定义主题；支持 HEX/RGB、即时预览、单项和整套重置。保存后应用并随配置导入导出，取消则丢弃本次调色。
- 日志：通过顶部菜单统一启停所有会话并设置保存目录；每行固定添加精确到毫秒的日期和时间，新建会话自动继承。日志以 UTF-8 尽快刷新到文件，保存接收输出并去除 ANSI/OSC/DCS 控制序列，文件错误不影响连接。

双击左侧会话连接，或通过会话右侧菜单操作。SSH 没有保存凭据时会先打开连接表单。

| 操作                    | 快捷键                               |
| ----------------------- | ------------------------------------ |
| 复制选中文本            | Ctrl+Shift+C                         |
| 粘贴                    | Ctrl+Shift+V / Ctrl+V / Shift+Insert |
| 搜索终端                | Ctrl+Shift+F                         |
| 下一个 / 上一个搜索结果 | Enter / Shift+Enter                  |
| 关闭搜索                | Esc                                  |
| 发送中断                | Ctrl+C                               |

多行粘贴显示原生预览确认；取消时不发送。串口的本地回显只在终端显示，不额外写入接收日志。

## 自动化脚本的会话输入和输出

Python 和 PowerShell 脚本均使用运行时选定的会话。

| Python                                         | PowerShell                                                     | 行为                                                                                                                                                                 |
| ---------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SendCommand(text)`                            | `SendCommand -Text $text`                                      | 发送命令并自动追加回车。                                                                                                                                             |
| `SendText(text)`                               | `SendText -Text $text`                                         | 保留传入字符和换行，按会话编码发送，返回发送前的输出游标。                                                                                                           |
| `ReadOutput(from_cursor)`                      | `ReadOutput -FromCursor $cursor`                               | 读取游标以来的设备输出，返回 `text` 和 `nextCursor`。省略游标从本次运行开始读取。                                                                                    |
| `WaitForOutput(text, timeout_ms, from_cursor)` | `WaitForOutput -Text $text -TimeoutMs $ms -FromCursor $cursor` | 按原文等待标记，默认 5 秒。匹配时返回 `matched`、标记之前的 `text` 和标记之后的 `nextCursor`。超时返回 `matched: false` 及已收到的输出。省略游标时只等调用后的输出。 |

将 `SendText` 的返回值传给 `WaitForOutput`，即可接住设备立即返回的响应。连续读取时传入上次返回的 `nextCursor`。游标仅在该次运行中有效，过旧的游标会报错。设备输出会过滤 ANSI 控制序列，保留换行。

## 数据与凭据

`config.json` 是带版本号的连接配置、显示设置、窗口布局及已信任主机指纹；写入使用串行队列和临时文件重命名，损坏时拒绝静默覆盖。普通配置不接受密码和口令字段。

勾选记住后，凭据保存在当前 Windows 用户的凭据管理器中，目标名称为 `ShellXu/<配置 UUID>`。密码通过子进程管道传递，不放在命令行参数或临时脚本文件中。私钥只记录文件路径。复制会话不复制凭据；删除会话同时删除已保存凭据。修改 SSH 主机、用户名或认证方式时，旧凭据失效，需重新输入。

指纹变化时不会提供“一键忽略”。核实服务器确实重建后，可先关闭程序并备份配置，再删除 `knownHosts` 中对应的 `[主机]:端口` 条目，下次连接重新核实指纹。

## 验证范围

自动化覆盖本机真实 SSH 服务的三种认证、指纹验证、控制字符、PTY 尺寸、5 会话隔离、重连与日志；串口使用官方 MockBinding 覆盖字节收发、占用、Break 和错误断开。Windows 凭据管理器使用真实系统 API 验证 Unicode 保存/读取/删除。

桌面测试覆盖配置增删改查、持久化、串口表单与无效设备提示、5 个真实 SSH 标签、输入、搜索、多行粘贴取消、日志、重连与渲染沙箱。测试输出位于 `test-results`，不加入 Git。

物理 COM 设备热插拔，以及真实 Linux 的 `vim` / `top` 仍需硬件与目标主机手动验收；底层终端和 SSH PTY 功能已实现。首版未包含 SFTP、Telnet、跳板机、端口转发、分屏、批量执行、脚本或云同步。

扩展协议与代码结构见 [架构说明](docs/architecture.md)。

## 智能体控制

「工具 → 智能体控制」可临时启用本机 MCP / 命令行接口。支持列出已有连接、独占获取指定会话、发送命令/按键及按游标读取输出；状态栏可一键接管。默认关闭，重启不保留授权。
绿色包附带 `ShellXuAgent.cmd`，复用自带运行时，无需安装 Node.js。配置与权限边界见 [智能体控制使用说明](docs/agent-control.md)。
