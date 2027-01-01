use super::*;
use crate::{icons::icon, locale::tr, serial::Field};
use gpui_kit::component::input::{Input, Textarea};
use gpui_kit::{
    ClickEvent, Div, IntoElement, MouseDownEvent, StatefulInteractiveElement, deferred,
    prelude::FluentBuilder,
};
const LINE: u32 = 0x55564b;
const MUTED: u32 = 0xc7c9bb;
const GREEN: u32 = 0xa6e22e;
impl ConnectionKind {
    pub(super) fn example(self) -> &'static str {
        tr(match self {
            Self::Ssh => "例如：开发服务器",
            Self::Serial => "例如：开发板 Console",
            Self::Debug => "例如：传感器调试",
            Self::Local => "例如：项目 PowerShell",
        })
    }
}
fn row() -> Div {
    div().flex().gap(px(16.)).w_full().flex_shrink_0()
}
fn field(label: &'static str, widget: impl IntoElement) -> Div {
    div()
        .flex()
        .flex_col()
        .min_w(px(0.))
        .flex_1()
        .child(
            div()
                .h(px(22.))
                .text_size(px(12.))
                .text_color(crate::themes::rgb(MUTED))
                .child(tr(label)),
        )
        .child(widget)
}
fn well() -> Div {
    div()
        .flex()
        .items_center()
        .h(px(39.))
        .bg(crate::themes::rgb(0x1f201b))
        .border_1()
        .border_color(crate::themes::rgb(LINE))
        .rounded(px(6.))
        .min_w(px(0.))
        .flex_1()
}
fn input(e: &Entity<InputState>, cx: &Context<Workspace>) -> Div {
    well()
        .track_focus(&e.read(cx).focus_handle(cx))
        .focus(|s| s.border_color(crate::themes::rgb(0x68ddbd)))
        .child(Input::new(e).appearance(false).bordered(false))
}
fn area(e: &Entity<TextareaState>) -> Div {
    well()
        .h(px(62.))
        .child(Textarea::new(e).appearance(false).bordered(false))
}
fn check(
    id: &'static str,
    label: &'static str,
    on: bool,
    change: fn(&mut ConnectionDraft),
    cx: &Context<Workspace>,
) -> impl IntoElement + use<> {
    div()
        .id(id)
        .flex()
        .items_center()
        .cursor_pointer()
        .child(Workspace::checkbox_label(label, on))
        .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
            if let Some(d) = v.connection.as_mut() {
                change(d);
                cx.notify()
            }
        }))
}
fn action(
    id: &'static str,
    label: &'static str,
    glyph: &'static str,
    click: fn(&mut Workspace, &mut Window, &mut Context<Workspace>),
    cx: &Context<Workspace>,
) -> impl IntoElement + use<> {
    let primary = id == "save-connect";
    div()
        .id(id)
        .flex()
        .items_center()
        .justify_center()
        .gap(px(7.))
        .h(px(40.))
        .px(px(if label.is_empty() { 11. } else { 15. }))
        .rounded(px(6.))
        .border_1()
        .border_color(crate::themes::rgb(if primary { GREEN } else { 0x344158 }))
        .bg(crate::themes::rgb(if primary { GREEN } else { 0x1d2634 }))
        .text_color(crate::themes::rgb(if primary {
            0x142117
        } else {
            0xdbe6f8
        }))
        .when(id == "cancel", |el| {
            el.bg(crate::themes::rgb(0x22231e))
                .border_color(crate::themes::rgb(0x22231e))
        })
        .cursor_pointer()
        .hover(|s| s.opacity(0.85))
        .children(
            (!glyph.is_empty())
                .then(|| icon(glyph, 16., if primary { 0x142117 } else { 0xdbe6f8 })),
        )
        .children((!label.is_empty()).then(|| tr(label)))
        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| click(v, w, cx)))
}

impl Workspace {
    pub(super) fn detect_distributions(&mut self, cx: &mut Context<Self>) {
        let list = cx
            .background_executor()
            .spawn(async { Shell::distributions() });
        cx.spawn(async move |this, cx| {
            let names = list.await;
            let _ = this.update(cx, |v, cx| {
                if let Some(d) = v.connection.as_mut() {
                    if d.distribution.is_empty() {
                        d.distribution = names.first().cloned().unwrap_or_default();
                    }
                    d.distributions = names;
                    cx.notify();
                }
            });
        })
        .detach();
    }
    fn select_connection_option(
        &mut self,
        menu: Menu,
        i: usize,
        value: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.menu = None;
        let Some(d) = self.connection.as_mut() else {
            return;
        };
        match menu {
            Menu::ProfileGroup => d.group.update(cx, |s, cx| {
                s.set_value(if i == 0 { String::new() } else { value }, w, cx)
            }),
            Menu::Directory => d.cwd.update(cx, |s, cx| s.set_value(value, w, cx)),
            Menu::Ports | Menu::Bauds => {
                let input = if menu == Menu::Ports {
                    &d.port
                } else {
                    &d.baud
                };
                input.update(cx, |s, cx| s.set_value(value, w, cx));
            }
            Menu::Serial(f) => f.select(&mut d.serial, i),
            Menu::Auth => {
                if d.by_key != (i == 1) {
                    d.by_key = i == 1;
                    d.password.update(cx, |s, cx| s.set_value("", w, cx));
                    d.remember = false;
                }
            }
            Menu::Shell => {
                if d.available[i] {
                    d.shell = Shell::ALL[i];
                    d.cwd.update(cx, |s, cx| {
                        s.set_placeholder(
                            if d.shell == Shell::Wsl {
                                "~/projects"
                            } else {
                                tr("留空使用用户主目录")
                            },
                            w,
                            cx,
                        )
                    });
                    if d.shell == Shell::Wsl {
                        self.detect_distributions(cx);
                    }
                }
            }
            Menu::Distribution => d.distribution = value,
        }
        cx.notify();
    }
    fn select_box(&self, d: &ConnectionDraft, menu: Menu, cx: &Context<Self>) -> Div {
        let (id, selected, choices): (usize, String, Vec<String>) = match menu {
            Menu::Directory => {
                let mut list = self.config.settings.favorite_local_directories.clone();
                for entry in &self.config.settings.recent_local_directories {
                    if !list.contains(entry) {
                        list.push(entry.clone());
                    }
                }
                (5, String::new(), list)
            }
            Menu::ProfileGroup => (
                6,
                String::new(),
                std::iter::once(tr("默认分组").to_owned())
                    .chain(self.config.profile_groups())
                    .collect(),
            ),
            Menu::Ports => (
                0,
                String::new(),
                self.ports.iter().map(|p| p.0.clone()).collect(),
            ),
            Menu::Bauds => (
                1,
                String::new(),
                BAUD_RATES.iter().map(u32::to_string).collect(),
            ),
            Menu::Auth => (
                2,
                tr(if d.by_key { "私钥" } else { "密码" }).into(),
                vec![tr("密码").into(), tr("私钥").into()],
            ),
            Menu::Shell => (
                3,
                d.shell.label().into(),
                Shell::ALL
                    .iter()
                    .enumerate()
                    .map(|(i, s)| {
                        if d.available[i] {
                            s.label().into()
                        } else {
                            format!("{}（未安装）", s.label())
                        }
                    })
                    .collect(),
            ),
            Menu::Distribution => (4, d.distribution.clone(), d.distributions.clone()),
            Menu::Serial(f) => (
                10 + f as usize,
                tr(f.selected(&d.serial)).into(),
                f.choices().iter().map(|s| tr(s).to_owned()).collect(),
            ),
        };
        let edit = match menu {
            Menu::ProfileGroup => Some(&d.group),
            Menu::Directory => Some(&d.cwd),
            Menu::Ports => Some(&d.port),
            Menu::Bauds => Some(&d.baud),
            _ => None,
        };
        let active = self.menu == Some(menu);
        let current = edit
            .map(|input| input.read(cx).value().to_string())
            .unwrap_or_else(|| selected.clone());
        let columns = matches!(menu, Menu::Bauds);
        let toggle =
            move |v: &mut Workspace, _: &ClickEvent, _: &mut Window, cx: &mut Context<Self>| {
                v.menu = if active { None } else { Some(menu) };
                cx.notify();
            };
        well()
            .relative()
            .when(active, |s| s.border_color(crate::themes::rgb(0x68ddbd)))
            .children(edit.map(|e| {
                div()
                    .flex_1()
                    .child(Input::new(e).appearance(false).bordered(false))
            }))
            .child(
                div()
                    .id(("toggle", id))
                    .h_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .px(px(10.))
                    .cursor_pointer()
                    .min_w(px(0.))
                    .pr(px(1.))
                    .when(edit.is_some(), |s| {
                        s.w(px(34.))
                            .flex_none()
                            .px(px(0.))
                            .justify_center()
                            .border_l_1()
                            .border_color(crate::themes::rgb(LINE))
                            .rounded_r(px(5.))
                            .hover(|s| s.bg(crate::themes::rgb(0x28364a)))
                            .when(active, |s| s.bg(crate::themes::rgb(0x28364a)))
                    })
                    .when(edit.is_none(), |el| {
                        el.flex_1().child(
                            div()
                                .flex_1()
                                .min_w(px(0.))
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .child(selected),
                        )
                    })
                    .child(icon(
                        if active && edit.is_some() {
                            "ChevronUp"
                        } else {
                            "ChevronDown"
                        },
                        16.,
                        MUTED,
                    ))
                    .on_click(cx.listener(toggle)),
            )
            .children(active.then(|| {
                deferred(
                    div()
                        .id("choice-list")
                        .shadow_lg()
                        .on_mouse_down_out(cx.listener(move |v, _: &MouseDownEvent, _, cx| {
                            if v.menu == Some(menu) {
                                v.menu = None;
                                cx.notify()
                            }
                        }))
                        .absolute()
                        .left(px(0.))
                        .w_full()
                        .when(
                            matches!(
                                menu,
                                Menu::Serial(
                                    Field::Encoding
                                        | Field::Timestamp
                                        | Field::Backspace
                                        | Field::DebugSend
                                        | Field::DebugEnding
                                )
                            ),
                            |el| el.bottom(px(39.)),
                        )
                        .when(
                            !matches!(
                                menu,
                                Menu::Serial(
                                    Field::Encoding
                                        | Field::Timestamp
                                        | Field::Backspace
                                        | Field::DebugSend
                                        | Field::DebugEnding
                                )
                            ),
                            |el| el.top(px(39.)),
                        )
                        .occlude()
                        .when(columns, |s| s.flex().flex_wrap().p(px(5.)).gap_y(px(3.)))
                        .max_h(px(212.))
                        .overflow_y_scroll()
                        .bg(crate::themes::rgb(0x22231e))
                        .rounded(px(5.))
                        .border_1()
                        .border_color(crate::themes::rgb(LINE))
                        .children(
                            choices
                                .is_empty()
                                .then(|| div().p_2().child("暂无可用选项")),
                        )
                        .children(choices.into_iter().enumerate().map(|(i, value)| {
                            div()
                                .id(("option", i))
                                .when(columns, |s| {
                                    s.w(gpui_kit::relative(0.5)).flex_none().rounded(px(4.))
                                })
                                .when(value == current, |s| s.bg(crate::themes::rgb(0x203d38)))
                                .h(px(30.))
                                .px_2()
                                .flex()
                                .items_center()
                                .cursor_pointer()
                                .hover(|s| s.bg(crate::themes::rgb(0x41463a)))
                                .child(div().flex_none().child(value.clone()))
                                .children((menu == Menu::Ports).then(|| {
                                    div()
                                        .ml_3()
                                        .flex_1()
                                        .truncate()
                                        .text_color(crate::themes::rgb(MUTED))
                                        .child(self.ports[i].1.clone())
                                }))
                                .on_mouse_down(
                                    gpui_kit::MouseButton::Left,
                                    cx.listener(move |v, _: &MouseDownEvent, w, cx| {
                                        v.select_connection_option(menu, i, value.clone(), w, cx)
                                    }),
                                )
                        })),
                )
                .with_priority(1)
            }))
    }

    fn ssh_fields(&self, d: &ConnectionDraft, cx: &Context<Self>) -> Div {
        div()
            .flex()
            .flex_col()
            .gap(px(11.))
            .flex_shrink_0()
            .child(
                row()
                    .child(field("主机地址", input(&d.host, cx)))
                    .child(field("端口", input(&d.ssh_port, cx))),
            )
            .child(
                row()
                    .child(field("用户名", input(&d.username, cx)))
                    .child(field("认证方式", self.select_box(d, Menu::Auth, cx))),
            )
            .children(d.by_key.then(|| {
                field(
                    "私钥文件",
                    row().child(input(&d.key, cx)).child(action(
                        "pick-key",
                        "",
                        "FolderOpen",
                        |v, w, cx| v.choose_connection_path(false, w, cx),
                        cx,
                    )),
                )
            }))
            .child(field(
                if d.by_key {
                    "私钥口令（可选）"
                } else {
                    "密码"
                },
                input(&d.password, cx),
            ))
            .child(check(
                "remember",
                if d.by_key {
                    "使用 Windows 凭据管理器记住口令"
                } else {
                    "使用 Windows 凭据管理器记住密码"
                },
                d.remember,
                |d| d.remember = !d.remember,
                cx,
            ))
            .child(
                row()
                    .child(field("连接超时（秒）", input(&d.timeout, cx)))
                    .child(div().flex_1().child(check(
                        "keep-alive",
                        "启用 SSH KeepAlive",
                        d.keep_alive,
                        |d| d.keep_alive = !d.keep_alive,
                        cx,
                    ))),
            )
            .child(
                row()
                    .child(field(
                        "KeepAlive 间隔（秒）",
                        well().child(
                            Input::new(&d.interval)
                                .appearance(false)
                                .bordered(false)
                                .disabled(!d.keep_alive),
                        ),
                    ))
                    .child(field(
                        "字符编码",
                        self.select_box(d, Menu::Serial(Field::Encoding), cx),
                    )),
            )
    }
    fn debug_fields(&self, d: &ConnectionDraft, cx: &Context<Self>) -> Div {
        let pick = |f: Field| field(f.label(), self.select_box(d, Menu::Serial(f), cx));
        div()
            .flex()
            .flex_col()
            .gap(px(15.))
            .flex_none()
            .child(
                row()
                    .child(field(
                        "串口",
                        row()
                            .gap_1()
                            .child(self.select_box(d, Menu::Ports, cx))
                            .child(action(
                                "refresh",
                                "",
                                "RefreshCw",
                                |v, _, cx| {
                                    v.refresh_ports();
                                    cx.notify()
                                },
                                cx,
                            )),
                    ))
                    .child(field("波特率", self.select_box(d, Menu::Bauds, cx))),
            )
            .child(
                row()
                    .child(pick(Field::Data))
                    .child(pick(Field::Stop))
                    .child(pick(Field::Parity))
                    .child(pick(Field::Flow)),
            )
            .child(
                div()
                    .border_t_1()
                    .border_color(crate::themes::rgb(LINE))
                    .pt_3()
                    .font_weight(gpui_kit::FontWeight::BOLD)
                    .child(tr("收发选项")),
            )
            .child(
                row()
                    .child(pick(Field::DebugView))
                    .child(pick(Field::Encoding)),
            )
            .child(
                row()
                    .child(pick(Field::DebugSend))
                    .child(pick(Field::DebugEnding)),
            )
    }
    fn serial_fields(&self, d: &ConnectionDraft, cx: &Context<Self>) -> Div {
        let pick = |f: Field| field(f.label(), self.select_box(d, Menu::Serial(f), cx));
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .flex_shrink_0()
            .child(field(
                "串口",
                row()
                    .gap(px(7.))
                    .child(self.select_box(d, Menu::Ports, cx))
                    .child(action(
                        "refresh",
                        "",
                        "RefreshCw",
                        |v, _, cx| {
                            v.refresh_ports();
                            cx.notify();
                        },
                        cx,
                    )),
            ))
            .child(
                row()
                    .child(field("波特率", self.select_box(d, Menu::Bauds, cx)))
                    .child(pick(Field::Data)),
            )
            .children(
                Field::ALL[1..7]
                    .chunks_exact(2)
                    .map(|pair| row().child(pick(pair[0])).child(pick(pair[1]))),
            )
            .child(row().child(pick(Field::Backspace)).child(div().flex_1()))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .text_size(px(11.))
                    .text_color(crate::themes::rgb(0xc7c9bb))
                    .child(
                        Workspace::checkbox_mark(d.serial.local_echo)
                            .id("echo")
                            .cursor_pointer()
                            .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                                if let Some(d) = &mut v.connection {
                                    d.serial.local_echo = !d.serial.local_echo;
                                    cx.notify();
                                }
                            })),
                    )
                    .child(tr("本地回显（仅用于设备不回显输入时）")),
            )
    }
    fn local_fields(&self, d: &ConnectionDraft, cx: &Context<Self>) -> Div {
        div()
            .flex()
            .flex_col()
            .gap(px(11.))
            .flex_shrink_0()
            .child(field(
                "命令行类型",
                row()
                    .gap(px(7.))
                    .child(self.select_box(d, Menu::Shell, cx))
                    .child(action(
                        "shell-refresh",
                        "",
                        "RefreshCw",
                        |v, _, cx| {
                            if let Some(d) = v.connection.as_mut() {
                                d.available = Shell::ALL.map(Shell::available);
                                if d.shell == Shell::Wsl {
                                    v.detect_distributions(cx);
                                }
                            }
                            cx.notify();
                        },
                        cx,
                    )),
            ))
            .children(
                (d.shell == Shell::Wsl)
                    .then(|| field("WSL 发行版", self.select_box(d, Menu::Distribution, cx))),
            )
            .child(field(
                "起始目录",
                row()
                    .gap(px(7.))
                    .child(self.select_box(d, Menu::Directory, cx))
                    .children((d.shell != Shell::Wsl).then(|| {
                        action(
                            "cwd",
                            "",
                            "FolderOpen",
                            |v, w, cx| v.choose_connection_path(true, w, cx),
                            cx,
                        )
                    }))
                    .child(
                        div()
                            .id("favorite")
                            .w(px(40.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.))
                            .bg(crate::themes::rgb(0x1d2634))
                            .cursor_pointer()
                            .child(icon(
                                "Star",
                                17.,
                                if self
                                    .config
                                    .settings
                                    .favorite_local_directories
                                    .iter()
                                    .any(|s| s == d.cwd.read(cx).value().trim())
                                {
                                    GREEN
                                } else {
                                    MUTED
                                },
                            ))
                            .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                                if let Some(d) = &v.connection {
                                    let path = d.cwd.read(cx).value().trim().to_string();
                                    if !path.is_empty() {
                                        v.change_settings(cx, |s| {
                                            if s.favorite_local_directories.contains(&path) {
                                                s.favorite_local_directories.retain(|p| p != &path);
                                            } else if s.favorite_local_directories.len() < 50 {
                                                s.favorite_local_directories.push(path);
                                            }
                                        });
                                    }
                                }
                            })),
                    ),
            ))
            .child(
                row()
                    .child(field("启动参数（每行一个）", area(&d.args)))
                    .child(field("环境变量（每行 KEY=VALUE）", area(&d.environment))),
            )
            .child(field("启动命令（可选）", area(&d.startup)))
            .child(check(
                "history",
                "记录到 ShellXu 统一命令历史",
                d.history,
                |d| d.history = !d.history,
                cx,
            ))
    }
    pub(super) fn connection_panel(&self, d: &ConnectionDraft, cx: &mut Context<Self>) -> Div {
        let serial = d.kind == ConnectionKind::Serial;
        let edit = d.profile_id.is_some();
        let height = match d.kind {
            ConnectionKind::Debug if d.debug_only => 620.,
            ConnectionKind::Debug => 704.,
            ConnectionKind::Serial => 770.,
            ConnectionKind::Ssh if !d.by_key => 719.,
            ConnectionKind::Local if d.shell != Shell::Wsl => 704.,
            _ => 790.,
        };
        let form = match d.kind {
            ConnectionKind::Debug => self.debug_fields(d, cx),
            ConnectionKind::Serial => self.serial_fields(d, cx),
            ConnectionKind::Local => self.local_fields(d, cx),
            ConnectionKind::Ssh => self.ssh_fields(d, cx),
        };
        div()
            .w(px(if d.debug_only { 690. } else { 700. }))
            .capture_any_mouse_down(cx.listener(|v, _: &MouseDownEvent, _, cx| {
                if v.menu.take().is_some() {
                    cx.notify();
                }
            }))
            .h(px(height))
            .max_h_full()
            .overflow_hidden()
            .rounded(px(12.))
            .border_1()
            .border_color(crate::themes::rgb(LINE))
            .bg(crate::themes::rgb(0x34352d))
            .flex()
            .flex_col()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .h(px(if d.debug_only { 72. } else { 76. }))
                    .flex_shrink_0()
                    .px(px(27.))
                    .bg(crate::themes::rgb(0x22231e))
                    .children(d.debug_only.then(|| {
                        div()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(38.))
                            .mr(px(10.))
                            .rounded(px(8.))
                            .bg(crate::themes::rgb(0x203d38))
                            .child(icon("Activity", 22., 0x68ddbd))
                    }))
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .gap(px(6.))
                            .children((!d.debug_only).then(|| {
                                div()
                                    .text_size(px(10.))
                                    .text_color(crate::themes::rgb(MUTED))
                                    .child("CONNECTION")
                            }))
                            .child(
                                div()
                                    .text_size(px(21.))
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .child(tr(if d.live.is_some() {
                                        "串口设置"
                                    } else if edit {
                                        "编辑会话"
                                    } else if d.kind == ConnectionKind::Debug {
                                        "新建串口调试助手"
                                    } else {
                                        "新建连接"
                                    })),
                            ),
                    )
                    .child(
                        Self::dialog_close("cancel-x").on_click(
                            cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                        ),
                    ),
            )
            .child(
                div()
                    .id("connection-scroll")
                    .flex_1()
                    .min_h(px(0.))
                    .overflow_y_scroll()
                    .px(px(27.))
                    .when(serial, |s| s.pr(px(34.)))
                    .pt(px(if d.debug_only { 16. } else { 7. }))
                    .pb(px(16.))
                    .flex()
                    .flex_col()
                    .children((!d.debug_only).then(|| {
                        row()
                            .gap(px(8.))
                            .h(px(60.))
                            .flex_none()
                            .mb(px(if d.kind == ConnectionKind::Local {
                                27.
                            } else {
                                17.
                            }))
                            .children(
                                [
                                    (ConnectionKind::Ssh, "Server", "SSH", "远程服务器"),
                                    (ConnectionKind::Serial, "Cable", "串口", "本地设备调试"),
                                    (
                                        ConnectionKind::Local,
                                        "Terminal",
                                        "本地终端",
                                        "PowerShell / CMD",
                                    ),
                                    (
                                        ConnectionKind::Debug,
                                        "Activity",
                                        "串口调试助手",
                                        "HEX / ASCII",
                                    ),
                                ]
                                .into_iter()
                                .enumerate()
                                .map(
                                    |(i, (kind, glyph, title, desc))| {
                                        let active = d.kind == kind;
                                        let desc = if crate::locale::is_english()
                                            && kind == ConnectionKind::Serial
                                        {
                                            "Device"
                                        } else {
                                            tr(desc)
                                        };
                                        let title = if crate::locale::is_english()
                                            && kind == ConnectionKind::Debug
                                        {
                                            "Serial Debug"
                                        } else {
                                            tr(title)
                                        };
                                        let color = if active { GREEN } else { MUTED };
                                        div()
                                            .id(("protocol", i))
                                            .flex_1()
                                            .flex()
                                            .items_center()
                                            .px(px(6.))
                                            .text_size(px(12.))
                                            .gap(px(5.))
                                            .rounded(px(7.))
                                            .border_1()
                                            .border_color(crate::themes::rgb(if active {
                                                GREEN
                                            } else {
                                                LINE
                                            }))
                                            .bg(crate::themes::rgb(if active {
                                                0x374221
                                            } else {
                                                0x22231e
                                            }))
                                            .cursor_pointer()
                                            .hover(|s| s.border_color(crate::themes::rgb(GREEN)))
                                            .child(icon(
                                                glyph,
                                                16.,
                                                if kind == ConnectionKind::Debug {
                                                    0x68ddbd
                                                } else {
                                                    color
                                                },
                                            ))
                                            .child(
                                                div()
                                                    .flex_1()
                                                    .flex()
                                                    .flex_col()
                                                    .child(
                                                        div()
                                                            .text_color(crate::themes::rgb(color))
                                                            .child(title),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_color(crate::themes::rgb(MUTED))
                                                            .text_size(px(11.))
                                                            .child(desc),
                                                    ),
                                            )
                                            .children(
                                                (active && !crate::locale::is_english())
                                                    .then(|| icon("Check", 13., GREEN)),
                                            )
                                            .on_click(cx.listener(
                                                move |v, _: &ClickEvent, w, cx| {
                                                    v.menu = None;
                                                    v.operation_error = None;
                                                    if let Some(d) = v.connection.as_mut() {
                                                        if d.live.is_some() {
                                                            return;
                                                        }
                                                        d.kind = kind;
                                                        d.name.update(cx, |s, cx| {
                                                            s.set_placeholder(kind.example(), w, cx)
                                                        });
                                                    }
                                                    cx.notify();
                                                },
                                            ))
                                    },
                                ),
                            )
                    }))
                    .child(
                        row()
                            .mb(px(10.))
                            .child(field("会话名称", input(&d.name, cx)))
                            .child(field("分组", self.select_box(d, Menu::ProfileGroup, cx))),
                    )
                    .child(form)
                    .child(
                        div()
                            .flex_shrink_0()
                            .mt(px(9.))
                            .flex()
                            .items_center()
                            .gap_2()
                            .text_color(crate::themes::rgb(MUTED))
                            .text_size(px(11.))
                            .children(
                                (d.kind != ConnectionKind::Debug)
                                    .then(|| icon("KeyRound", 14., GREEN)),
                            )
                            .child(tr(if d.kind == ConnectionKind::Debug {
                                "默认开启时间戳和自动滚动，连接后不会自动发送。"
                            } else if d.kind == ConnectionKind::Local {
                                "本地终端以当前 Windows 用户权限运行，不会请求管理员权限。"
                            } else {
                                "连接参数保存在本机，密码不会写入普通配置文件。"
                            })),
                    ),
            )
            .child(
                div()
                    .h(px(67.))
                    .px(px(27.))
                    .when(serial, |s| s.pr(px(34.)))
                    .flex()
                    .items_center()
                    .gap(px(10.))
                    .flex_shrink_0()
                    .bg(crate::themes::rgb(0x22231e))
                    .child(action("cancel", "取消", "", Self::close_overlay, cx))
                    .child(
                        div()
                            .flex_1()
                            .text_color(crate::themes::rgb(0xffaf91))
                            .children(self.operation_error.clone()),
                    )
                    .children(self.config_writable.then(|| {
                        action(
                            "save-connection",
                            "仅保存",
                            "",
                            |v, w, cx| v.submit_connection(w, cx, true, false),
                            cx,
                        )
                    }))
                    .child(action(
                        "save-connect",
                        if self.config_writable {
                            "保存并连接"
                        } else {
                            "连接"
                        },
                        "ChevronRight",
                        |v, w, cx| v.submit_connection(w, cx, v.config_writable, true),
                        cx,
                    )),
            )
    }
}
