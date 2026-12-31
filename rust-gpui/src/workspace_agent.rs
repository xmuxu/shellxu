use super::*;
use crate::{
    agent::{self, Request, ResultValue, uuid},
    automation::Output,
    locale::tr,
};
use gpui_kit::{ClickEvent, ClipboardItem, Div, StatefulInteractiveElement};
use serde_json::{Value, json};

pub(super) struct Lease {
    owner: std::sync::Arc<()>,
    client: String,
    name: String,
    key: String,
    ttl: u64,
    expires: Instant,
}
impl Lease {
    fn renew(&mut self) {
        self.expires = Instant::now() + Duration::from_secs(self.ttl)
    }
    fn expiry(&self) -> u64 {
        chrono::Utc::now().timestamp_millis() as u64
            + self
                .expires
                .saturating_duration_since(Instant::now())
                .as_millis() as u64
    }
}
pub(super) struct Control {
    pub id: String,
    pub lease: Option<Lease>,
    pub output: Output,
    epoch: String,
    pub last_received: Option<i64>,
    pub reconnect: Option<flume::Sender<ResultValue>>,
}
impl Default for Control {
    fn default() -> Self {
        Self {
            id: uuid(),
            lease: None,
            output: Output::default(),
            epoch: uuid(),
            last_received: None,
            reconnect: None,
        }
    }
}
impl Control {
    pub(super) fn reset(&mut self) {
        self.lease = None;
        self.epoch = uuid();
        self.output = Output::default();
        if let Some(reply) = self.reconnect.take() {
            let _ = reply.try_send(Err("RECONNECT_FAILED: 连接已取消".into()));
        }
    }
}
impl Session {
    pub(super) fn serial_status(&self) -> ResultValue {
        let Some(Target::Serial {
            port,
            baud,
            options,
        }) = &self.target
        else {
            return Err("NOT_SERIAL: 会话不是串口".into());
        };
        let state = match self.status {
            Status::Idle => "disconnected",
            Status::Connected => "connected",
            Status::Connecting => "connecting",
            Status::Disconnecting => "disconnecting",
            Status::Failed(_) => "failed",
        };
        let mut value = json!({"sessionId":self.control.id,"port":port,"state":state,"baudRate":baud,
            "dataBits":options.data_bits,"stopBits":options.stop_bits,"parity":options.parity,
            "flowControl":options.flow_control,"encoding":options.encoding,"newline":options.newline,
            "localEcho":options.local_echo,"backspace":options.backspace,"lastReceivedAt":self.control.last_received});
        if let Status::Failed(e) = &self.status {
            value["error"] = json!(e);
        }
        Ok(value)
    }
    fn marker(&self, action: &str, text: &str) -> ResultValue {
        let at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let printable = |s: &str| json!(s.replace(char::is_control, " ")).to_string();
        if let Some(log) = &self.logger {
            let client = &self.control.lease.as_ref().ok_or("LEASE_REVOKED")?.name;
            let line = format!(
                "\r\n[智能体 {at} {}] {action} {}\r\n",
                printable(client),
                printable(text)
            );
            log.push(line.as_bytes())?;
        }
        Ok(
            json!({"logged":self.logger.is_some(),"at":at,"sessionId":self.control.id,"outputCursor":self.control.output.end_cursor(&self.control.epoch)}),
        )
    }

    pub(super) fn revoke(&mut self, cx: &mut Context<Workspace>) {
        if self.control.lease.take().is_some() {
            self.terminal.update(cx, |t, cx| {
                t.occupied = false;
                t.input_error = None;
                cx.notify()
            });
            cx.notify();
        }
    }
}
impl Workspace {
    pub(super) fn service(&mut self, enable: bool, cx: &mut Context<Self>) {
        self.server = None;
        self.clients.clear();
        for s in &mut self.sessions {
            s.revoke(cx);
            s.control.reset();
        }
        if !enable {
            cx.notify();
            return;
        }
        let (tx, rx) = flume::bounded(64);
        match agent::start(&data_directory(), tx) {
            Err(e) => self.operation_error = Some(e.to_string()),
            Ok(server) => {
                let epoch = server.epoch.clone();
                self.server = Some(server);
                cx.spawn(async move |weak: WeakEntity<Self>, cx: &mut AsyncApp| {
                    while let Ok(req) = rx.recv_async().await {
                        if weak
                            .update(cx, |v, cx| {
                                if v.server.as_ref().is_none_or(|s| s.epoch != epoch) {
                                    return false;
                                }
                                let result = v.handle_agent(&req, cx);
                                if !matches!(&result, Ok(Value::Null)) {
                                    let _ = req.result.try_send(result);
                                }
                                true
                            })
                            .ok()
                            != Some(true)
                        {
                            break;
                        }
                    }
                })
                .detach();
                let epoch = self.server.as_ref().unwrap().epoch.clone();
                cx.spawn(async move |weak: WeakEntity<Self>, cx: &mut AsyncApp| {
                    loop {
                        cx.background_executor()
                            .timer(Duration::from_millis(250))
                            .await;
                        if weak
                            .update(cx, |v, cx| {
                                if v.server.as_ref().is_none_or(|s| s.epoch != epoch) {
                                    return false;
                                }
                                for s in &mut v.sessions {
                                    if s.control
                                        .lease
                                        .as_ref()
                                        .is_some_and(|l| l.expires <= Instant::now())
                                    {
                                        s.revoke(cx)
                                    }
                                }
                                true
                            })
                            .ok()
                            != Some(true)
                        {
                            break;
                        }
                    }
                })
                .detach();
            }
        }
        cx.notify()
    }
    fn handle_agent(&mut self, req: &Request, cx: &mut Context<Self>) -> ResultValue {
        let args = &req.args;
        let method = req.method.as_str();
        if method == "disconnect" {
            self.clients.remove(&req.client);
            for s in &mut self.sessions {
                if s.control
                    .lease
                    .as_ref()
                    .is_some_and(|l| l.client == req.client)
                {
                    s.revoke(cx)
                }
            }
            cx.notify();
            return Ok(Value::Null);
        }
        if self
            .clients
            .insert(req.client.clone(), req.name.clone())
            .is_none()
        {
            cx.notify()
        }
        if method == "list_sessions" {
            let mut sessions = Vec::new();
            for s in &mut self.sessions {
                if s.status != Status::Connected {
                    continue;
                }
                if s.control
                    .lease
                    .as_ref()
                    .is_some_and(|l| l.expires <= Instant::now())
                {
                    s.revoke(cx);
                }
                let Some(target) = &s.target else {
                    continue;
                };
                let (kind, address) = match target {
                    Target::Serial { port, .. } => ("serial", port.clone()),
                    Target::Ssh {
                        username,
                        host,
                        port,
                        ..
                    } => ("ssh", format!("{username}@{host}:{port}")),
                    Target::Local { shell, .. } => ("local", shell.code().to_owned()),
                };
                let mut view = json!({
                    "sessionId":s.control.id,"name":s.name,"type":kind,"address":address,
                    "busy":s.job.is_some()||s.terminal.read(cx).transfer_busy()
                });
                if let Some(l) = &s.control.lease {
                    view["control"] = json!({"clientName":l.name,"expiresAt":l.expiry()});
                }
                sessions.push(view);
            }
            return Ok(Value::Array(sessions));
        }
        let s = self
            .sessions
            .iter_mut()
            .find(|s| args["sessionId"] == s.control.id)
            .ok_or("SESSION_DISCONNECTED: 会话未连接")?;
        if method == "get_serial_status" {
            return s.serial_status();
        }
        if s.status != Status::Connected {
            return Err("SESSION_DISCONNECTED: 会话未连接".into());
        }
        if s.control
            .lease
            .as_ref()
            .is_some_and(|l| l.expires <= Instant::now())
        {
            s.revoke(cx)
        }
        let ttl = args["ttlSeconds"].as_u64().unwrap_or(60).clamp(1, 300);
        if method == "acquire_session" {
            if s.control.lease.is_some() {
                return Err("SESSION_OWNED: 会话已有智能体占用，请释放原控制权".into());
            }
            if s.job.is_some() || s.terminal.read(cx).busy() {
                return Err("SESSION_BUSY: 自动化脚本或文件传输正在运行".into());
            }
            let mut lease = Lease {
                owner: std::sync::Arc::new(()),
                key: uuid(),
                client: req.client.clone(),
                name: req.name.clone(),
                ttl,
                expires: Instant::now(),
            };
            lease.renew();
            let response =
                json!({"sessionId":s.control.id,"leaseId":lease.key,"expiresAt":lease.expiry()});
            s.control.lease = Some(lease);
            s.terminal.update(cx, |t, cx| {
                t.occupied = true;
                cx.notify()
            });
            cx.notify();
            return Ok(response);
        }
        if method != "read_output" || !args["leaseId"].is_null() {
            let l = s
                .control
                .lease
                .as_mut()
                .filter(|l| l.client == req.client && args["leaseId"] == l.key)
                .ok_or("LEASE_REVOKED: 控制权无效、已过期或已被接管")?;
            if method == "renew_session" {
                l.ttl = ttl;
            }
            if args["_poll"] != true {
                l.renew();
            }
            if method == "renew_session" {
                return Ok(json!({"expiresAt":l.expiry()}));
            }
            if method == "release_session" {
                s.revoke(cx);
                return Ok(json!({"released":true}));
            }
        }
        if method == "read_output" {
            return s.control.output.read_bytes(&s.control.epoch, args);
        }
        if s.job.is_some() || s.terminal.read(cx).transfer_busy() {
            return Err("SESSION_BUSY: 会话正在传输或运行脚本".into());
        }
        let text = args["text"].as_str().unwrap_or_default();
        if method == "boot_prepare" {
            if !matches!(s.target, Some(Target::Serial { .. })) {
                return Err("NOT_SERIAL: 此操作仅支持串口会话".into());
            }
            return s.marker(
                "启动中断",
                &format!("reboot · 按键 {}", args["key"].as_str().unwrap_or_default()),
            );
        }
        let data = match method {
            "send_command" => {
                if args["_boot"] != true {
                    let mut preview = String::from_utf16_lossy(
                        &text.encode_utf16().take(1024).collect::<Vec<_>>(),
                    );
                    if text.encode_utf16().count() > 1024 {
                        preview.push('…');
                    }
                    s.marker("发送命令", &preview)?;
                }
                let mut b = text.as_bytes().to_vec();
                if args["appendEnter"] != false {
                    b.push(13)
                }
                b
            }
            "send_key" => match args["key"].as_str().unwrap_or_default() {
                "Ctrl+C" => vec![3],
                "Enter" => vec![13],
                "Tab" => vec![9],
                "Backspace" => vec![match &s.target {
                    Some(Target::Serial { options, .. }) => options.backspace.code(false),
                    _ => 127,
                }],
                "Escape" => vec![27],
                "ArrowUp" => b"\x1b[A".to_vec(),
                "ArrowDown" => b"\x1b[B".to_vec(),
                "ArrowRight" => b"\x1b[C".to_vec(),
                "ArrowLeft" => b"\x1b[D".to_vec(),
                _ => return Err("Invalid key".into()),
            },
            "mark_debug_log" => return s.marker("标记", text),
            "reconnect_serial" => {
                let Some(Target::Serial {
                    port,
                    baud,
                    options,
                }) = &s.target
                else {
                    return Err("NOT_SERIAL: 会话不是串口".into());
                };
                s.commands
                    .try_send(Command::Connect(Port {
                        name: port.clone(),
                        baud: *baud,
                        options: options.clone(),
                    }))
                    .map_err(|_| "Queue unavailable")?;
                s.revoke(cx);
                s.control.reconnect = Some(req.result.clone());
                s.status = Status::Connecting;
                s.logger = None;
                s.terminal.update(cx, |t, cx| {
                    t.connected(false);
                    cx.notify()
                });
                cx.notify();
                return Ok(Value::Null);
            }
            "boot_start" if matches!(s.target, Some(Target::Serial { .. })) => b"reboot\r".to_vec(),
            "boot_start" => return Err("NOT_SERIAL: 此操作仅支持串口会话".into()),
            _ => return Err("Unknown action or unsupported session".into()),
        };
        let lease = s.control.lease.as_ref().ok_or("Control expired")?;
        let (reply, ack) = flume::bounded(1);
        s.commands
            .try_send(Command::Checked(serial::CheckedInput {
                bytes: data,
                owner: std::sync::Arc::downgrade(&lease.owner),
                expires: if args["_boot"] == true {
                    lease.expires.min(
                        Instant::now()
                            + Duration::from_millis(args["_writeMs"].as_u64().unwrap_or(5000)),
                    )
                } else {
                    lease.expires
                },
                reply,
            }))
            .map_err(|_| "Queue unavailable")?;
        let result = req.result.clone();
        let session_id = s.control.id.clone();
        let cursor = s.control.output.end_cursor(&s.control.epoch);
        cx.spawn(async move |_, _| {
            let status = ack
                .recv_async()
                .await
                .unwrap_or_else(|_| Err("Transport closed".into()));
            let _ = result.try_send(status.map(|_| json!({"sent":true,"sessionId":session_id,"outputCursor":cursor,"message":"输入已发送；不代表命令执行成功"})));
        })
        .detach();
        Ok(Value::Null)
    }
    pub(super) fn agent_ui(&self, cx: &mut Context<Self>) -> Div {
        let enabled = self.server.is_some();
        let exe = std::env::current_exe()
            .unwrap_or_default()
            .display()
            .to_string();
        let json_config = self.config.settings.agent_config_format == "json";
        let config = mcp_config(&exe, &data_directory().to_string_lossy(), json_config);
        let row = || div().flex().gap_2().items_center();
        let card = || {
            div()
                .flex()
                .flex_col()
                .gap_2()
                .rounded(px(7.))
                .p_3()
                .bg(crate::themes::rgb(0x22231e))
        };
        let close = |v: &mut Workspace,
                     _: &ClickEvent,
                     w: &mut Window,
                     cx: &mut Context<Workspace>| v.close_overlay(w, cx);
        let selected = |json| {
            if json_config == json {
                0xa6e22e
            } else {
                0x1c2533
            }
        };
        let ink = |json| {
            if json_config == json {
                0x20211c
            } else {
                0xc7c9bb
            }
        };
        div()
            .flex()
            .flex_col()
            .child(
                row()
                    .h(px(76.))
                    .px_6()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_size(px(10.))
                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                    .child("AGENT CONTROL"),
                            )
                            .child(
                                div()
                                    .text_size(px(22.))
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .child(tr("智能体控制")),
                            ),
                    )
                    .child(Self::dialog_close("agent-x").on_click(cx.listener(close))),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .p_5()
                    .bg(crate::themes::rgb(0x34352d))
                    .child(
                        card()
                            .child(
                                row()
                                    .justify_between()
                                    .child(
                                        div()
                                            .flex()
                                            .flex_col()
                                            .gap_1()
                                            .child(tr("本机控制"))
                                            .child(tr("仅限本机，重启后保留设置")),
                                    )
                                    .child(
                                        Self::button(
                                            "agent-toggle",
                                            tr(if enabled {
                                                "关闭智能体控制"
                                            } else {
                                                "启用智能体控制"
                                            }),
                                        )
                                        .py_2()
                                        .bg(crate::themes::rgb(if enabled {
                                            0x833434
                                        } else {
                                            0xa6e22e
                                        }))
                                        .text_color(crate::themes::rgb(if enabled {
                                            0xffffff
                                        } else {
                                            0x20211c
                                        }))
                                        .on_click(
                                            cx.listener(move |v, _: &ClickEvent, _, cx| {
                                                v.service(!enabled, cx);
                                                let on = v.server.is_some();
                                                v.change_settings(cx, |s| s.agent_enabled = on);
                                            }),
                                        ),
                                    ),
                            )
                            .child(
                                div()
                                    .border_t_1()
                                    .border_color(crate::themes::rgb(0x55564b))
                                    .pt_2()
                                    .child(tr("允许访问已连接的 SSH、串口和本地终端会话。")),
                            ),
                    )
                    .child(
                        card()
                            .child(format!("{}   {}", tr("接入客户端"), self.clients.len()))
                            .children(
                                self.clients
                                    .is_empty()
                                    .then(|| div().child(tr("暂无客户端连接"))),
                            )
                            .children(self.clients.iter().map(|(id, name)| {
                                div().child(format!(
                                    "{} · {}",
                                    name,
                                    self.sessions
                                        .iter()
                                        .filter(|s| s
                                            .control
                                            .lease
                                            .as_ref()
                                            .is_some_and(|l| l.client == *id))
                                        .map(|s| s.name.clone())
                                        .collect::<Vec<_>>()
                                        .join(", ")
                                ))
                            })),
                    )
                    .child(
                        card()
                            .relative()
                            .child(
                                row()
                                    .mb(px(11.))
                                    .child(
                                        div()
                                            .flex_1()
                                            .flex()
                                            .flex_col()
                                            .gap_1()
                                            .child(
                                                div()
                                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                                    .child(tr("MCP 配置")),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(12.))
                                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                                    .child(tr("选择格式，复制到客户端。")),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap(px(4.))
                                            .p(px(3.))
                                            .border_1()
                                            .border_color(crate::themes::rgb(0x55564b))
                                            .rounded(px(8.))
                                            .bg(crate::themes::rgb(0x1f201b))
                                            .child(
                                                Self::button("codex-config", "Codex")
                                                    .px_2()
                                                    .text_size(px(12.))
                                                    .bg(crate::themes::rgb(selected(false)))
                                                    .text_color(crate::themes::rgb(ink(false)))
                                                    .on_click(cx.listener(
                                                        |v, _: &ClickEvent, _, cx| {
                                                            v.copy_hint = None;
                                                            v.change_settings(cx, |s| {
                                                                s.agent_config_format =
                                                                    "codex".into()
                                                            });
                                                            cx.notify()
                                                        },
                                                    )),
                                            )
                                            .child(
                                                Self::button("json-config", "Kimi / WorkBuddy")
                                                    .px_2()
                                                    .text_size(px(12.))
                                                    .bg(crate::themes::rgb(selected(true)))
                                                    .text_color(crate::themes::rgb(ink(true)))
                                                    .on_click(cx.listener(
                                                        |v, _: &ClickEvent, _, cx| {
                                                            v.copy_hint = None;
                                                            v.change_settings(cx, |s| {
                                                                s.agent_config_format =
                                                                    "json".into()
                                                            });
                                                            cx.notify()
                                                        },
                                                    )),
                                            ),
                                    )
                                    .child(
                                        Self::button("copy-mcp", tr("一键复制 MCP 配置"))
                                            .text_size(px(12.))
                                            .bg(crate::themes::rgb(0x1c2533))
                                            .on_click(cx.listener({
                                                let config = config.clone();
                                                move |v, _: &ClickEvent, _, cx| {
                                                    cx.write_to_clipboard(
                                                        ClipboardItem::new_string(config.clone()),
                                                    );
                                                    let delay = cx
                                                        .background_executor()
                                                        .timer(Duration::from_secs(1));
                                                    v.copy_hint =
                                                        Some(cx.spawn(async move |weak, cx| {
                                                            delay.await;
                                                            let _ = weak.update(cx, |v, cx| {
                                                                v.copy_hint = None;
                                                                cx.notify();
                                                            });
                                                        }));
                                                    cx.notify();
                                                }
                                            })),
                                    ),
                            )
                            .children(self.copy_hint.as_ref().map(|_| {
                                div()
                                    .absolute()
                                    .right(px(13.))
                                    .top(px(52.))
                                    .text_size(px(12.))
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .text_color(crate::themes::rgb(0x68ddbd))
                                    .child(tr("MCP 配置已复制"))
                            }))
                            .child(
                                div()
                                    .id("mcp-preview")
                                    .text_size(px(12.))
                                    .line_height(px(18.6))
                                    .font_family("Consolas")
                                    .overflow_y_scroll()
                                    .h(px(190.))
                                    .p_3()
                                    .bg(crate::themes::rgb(0x1f201b))
                                    .border_1()
                                    .border_color(crate::themes::rgb(0x55564b))
                                    .rounded_sm()
                                    .child(config),
                            ),
                    ),
            )
            .child(
                row().justify_end().px_6().h(px(66.)).child(
                    Self::button("agent-close", tr("关闭"))
                        .py_2()
                        .on_click(cx.listener(close)),
                ),
            )
    }
}

fn mcp_config(exe: &str, directory: &str, json_format: bool) -> String {
    // Native stdio startup has no Electron bootstrap script or environment.
    let args = ["--agent-mcp", "--agent-data-dir", directory];
    if json_format {
        #[derive(serde::Serialize)]
        struct Launch<'a> {
            command: &'a str,
            args: [&'a str; 3],
        }
        let launch = Launch { command: exe, args };
        return serde_json::to_string_pretty(&std::collections::BTreeMap::from([(
            "mcpServers",
            std::collections::BTreeMap::from([("shellxu", launch)]),
        )]))
        .unwrap();
    }
    let quote = |s: &str| {
        if s.contains(char::from(39)) || s.chars().any(char::is_control) {
            json!(s).to_string()
        } else {
            format!("'{s}'")
        }
    };
    format!(
        "[mcp_servers.shellxu]\ncommand = {}\nargs = [\n  {}\n]\nenabled = true\ndefault_tools_approval_mode = \"writes\"",
        quote(exe),
        args.map(quote).join(",\n  ")
    )
}
#[test]
fn portable_mcp_commands_use_the_same_data_directory() {
    let exe = r"D:\工具 A\ShellXuGPUI.exe";
    let dir = r"D:\O'Brien\ShellXuGPUIData";
    let json: Value = serde_json::from_str(&mcp_config(exe, dir, true)).unwrap();
    assert_eq!(
        json["mcpServers"]["shellxu"],
        json!({"command":exe,"args":["--agent-mcp","--agent-data-dir",dir]})
    );
    let toml = mcp_config(exe, dir, false);
    assert!(toml.contains(&format!("command = '{exe}'")));
    assert!(toml.contains(&json!(dir).to_string()));
}
