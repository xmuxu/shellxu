# 架构与扩展

## 分层

```text
React 工作台 / 连接编辑器 / xterm.js
                 │ 类型化 Bridge（preload，白名单 IPC）
                 ▼
SessionManager：状态、取消、编码、背压、日志、主机验证
        │                         │
TransportRegistry            ConfigStore / CredentialVault
   ├─ SshAdapter              原子 JSON / Windows Credential Manager
   └─ SerialAdapter
```

`src/shared/model.ts` 定义持久化的 `Profile` 联合类型、Zod 运行时校验、运行状态、事件和 Bridge 接口。保存的配置与运行时 ID 分离，同一配置可打开多个独立终端。

`src/main/transports` 仅负责协议连接与字节读写，不依赖 Electron、UI、凭据存储或终端渲染。`Transport` 统一 write/close/pause/resume，并通过可选 resize/sendBreak 表达协议能力。适配器收到 AbortSignal、初始尺寸、临时凭据以及数据、关闭、主机验证回调。注册表拒绝重复协议。

`SessionManager` 每次连接使用新的 generation 和 AbortController，拒绝取消后迟到的连接或数据。每个会话拥有独立的 decoder、transport、日志流和内存凭据；重连保留当前会话凭据，关闭后清除。断线不会自动重连或补发输入。

远端输出是非可信数据，只交给 xterm.js，不能注入 HTML。传输层在未处理输出超过 256 Ki 字符时暂停，xterm 写入回调经受限 IPC 确认，积压降到 64 Ki 以下后恢复。后台标签保留终端实例并继续处理输出，切换标签不会丢失内容。

日志使用有状态的转义序列过滤器，能处理跨分块的 CSI/OSC/DCS。磁盘失败或日志积压超过 4 MiB 时仅停止日志。日志不含应用发送的输入，但设备返回的内容会按收到的内容记录。

## 扩展新协议

1. 在 `Profile` 的 Zod 联合类型中加入新协议和最少连接参数，保持已有配置字段兼容。
2. 实现独立 `TransportAdapter`，在主进程的 `TransportRegistry` 注册。不要在工作台或会话管理器内复制协议实现。
3. 为连接编辑器增加参数区域和协议图标，复用保存、会话和终端流程。新增可选能力时先扩展类型化 Bridge，并在主进程做运行时校验。
4. 为适配器加入集成/模拟测试，复用会话隔离和取消测试；只有持久化格式发生不兼容变更才增加版本迁移。

文件传输、端口转发等功能应作为独立服务扩展，共用配置与凭据接口，避免耦合到终端字节流。

## Electron 边界

渲染进程禁用 Node.js，启用 sandbox 和 contextIsolation；preload 不公开通用 invoke。主进程同时验证请求 WebContents、主 frame 和页面来源，并对参数使用 Zod 校验。禁止页面导航、新窗口、下载和额外权限。构建产物只有本地资源，带限制性 CSP。

主进程配置、凭据、日志及通信服务均不依赖 React，便于独立测试和替换。Windows 凭据管理器通过固定 PowerShell/C# Win32 API 桥接调用，秘密仅经过 stdin/stdout 管道；不动态拼接用户命令，不转发可能包含请求数据的系统诊断输出。

## 提交约定

每个独立功能分别提交，修复与格式化单独提交；提交前执行匹配风险的测试。依赖锁文件加入 Git，node_modules、运行数据、测试产物、私钥与发布目录不加入 Git。当前仓库提交身份仅在本地配置，不修改全局 Git 设置。

## 参考接口

- [Electron 安全边界](https://www.electronjs.org/docs/latest/tutorial/security)
- [ssh2 协议客户端](https://github.com/mscdex/ssh2)
- [serialport](https://serialport.io/docs/)
- [xterm.js](https://xtermjs.org/docs/)
