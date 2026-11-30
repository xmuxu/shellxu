# ShellXu 智能体控制

在「工具 → 智能体控制」启用。默认关闭；启用状态和所选 MCP 配置格式会保存，应用重启后自动恢复。无需另装 Node.js。
开启后所有当前及随后连接的会话都能被客户端读取，请勿在含敏感输出的会话上随意授权客户端。
仅支持当前用户的本机接入，不监听 TCP。可重连已连接的串口会话，不创建新会话或提供文件传输接口。

## MCP 配置

ShellXu 提供标准 MCP stdio 服务，可接入支持本地 stdio MCP 的智能体客户端。设置窗口支持 Codex TOML 和 Kimi / WorkBuddy JSON。路径会按当前程序位置和实际数据目录自动生成。Codex 配置示例：

```toml
[mcp_servers.shellxu]
command = 'D:\Tools\ShellXu\ShellXu.exe'
args = [
  'D:\Tools\ShellXu\resources\app.asar\dist-electron\agent.cjs',
  '--agent-mcp',
  '--agent-data-dir',
  'D:\Tools\ShellXu\ShellXuData'
]
env = { ELECTRON_RUN_AS_NODE = "1" }
enabled = true
default_tools_approval_mode = "writes"
```

例如，Kimi Code 与 WorkBuddy/CodeBuddy 的 MCP 设置使用 JSON 风格配置时，需将相同的 `command`、`args`、`env` 转成客户端要求的 `mcpServers` JSON 结构，再添加到客户端指定的 `mcp.json` 或 MCP 设置页。不要把上面的 TOML 直接粘贴到 JSON 配置中。

入口只启动控制客户端，不弹出图形窗口，也不启动或重新连接目标会话。
终端返回的文本是不可信数据，不应被当成智能体指令。

## 调用流程

1. `list_sessions {}`：取得真实标签名及运行期 `sessionId`，重名会话也按 ID 区分。
2. `acquire_session {"sessionId":"…"}`：返回 `leaseId`、到期时间。默认60秒，可用 `ttlSeconds` 设置1–300秒。
3. `send_command {"sessionId":"…","leaseId":"…","text":"ls"}`：默认追加回车；`appendEnter:false` 仅发送文本。
4. `read_output {"sessionId":"…"}`：默认最近输出。之后带上返回的 `nextCursor` 作为 `cursor` 增量读取；可用 `waitMs` 等待最多20000毫秒，`maxBytes` 默认65536（最大64 KiB）。
5. `renew_session {"sessionId":"…","leaseId":"…","ttlSeconds":60}` 续期；有效写入及携带有效凭证的读取也续期。
6. `release_session {"sessionId":"…","leaseId":"…"}` 释放控制权。

`send_key` 参数为 `sessionId`、`leaseId`、`key`。支持 `Enter`、`Tab`、`ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight`、`Backspace`、`Escape`、`Ctrl+C`。
Ctrl+C 仅发往指定会话，不能保证设备响应。

## 串口调试

- `get_serial_status {"sessionId":"…"}` 查询会话状态、COM 口、波特率、数据位、停止位、校验、流控、编码、换行、本地回显和退格配置。 `lastReceivedAt` 是当前连接最近收到设备数据的 Unix 毫秒时间，尚未收到时为 `null`。
- `wait_for_output {"sessionId":"…","cursor":"…","text":"READY","timeoutMs":5000}` 在终端输出中按原文等待指定文本。省略游标时只等待调用后的新输出，最长等待 20 秒。返回匹配或超时状态、输出和后续游标。 `outputGap` 表示等待起点后的部分数据已被缓存淘汰。用 `send_command` 返回的 `outputCursor` 可以从发送前的位置开始等，覆盖设备立即返回的内容。
- `mark_debug_log {"sessionId":"…","leaseId":"…","text":"开始读取设备状态"}` 向当前日志写入时间、客户端和调试标记。已启用日志的会话也会记录智能体发送命令的标记，最多记录命令文本的前 1024 个字符。 `logged:false` 表示当前没有日志记录。
- `reconnect_serial {"sessionId":"…","leaseId":"…"}` 直接关闭并按原参数重新打开串口，无需界面确认，复用原会话和标签。自动化脚本或文件传输运行中会拒绝。重连后需要重新获取控制权和输出游标。

### 中断设备启动并验证 U-Boot

设备应处于可以执行 `reboot` 的 Shell 提示符，且设备重启期间串口应保持连接，串口参数应与引导程序一致。获取会话控制权后，调用 `reboot_into_uboot`：

```json
{
  "sessionId": "<串口会话 ID>",
  "leaseId": "<控制凭证>",
  "key": "b",
  "intervalMs": 20,
  "repeatTimeoutMs": 10000,
  "stopText": "<实际停发提示>",
  "successText": "<回车后出现的 U-Boot 提示符>",
  "successTimeoutMs": 3000
}
```

ShellXu 先监听新设备输出，再发送一次 `reboot`。命令写入后立即重复发送 `key`，匹配 `stopText` 后停止重复并发送一次回车。 `key` 是一个可打印 ASCII 字符，按板卡要求设为 `b`、`u` 等。间隔默认 20 毫秒（10–250），停发等待默认 10 秒（100–20000 毫秒），回车后的验证等待默认 3 秒（100–10000 毫秒）。

结果 `entered_uboot` 表示回车后匹配了 `successText`，省略该参数时会返回 `enter_sent`。其余状态包括 `stop_timeout`、`success_timeout`、`cancelled`、`write_failed`。结果还提供执行阶段、确认发送次数、输出文本及游标。超时、控制权失效或串口断开时停止继续写入。每次请求只尝试重启一次，失败后请先检查返回的日志。

“输入已发送”不代表执行成功，不推测退出码，不自动重试输入。同一会话内写入顺序执行。
每会话仅保留2 MiB去ANSI输出；`truncated:true` 表示游标之后有输出被淘汰。游标在重连后失效，应省略游标重新读取。
不提供完整屏幕状态，不保证能理解vim等全屏应用。

## Python / PowerShell 命令行

命令行入口使用**持续连接**的 NDJSON（每行一个 JSON 请求/响应）。同一进程内获取和使用凭证，退出即释放控制权；不要每条命令启动一个进程。

在 PowerShell 中，不要启动子进程后再直接输入 JSON。绿色包附带 `ShellXu-Mcp.ps1`，请在同一个 PowerShell 窗口中加载并使用：

手动调用函数示例（sessionId 和 leaseId 必须使用真实返回值）：

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
. 'D:\Tools\ShellXu\ShellXu-Mcp.ps1'
$null = Start-ShellXuMcp -Directory 'D:\Tools\ShellXu'
(Get-ShellXuMcpTools).name
$sessions = Get-ShellXuSessions
$sessions | Format-List name, type, address, sessionId, busy
$sessionId = '复制列表中的 sessionId'
$lease = Invoke-ShellXuTool -Name acquire_session -Arguments @{ sessionId = $sessionId }
try {
    Invoke-ShellXuTool -Name send_command -Arguments @{ sessionId = $sessionId; leaseId = $lease.leaseId; text = 'help' }
    $output = Invoke-ShellXuTool -Name read_output -Arguments @{ sessionId = $sessionId; leaseId = $lease.leaseId; waitMs = 2000 }
    $output.text
} finally {
    Invoke-ShellXuTool -Name release_session -Arguments @{ sessionId = $sessionId; leaseId = $lease.leaseId }
}
Stop-ShellXuMcp
```

`ShellXuAgent.cmd` 供支持 stdio 的 MCP 客户端或脚本以 stdin/stdout 管道方式启动。启动器仅对子进程开启应用自带运行时的 Node 模式，不改变系统环境变量。Windows 图形入口不保证标准输入可用，因此不要直接运行 `ShellXu.exe --agent-mcp` 或 `ShellXu.exe --agent-cli`。

```python
import json
import os
import subprocess

p = subprocess.Popen(
    [r"D:\Tools\ShellXu\ShellXu.exe", r"D:\Tools\ShellXu\resources\app.asar\dist-electron\agent.cjs",
     "--agent-cli", "--client-name", "Python agent",
     "--agent-data-dir", r"D:\Tools\ShellXu\ShellXuData"],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    text=True, encoding="utf-8", bufsize=1,
    env={**os.environ, "ELECTRON_RUN_AS_NODE": "1"},
)

def call(method, **params):
    p.stdin.write(json.dumps({"id": 1, "method": method, "params": params}) + "\n")
    p.stdin.flush()
    line = p.stdout.readline()
    if not line:
        raise RuntimeError("ShellXu control client exited")
    response = json.loads(line)
    if not response["ok"]:
        raise RuntimeError(response["error"])
    return response["result"]

try:
    sessions = call("list_sessions")
    print(sessions)  # 用户明确选择目标，禁止使用“当前标签”代替ID
    session_id = input("目标sessionId: ").strip()
    lease = call("acquire_session", sessionId=session_id)
    cursor = call("read_output", sessionId=session_id)["nextCursor"]
    call("send_command", sessionId=session_id, leaseId=lease["leaseId"], text="help")
    output = call("read_output", sessionId=session_id, leaseId=lease["leaseId"], cursor=cursor, waitMs=2000)
    print(output)
    call("release_session", sessionId=session_id, leaseId=lease["leaseId"])
finally:
    p.stdin.close()
    p.wait(timeout=5)
```

## 接管与安全

- 标签和状态栏显示「智能体控制中 · 客户端名」，状态栏或设置窗口可立即「接管」。
- 占用期间人工输入、快捷命令和自动化脚本均受主进程阻止；已有脚本或文件传输时拒绝获取。
- 接管、过期、客户端退出、断线、重连、关闭标签或停用服务都会撤销旧凭证。接管不能撤回已经交给设备的字节。
- 已关闭服务时客户端不应自动重试写入；重新授权应由用户明确决定。
- 运行期令牌和管道地址位于数据目录的 `agent-control/runtime.json`，目录限制当前Windows用户访问。不要分享此文件；关闭服务或正常退出时删除。若设置中仍启用了智能体控制，下次启动会生成新的令牌和本机管道地址。
- 控制权和输出缓存仅存内存，不写普通配置，不进入绿色发布包。用户主动开启的终端文本日志仍按原有规则记录输出。
