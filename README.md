# ShellXu

**简体中文** · [English](README.en.md)

ShellXu 是一款面向 Windows x64 的便携终端，用 Rust 和 GPUI 构建。你可以在同一窗口调试串口设备、登录 SSH 服务器、打开本地命令行，也可以用脚本或 MCP 客户端操作已连接的会话。

## 下载和使用

1. 从 [GitHub Releases](https://github.com/xmuxu/shellxu/releases/latest) 下载以 `win-x64-portable.zip` 结尾的绿色包。
2. 将整个 `ShellXu` 文件夹解压到有写入权限的位置，运行 `ShellXu.exe`。无需安装 Node.js 或 Rust。
3. 点击「新建连接」，选择 SSH、串口、本地终端或串口调试助手。界面语言可在「视图 → 偏好设置」中切换。

**从 0.3.x 升级**时，建议先在旧版导出配置并备份 `ShellXuData`。将新版解压到新目录，再通过「会话 → 导入配置」迁移。密码、私钥口令和环境变量不随导出文件迁移。请重新核对主机指纹，并检查脚本、私钥和日志路径。详见[使用与迁移指南](docs/usage.md)。

## 主要功能

| 场景 | 功能 |
| --- | --- |
| 串口调试助手 | 文本和 HEX 收发、按方向筛选、定时发送、循环指令、CRC16 Modbus、原始文件发送和接收录制。详见[操作指南](docs/usage.md#串口调试助手) |
| 串口终端 | 波特率、数据位、校验、流控、编码、换行和回显设置，拖放文件传输 |
| SSH | 密码和私钥认证、主机指纹核对、窗口尺寸同步、ZMODEM 文件传输 |
| 本地终端 | Windows PowerShell、CMD，以及已安装的 PowerShell 7、WSL 和 Git Bash |
| 工作台 | 会话分组、标签拖动、分屏、搜索、快捷命令、关键词高亮和自定义主题 |
| 日志 | 指定保存目录、去除空行、每日零点创建新文件 |
| 自动化 | PowerShell 和 Python 脚本、后台运行、单独保存运行输出。Python 脚本需要本机安装 Python 3.7 或更高版本 |
| 智能体控制 | 通过本机 MCP 查看会话、发送命令、等待输出和执行串口调试操作 |

按 `Ctrl+Shift+F` 搜索终端内容，按 `Ctrl+Tab` 或 `Ctrl+Shift+Tab` 切换标签。按住 Ctrl 滚动鼠标滚轮可调整终端字号。

## 智能体控制

在「工具 → 智能体控制」中启用服务，选择客户端配置格式并复制到 MCP 客户端。移动程序后需要重新生成配置。开启后，获准接入的本机客户端能够读取已连接会话的输出并申请控制权。请只授权可信客户端。

详见 [MCP 配置、调用流程和 PowerShell 示例](docs/agent-control.md)。

## 从源码构建

在 Windows x64 上安装 Rust stable 的 MSVC 工具链、Visual Studio C++ Build Tools 和 Windows SDK。在仓库根目录打开 PowerShell，执行以下命令。

```powershell
cargo test --locked --release
cargo build --locked --release
.\scripts\package.ps1
& .\release\win-unpacked\ShellXu.exe
```

打包前请退出正在使用目标文件的 ShellXu 实例。脚本将可执行文件和合并后的许可证打入 `release/ShellXu-<版本>-win-x64-portable.zip`，不包含用户配置、凭据或日志。

## 仓库结构

- `src/` 包含终端、会话、传输、自动化、MCP 和界面代码，单元测试与对应模块放在一起。
- `assets/` 保存应用图标，`app.rc` 和 `build.rs` 负责嵌入 Windows 资源。
- `scripts/` 包含打包、性能测试、图标生成和 PowerShell MCP 客户端。
- `tests/` 提供[可选集成测试](tests/README.md)，仅这些外部测试工具使用 Node.js。
- `docs/` 包含使用指南和智能体接口说明。

## 许可证

ShellXu 使用 [MIT 许可证](LICENSE)。界面图标的授权说明见 [Lucide 许可证](LUCIDE-LICENSE)。
