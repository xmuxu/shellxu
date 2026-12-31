# 集成测试

在仓库根目录运行 `cargo test --release --locked`。有两项测试需要外部环境，默认跳过。

## SSH 回环

安装 Node.js 和 pnpm 后，在仓库根目录执行以下命令。测试会在本机启动临时 SSH 服务，验证身份认证、窗口大小同步和命令往返。

```powershell
pnpm --dir tests install
cargo test --locked --release --no-run
$test = Get-ChildItem .\target\release\deps\shellxu_gpui-*.exe |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
pnpm --dir tests exec tsx ssh-loopback.ts $test.FullName
```

## ZMODEM

准备名为 Ubuntu 的 WSL 发行版并在其中安装 lrzsz。测试在临时目录中双向传输两个文件。

```powershell
cargo test --release --locked zmodem::tests::lrzsz -- --ignored
```

## MCP 串口

该脚本会向设备发送命令和按键，并断开后重连串口。请只使用可中断的测试设备。先在独立的 ShellXu 实例中启用日志和智能体控制，连接 Linux 设备并确保已进入可输入命令的 Shell。安装上面的测试依赖后，按实际路径、端口和波特率调整以下命令。

```powershell
$dir = (Resolve-Path .\release\win-unpacked).Path
node .\tests\mcp-serial-test.mjs "$dir\ShellXu.exe" "$dir\ShellXuData" COM3 1500000 --test-serial
```
