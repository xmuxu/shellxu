# ShellXu

[简体中文](README.md) · **English**

ShellXu is a portable terminal for Windows x64, built with Rust and GPUI. Debug serial devices, connect to SSH servers, and run local shells in one window. You can also automate connected sessions with scripts or a local Model Context Protocol (MCP) client.

## Getting started

1. Download the file ending in `win-x64-portable.zip` from the [latest release](https://github.com/xmuxu/shellxu/releases/latest).
2. Extract the entire `ShellXu` folder to a location you can write to, then run `ShellXu.exe`. You don't need Node.js or Rust to run the app.
3. Select **New Connection** and choose SSH, Serial Port, Local Terminal, or Serial Debugger. To switch the interface to English, go to **View → Preferences → Interface Language** (视图 → 偏好设置 → 界面语言).

**Upgrading from 0.3.x?** Export your configuration from the old version and back up `ShellXuData`. Extract the new version into a separate folder, then select **Session → Import Configuration**. The export excludes passwords, private key passphrases, and environment variables. Verify host fingerprints again and check the paths to your scripts, private keys, and logs. See the [migration guide](docs/usage.md) (in Chinese).

## Features

| Area | What you can do |
| --- | --- |
| Serial Debugger | Inspect text, HEX, or HEX + ASCII. Filter RX/TX, repeat a packet, loop presets, append a Modbus CRC, send raw files, and record incoming bytes. |
| Serial | Configure baud rate, data bits, parity, flow control, encoding, line endings, and local echo. Drag and drop files to transfer them. |
| SSH | Sign in with a password or private key, verify host fingerprints, synchronize terminal dimensions, and transfer files with ZMODEM. |
| Local shells | Run Windows PowerShell and CMD, plus PowerShell 7, WSL, and Git Bash if installed. |
| Workspace | Group sessions, reorder tabs, split panes, search output, create quick commands, highlight keywords, and customize themes. |
| Logging | Choose a log folder, omit blank lines, and start a new file at midnight. |
| Automation | Run PowerShell or Python scripts in the background and save each run's output separately. Python scripts require a local installation of Python 3.7 or later. |
| Agent control | Use MCP to list sessions, send commands, wait for output, and debug serial devices. |

Press `Ctrl+Shift+F` to search terminal output. Use `Ctrl+Tab` and `Ctrl+Shift+Tab` to switch tabs. Hold `Ctrl` and scroll the mouse wheel to adjust the terminal font size.

## Serial Debugger

Select **Serial Debugger** on the home screen. To reuse an open port, choose **Serial Debugger** from the serial tab’s **…** menu. In the send editor, Enter inserts a line break and Ctrl+Enter sends. Click a traffic row to copy HEX, Shift+click to copy text, or double-click to load the bytes into the editor.

New sessions default to text in both directions and CRLF on send. Click a preset to send its saved bytes once without changing the editor. Right-click to edit its name and payload or to delete it. Repeat and Loop queue both use the interval shown when you start sending. Stop and restart to apply a new interval.

Export uses the current view, filters and timestamp setting. To capture incoming bytes without formatting, start a BIN recording.

Pausing freezes the display while reception continues. The live view retains up to 4 MiB or 32,768 rows. Use **Record BIN** for a longer capture of incoming bytes. File sends transmit raw bytes without framing. Reconnecting does not restart a send.

## Agent control

Open **Tools → Agent Control**, enable the service, and select the configuration format for your MCP client. Copy the generated configuration into the client. If you move ShellXu, generate a new configuration so the paths stay current.

Only grant access to trusted clients. Once enabled, authorized local clients can read output from connected sessions and request control of a session.

See [MCP configuration, tool calls, and PowerShell examples](docs/agent-control.md) (in Chinese).

## Build from source

On Windows x64, install the stable Rust MSVC toolchain, Visual Studio C++ Build Tools, and the Windows SDK. Close any ShellXu instance using the target executable before packaging. Run these commands in PowerShell from the repository root.

```powershell
cargo test --locked --release
cargo build --locked --release
.\scripts\package.ps1
& .\release\win-unpacked\ShellXu.exe
```

The packaging script creates `release/ShellXu-<version>-win-x64-portable.zip` with the executable and a combined license file. It excludes user settings, credentials, and logs.

## Repository layout

- `src/` contains the terminal, session, file transfer, automation, MCP, and UI code. Unit tests live alongside their modules.
- `assets/` holds the application icons. `app.rc` and `build.rs` embed Windows resources.
- `scripts/` contains packaging, benchmarking, and icon generation scripts, plus a PowerShell MCP client.
- `tests/` contains [optional integration tests](tests/README.md) (instructions in Chinese). Only the external test tools use Node.js.
- `docs/` contains the user guide and MCP documentation.

## License

ShellXu is available under the [MIT License](LICENSE). See the [Lucide license](LUCIDE-LICENSE) for the UI icons.
