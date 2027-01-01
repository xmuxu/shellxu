use super::{AppMenu, CloseRequest, ConnectionKind, Status, ToolsDialog, Workspace};
use crate::icons::icon;
use crate::locale::tr;
use crate::pty::Target;
use gpui_kit::component::input::Input;
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::{
    AppContext, ClickEvent, Context, Div, DragMoveEvent, InteractiveElement, IntoElement,
    KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, Render,
    StatefulInteractiveElement, Styled, Window, div, px, rgba,
};
use gpui_kit::{Focusable, StyledImage};

const BACKGROUND: u32 = 0x272822;
const HEADER: u32 = 0x1f201b;
const PANEL: u32 = 0x22231e;
const RAISED: u32 = 0x34352d;
const BORDER: u32 = 0x55564b;
const TEXT: u32 = 0xfdfff1;
const MUTED: u32 = 0xc7c9bb;
const ACCENT: u32 = 0xa6e22e;

#[derive(Clone)]
pub(super) struct TabDrag {
    pub(super) id: usize,
    label: String,
}

impl Render for TabDrag {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .px_2()
            .py_1()
            .bg(crate::themes::rgb(RAISED))
            .text_color(crate::themes::rgb(TEXT))
            .child(self.label.clone())
    }
}

pub(super) struct TabEdit {
    id: usize,
    name: gpui_kit::Entity<super::InputState>,
    color: gpui_kit::Entity<super::InputState>,
    x: f32,
}

impl Workspace {
    pub(super) fn dock_preview() -> Div {
        div()
            .absolute()
            .inset_0()
            .opacity(0.)
            .drag_over::<TabDrag>(|s, _, _, _| s.opacity(1.))
            .child(
                div()
                    .absolute()
                    .right_0()
                    .top_0()
                    .bottom_0()
                    .w(gpui_kit::relative(0.5))
                    .bg(rgba((crate::themes::color(ACCENT) << 8) | 46))
                    .border_2()
                    .border_color(crate::themes::rgb(ACCENT))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        div()
                            .px(px(14.))
                            .py(px(10.))
                            .rounded(px(6.))
                            .shadow_md()
                            .bg(crate::themes::rgb(RAISED))
                            .text_color(crate::themes::rgb(TEXT))
                            .child(tr("松开在右侧分屏")),
                    ),
            )
    }
    fn toggle_maximized(window: &Window) {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            IsZoomed, PostMessageW, SC_MAXIMIZE, SC_RESTORE, WM_SYSCOMMAND,
        };
        let Ok(handle) = HasWindowHandle::window_handle(window) else {
            return;
        };
        let RawWindowHandle::Win32(raw) = handle.as_raw() else {
            return;
        };
        let hwnd = raw.hwnd.get() as _;
        // SAFETY: this HWND belongs to the live GPUI window. Post the native command
        // so Windows restores the saved size and monitor without re-entering layout.
        unsafe {
            let action = if IsZoomed(hwnd) != 0 {
                SC_RESTORE
            } else {
                SC_MAXIMIZE
            };
            PostMessageW(hwnd, WM_SYSCOMMAND, action as usize, 0);
        }
    }
    fn window_controls(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        div().flex().h_full().items_center().children(
            [
                ("window-minimize", "Minus"),
                (
                    "window-maximize",
                    if window.is_maximized() {
                        "Copy"
                    } else {
                        "Square"
                    },
                ),
                ("window-close", "X"),
            ]
            .into_iter()
            .map(|(id, text)| {
                div()
                    .id(id)
                    .w(px(44.))
                    .h_full()
                    .flex()
                    .justify_center()
                    .items_center()
                    .hover(|style| {
                        style.bg(crate::themes::rgb(if id == "window-close" {
                            0xd84d52
                        } else {
                            RAISED
                        }))
                    })
                    .child(icon(text, 13., TEXT))
                    .on_click(cx.listener(move |v, _: &ClickEvent, window, cx| match id {
                        "window-minimize" => window.minimize_window(),
                        "window-maximize" => Self::toggle_maximized(window),
                        _ => {
                            if v.allow_exit(window, cx) {
                                window.remove_window()
                            }
                        }
                    }))
            }),
        )
    }

    fn drag_area() -> Div {
        div()
            .flex_1()
            .h_full()
            .window_control_area(gpui_kit::WindowControlArea::Drag)
    }

    fn menu_bar(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        div()
            .h(px(32.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .pl_2()
            .bg(crate::themes::rgb(HEADER))
            .border_b_1()
            .border_color(crate::themes::rgb(BORDER))
            .children(
                [
                    (AppMenu::Session, "会话"),
                    (AppMenu::Edit, "编辑"),
                    (AppMenu::View, "视图"),
                    (AppMenu::Tools, "工具"),
                ]
                .into_iter()
                .enumerate()
                .map(|(index, (menu, label))| {
                    div()
                        .id(("menu", index))
                        .on_hover(cx.listener(move |view, over: &bool, _, cx| {
                            if *over && view.app_menu.is_some() && view.app_menu != Some(menu) {
                                view.app_menu = Some(menu);
                                cx.notify();
                            }
                        }))
                        .h_full()
                        .px(px(10.8))
                        .flex()
                        .items_center()
                        .rounded(px(3.))
                        .bg(crate::themes::rgb(if self.app_menu == Some(menu) {
                            0x28364a
                        } else {
                            HEADER
                        }))
                        .hover(|style| style.bg(crate::themes::rgb(0x28364a)))
                        .child(tr(label))
                        .on_click(cx.listener(move |view, _: &ClickEvent, _, cx| {
                            view.app_menu = (view.app_menu != Some(menu)).then_some(menu);
                            cx.notify();
                        }))
                }),
            )
            .child(
                div()
                    .id("about-menu")
                    .h_full()
                    .px_3()
                    .flex()
                    .items_center()
                    .hover(|s| s.bg(crate::themes::rgb(RAISED)))
                    .child(tr("关于"))
                    .on_click(cx.listener(|view, _: &ClickEvent, window, cx| {
                        view.app_menu = None;
                        view.about_open = true;
                        window.focus(&view.overlay_focus, cx);
                        cx.notify();
                    })),
            )
            .child(Self::drag_area())
            .child(self.window_controls(window, cx))
    }

    fn dropdown(&self, menu: AppMenu, cx: &mut Context<Self>) -> Div {
        let english = crate::locale::is_english();
        let (offset, actions): (f32, &[&str]) = match menu {
            AppMenu::Session => (8., &["新建连接", "导出配置", "导入配置", "断开当前会话"]),
            AppMenu::Edit => (
                if english { 85. } else { 56. },
                &[
                    "全选",
                    "复制",
                    "选中即复制",
                    "粘贴",
                    "查找",
                    "清除当前终端缓冲区",
                    "清除全部终端缓冲区",
                ],
            ),
            AppMenu::View => (
                if english { 139. } else { 103. },
                &[
                    "左右分屏",
                    "上下分屏",
                    "恢复单窗格",
                    "显示命令窗口",
                    "显示快捷命令栏",
                    "偏好设置",
                ],
            ),
            AppMenu::Tools => (
                if english { 193. } else { 151. },
                &["自动化脚本", "智能体控制", "日志"],
            ),
        };
        div()
            .absolute()
            .top(px(31.))
            .left(px(offset))
            .occlude()
            .w(px(
                if english && matches!(menu, AppMenu::Session | AppMenu::Edit) {
                    288.
                } else {
                    238.
                },
            ))
            .p(px(5.))
            .flex()
            .flex_col()
            .rounded_b(px(7.))
            .shadow_xl()
            .bg(crate::themes::rgb(RAISED))
            .border_1()
            .border_color(crate::themes::rgb(BORDER))
            .children(actions.iter().enumerate().map(|(index, label)| {
                let separated = matches!(
                    (menu, index),
                    (AppMenu::Session, 1 | 3) | (AppMenu::Edit | AppMenu::View, 3 | 5)
                );
                let disabled = self.active == 0
                    && matches!(
                        (menu, index),
                        (AppMenu::Session, 3) | (AppMenu::Edit, 0 | 1 | 3..=6)
                    )
                    || (self.active == 0 || self.split.is_some_and(|s| s.count >= 4))
                        && matches!((menu, index), (AppMenu::View, 0 | 1))
                    || self.split.is_none() && matches!((menu, index), (AppMenu::View, 2));
                let glyph = match (menu, index) {
                    (AppMenu::Session, 1) => "FileDown",
                    (AppMenu::Session, 2) => "FileUp",
                    (AppMenu::View, 0) => "Columns2",
                    (AppMenu::View, 1) => "Rows2",
                    _ => "",
                };
                div()
                    .flex()
                    .flex_col()
                    .children(separated.then(|| {
                        div()
                            .mx(px(5.))
                            .my(px(4.))
                            .h(px(1.))
                            .bg(crate::themes::rgb(BORDER))
                    }))
                    .child(
                        div()
                            .id(("menu-action", index))
                            .px(px(9.))
                            .h(px(36.))
                            .rounded(px(4.))
                            .when(!disabled, |el| {
                                el.cursor_pointer()
                                    .hover(|style| style.bg(crate::themes::rgb(HEADER)))
                            })
                            .when(disabled, |el| el.opacity(0.42))
                            .flex()
                            .items_center()
                            .gap(px(9.))
                            .children((!glyph.is_empty()).then(|| {
                                icon(
                                    glyph,
                                    15.,
                                    if menu == AppMenu::View {
                                        0x68ddbd
                                    } else {
                                        TEXT
                                    },
                                )
                            }))
                            .children(
                                (menu == AppMenu::Edit && index == 2).then(|| {
                                    Self::checkbox_mark(self.config.settings.copy_on_select)
                                }),
                            )
                            .children((menu == AppMenu::View && (2..=4).contains(&index)).then(
                                || {
                                    let on = match index {
                                        3 => self.config.settings.command_window_visible,
                                        4 => self.config.settings.quick_commands_visible,
                                        _ => false,
                                    };
                                    div()
                                        .w(px(19.))
                                        .children(on.then(|| icon("Check", 15., 0x68ddbd)))
                                },
                            ))
                            .child(if menu == AppMenu::Edit && index == 2 {
                                tr(label).to_owned()
                            } else if menu == AppMenu::Session && index == 3 {
                                tr(
                                    if self.sessions.iter().any(|session| {
                                        session.id == self.active
                                            && matches!(
                                                session.status,
                                                Status::Connected | Status::Connecting
                                            )
                                    }) {
                                        "断开当前会话"
                                    } else {
                                        "重新连接当前会话"
                                    },
                                )
                                .into()
                            } else {
                                tr(label).into()
                            })
                            .child(div().flex_1())
                            .children(
                                match (menu, index) {
                                    (AppMenu::Session, 0) => Some("Ctrl+N"),
                                    (AppMenu::Edit, 0) => Some("Ctrl+A"),
                                    (AppMenu::Edit, 1) => Some("Ctrl+Shift+C"),
                                    (AppMenu::Edit, 3) => Some("Ctrl+Shift+V"),
                                    (AppMenu::Edit, 4) => Some("Ctrl+Shift+F"),
                                    _ => None,
                                }
                                .map(|shortcut| {
                                    div()
                                        .text_size(px(10.))
                                        .px(px(5.))
                                        .h(px(19.))
                                        .flex()
                                        .items_center()
                                        .rounded(px(3.))
                                        .border_1()
                                        .border_color(crate::themes::rgb(BORDER))
                                        .text_color(crate::themes::rgb(TEXT))
                                        .child(shortcut)
                                }),
                            )
                            .on_click(cx.listener(move |view, _: &ClickEvent, window, cx| {
                                if disabled {
                                    return;
                                }
                                if !matches!((menu, index), (AppMenu::Edit, 2)) {
                                    view.app_menu = None;
                                }
                                match (menu, index) {
                                    (AppMenu::Session, 0) => view.show_new_connection(window, cx),
                                    (AppMenu::Session, 1 | 2) => {
                                        view.transfer_config(index == 2, cx)
                                    }
                                    (AppMenu::Session, _) => view.toggle_connection(window, cx),
                                    (AppMenu::Edit, 2) => {
                                        view.change_settings(cx, |settings| {
                                            settings.copy_on_select = !settings.copy_on_select
                                        });
                                    }
                                    (AppMenu::Edit, 6) => {
                                        for session in &mut view.sessions {
                                            session.pending = Default::default();
                                            session
                                                .terminal
                                                .update(cx, |terminal, cx| terminal.clear(cx));
                                        }
                                    }
                                    (AppMenu::Edit, _) => {
                                        if view.debug_visible(view.active) && matches!(index, 4 | 5)
                                        {
                                            view.debug_action(
                                                view.active,
                                                if index == 4 { "find" } else { "clear" },
                                                window,
                                                cx,
                                            );
                                        } else if let Some(session) = view
                                            .sessions
                                            .iter_mut()
                                            .find(|session| session.id == view.active)
                                        {
                                            if index == 5 {
                                                session.pending = Default::default();
                                            }
                                            let mut copied = true;
                                            session.terminal.update(cx, |terminal, cx| {
                                                terminal.focus(window, cx);
                                                match index {
                                                    0 => terminal.select_all(cx),
                                                    1 => copied = terminal.copy_selection(cx),
                                                    3 => terminal.paste_clipboard(window, cx),
                                                    4 => terminal.open_search(window, cx),
                                                    _ => terminal.clear(cx),
                                                }
                                            });
                                            if !copied {
                                                view.show_toast(
                                                    "请先在终端中选择要复制的内容",
                                                    6,
                                                    cx,
                                                );
                                            }
                                        }
                                    }
                                    (AppMenu::View, 0 | 1) => {
                                        view.set_split(index == 1, window, cx)
                                    }
                                    (AppMenu::View, 2) => {
                                        if let Some(s) = view.split.take()
                                            && view.active == 0
                                            && let Some(id) =
                                                s.ids[..s.count].iter().find(|id| **id != 0)
                                        {
                                            view.activate(*id, window, cx);
                                        }
                                        view.save_layout(cx);
                                    }
                                    (AppMenu::View, 3) => view.change_settings(cx, |s| {
                                        s.command_window_visible = !s.command_window_visible
                                    }),
                                    (AppMenu::View, 4) => view.change_settings(cx, |s| {
                                        s.quick_commands_visible = !s.quick_commands_visible
                                    }),
                                    (AppMenu::View, _) => {
                                        view.show_tools(ToolsDialog::Preferences, window, cx)
                                    }
                                    (AppMenu::Tools, 0) => {
                                        view.show_tools(ToolsDialog::Scripts, window, cx)
                                    }
                                    (AppMenu::Tools, 1) => {
                                        view.show_tools(ToolsDialog::Agent, window, cx)
                                    }
                                    (AppMenu::Tools, 2) => {
                                        view.show_tools(ToolsDialog::Logs, window, cx)
                                    }
                                    _ => {}
                                }
                                cx.notify();
                            })),
                    )
            }))
    }

    fn toolbar(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let active = self
            .sessions
            .iter()
            .find(|session| session.id == self.active);
        let connected = active.is_some_and(|session| session.status == Status::Connected);
        let button = |id: &'static str, glyph: &'static str, label: &'static str, primary: bool| {
            div()
                .id(id)
                .flex()
                .items_center()
                .justify_center()
                .gap(px(6.))
                .min_w(px(if primary { 95. } else { 93. }))
                .px(px(9.))
                .h(px(32.))
                .rounded(px(6.))
                .bg(crate::themes::rgb(0x1d2634))
                .border_1()
                .border_color(crate::themes::rgb(if primary {
                    0x5ad4b3
                } else {
                    0x344158
                }))
                .cursor_pointer()
                .hover(|s| s.bg(crate::themes::rgb(0x303d50)))
                .child(icon(glyph, 14., if primary { 0x13211b } else { MUTED }))
                .child(tr(label))
        };
        let enabled = active.is_some_and(|session| session.simulated.is_none());
        div()
            .h(px(43.))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(7.))
            .pl(px(10.))
            .capture_any_mouse_down(cx.listener(|view, _: &MouseDownEvent, _, cx| {
                if view.app_menu.take().is_some() {
                    cx.notify();
                }
            }))
            .bg(crate::themes::rgb(HEADER))
            .border_b_1()
            .border_color(crate::themes::rgb(BORDER))
            .child(
                button(
                    "menu-toggle",
                    "Menu",
                    if self.menu_visible {
                        "隐藏菜单"
                    } else {
                        "显示菜单"
                    },
                    false,
                )
                .on_click(cx.listener(|view, _: &ClickEvent, _, cx| {
                    view.app_menu = None;
                    if view.config_writable {
                        view.change_settings(cx, |settings| {
                            settings.menu_bar_visible = !settings.menu_bar_visible
                        });
                    } else {
                        view.menu_visible = !view.menu_visible;
                    }
                    cx.notify();
                })),
            )
            .child(
                button("new-connection", "Plus", "新建连接", true)
                    .bg(crate::themes::rgb(0x5ad4b3))
                    .text_color(crate::themes::rgb(0x13211b))
                    .hover(|style| style.bg(crate::themes::rgb(0x72e2c4)))
                    .on_click(cx.listener(|view, _: &ClickEvent, window, cx| {
                        view.show_new_connection(window, cx)
                    })),
            )
            .child(
                button(
                    "reconnect",
                    if connected { "Power" } else { "RotateCw" },
                    if connected {
                        "断开连接"
                    } else {
                        "重新连接"
                    },
                    false,
                )
                .when(!enabled, |el| el.opacity(0.5))
                .text_color(crate::themes::rgb(if enabled { TEXT } else { 0x74786c }))
                .on_click(cx.listener(move |view, _: &ClickEvent, window, cx| {
                    if enabled {
                        view.toggle_connection(window, cx);
                    }
                })),
            )
            .child(Self::drag_area())
            .children((!self.menu_visible).then(|| self.window_controls(window, cx)))
    }

    fn finish_resize(&mut self, event: &MouseUpEvent, outside: bool, cx: &mut Context<Self>) {
        self.finish_command_resize(cx);
        if self.split.as_mut().is_some_and(|s| s.drag.take().is_some()) {
            self.save_layout(cx);
        }
        if let Some(width) = self.sidebar_resize.take() {
            if !self.sidebar_pinned
                && (outside || event.position.x >= px(width as f32) || event.position.x < px(0.))
            {
                self.slide_sidebar(false);
            }
            self.change_settings(cx, |s| s.sidebar_width = width);
        }
    }

    fn slide_sidebar(&mut self, open: bool) {
        if self.sidebar_open != open {
            let start = self.sidebar_fraction();
            self.sidebar_open = open;
            self.sidebar_motion = Some((std::time::Instant::now(), start));
        }
    }
    fn sidebar_fraction(&self) -> f32 {
        let end = if self.sidebar_open { 1. } else { 0. };
        let Some((start, from)) = self.sidebar_motion else {
            return end;
        };
        let time = (start.elapsed().as_secs_f32() / 0.22).min(1.);
        from + (end - from) * time * time * (3. - 2. * time)
    }
    fn sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let fraction = self.sidebar_fraction();
        let expanded = fraction > 0.;
        let fade = (fraction / 0.55).clamp(0., 1.);
        let width = self
            .sidebar_resize
            .unwrap_or(self.config.settings.sidebar_width)
            .clamp(210, 420);
        let search = self.profile_search.read(cx).value().to_lowercase();
        let mut groups = std::collections::BTreeMap::<String, Vec<usize>>::new();
        for name in &self.config.session_groups {
            if search.is_empty() || name.to_lowercase().contains(&search) {
                groups.entry(name.clone()).or_default();
            }
        }
        for (i, p) in self.config.profiles.iter().enumerate() {
            if search.is_empty()
                || [&p.name, &p.group, p.target.label()]
                    .iter()
                    .any(|s| s.to_lowercase().contains(&search))
            {
                groups
                    .entry(if p.group.is_empty() {
                        tr("默认分组").to_owned()
                    } else {
                        p.group.clone()
                    })
                    .or_default()
                    .push(i);
            }
        }
        let gear = div()
            .id("gear")
            .flex()
            .items_center()
            .justify_center()
            .gap_2()
            .h(px(44.))
            .flex_shrink_0()
            .cursor_pointer()
            .child(icon("Settings", 16., 0x9bafc8))
            .children((fraction > 0.35).then(|| {
                div()
                    .whitespace_nowrap()
                    .opacity(((fraction - 0.35) / 0.65).clamp(0., 1.))
                    .child(tr("偏好设置"))
            }))
            .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                v.show_tools(ToolsDialog::Preferences, w, cx)
            }));
        div()
            .id("sidebar")
            .relative()
            .overflow_hidden()
            .w(px(32. + (width as f32 - 32.) * fraction))
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(crate::themes::rgb(PANEL))
            .border_r_1()
            .border_color(crate::themes::rgb(BORDER))
            .on_hover(cx.listener(|v, on: &bool, _, cx| {
                if !*on {
                    v.sidebar_delay = None;
                    if !v.sidebar_pinned && v.sidebar_resize.is_none() && v.profile_menu.is_none() {
                        v.slide_sidebar(false);
                        cx.notify();
                    }
                }
            }))
            .children((fade < 1.).then(|| {
                use crate::themes::{color, readable, selected_tab};
                let surface = selected_tab(color(PANEL), color(ACCENT));
                div()
                    .absolute()
                    .top_0()
                    .left_0()
                    .w(px(31.))
                    .opacity(1. - fade)
                    .id("sidebar-collapsed")
                    .on_hover(cx.listener(|v, on: &bool, _, cx| {
                        v.sidebar_delay = None;
                        if *on && !v.sidebar_open {
                            let delay = cx
                                .background_executor()
                                .timer(std::time::Duration::from_millis(500));
                            v.sidebar_delay = Some(cx.spawn(async move |this, cx| {
                                delay.await;
                                let _ = this.update(cx, |v, cx| {
                                    if !v.modal_visible() && v.menu.is_none() {
                                        v.slide_sidebar(true);
                                        cx.notify();
                                    }
                                });
                            }));
                        }
                    }))
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .h(px(if tr("会话管理") == "会话管理" {
                        112.
                    } else {
                        260.
                    }))
                    .bg(gpui_kit::rgb(surface))
                    .text_color(gpui_kit::rgb(readable(color(TEXT), surface)))
                    .cursor_pointer()
                    .children(tr("会话管理").chars().map(|letter| {
                        div()
                            .line_height(px(if letter.is_ascii() { 16. } else { 18. }))
                            .text_size(px(13.))
                            .font_weight(gpui_kit::FontWeight::SEMIBOLD)
                            .child(letter.to_string())
                    }))
                    .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                        v.sidebar_delay = None;
                        v.slide_sidebar(true);
                        cx.notify();
                    }))
            }))
            .children((!expanded).then(|| div().flex_1()))
            .children(expanded.then(|| {
                div()
                    .w(px(width as f32 - 1.))
                    .opacity(fade)
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_h(px(0.))
                    .px(px(10.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap_2()
                            .h(px(69.))
                            .pt(px(5.))
                            .flex_shrink_0()
                            .child(
                                div()
                                    .font_weight(gpui_kit::FontWeight::SEMIBOLD)
                                    .text_size(px(14.))
                                    .child(tr("会话管理")),
                            )
                            .pl(px(9.))
                            .pr(px(8.))
                            .child(
                                div()
                                    .rounded(px(4.))
                                    .px(px(5.))
                                    .bg(crate::themes::rgb(0x28364a))
                                    .child(self.config.profiles.len().to_string()),
                            )
                            .child(div().flex_1())
                            .child(
                                div()
                                    .id("add-session-group")
                                    .cursor_pointer()
                                    .child(icon("FolderPlus", 17., MUTED))
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        v.show_tools(ToolsDialog::SessionGroup, w, cx)
                                    })),
                            )
                            .child(
                                div()
                                    .id("add-profile")
                                    .cursor_pointer()
                                    .child(icon("Plus", 17., MUTED))
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        v.show_new_connection(w, cx)
                                    })),
                            )
                            .child(
                                div()
                                    .id("pin")
                                    .cursor_pointer()
                                    .child(icon(
                                        "Pin",
                                        17.,
                                        if self.sidebar_pinned { ACCENT } else { MUTED },
                                    ))
                                    .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                                        v.sidebar_pinned = !v.sidebar_pinned;
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(
                        div()
                            .bg(crate::themes::rgb(HEADER))
                            .rounded(px(6.))
                            .border_1()
                            .border_color(crate::themes::rgb(BORDER))
                            .flex()
                            .items_center()
                            .px_2()
                            .gap_1()
                            .h(px(35.))
                            .flex_shrink_0()
                            .child(icon("Search", 14., MUTED))
                            .child(
                                div().flex_1().child(
                                    Input::new(&self.profile_search)
                                        .appearance(false)
                                        .bordered(false),
                                ),
                            ),
                    )
                    .child(
                        div()
                            .id("profile-scroll")
                            .mt(px(16.))
                            .overflow_y_scroll()
                            .flex_1()
                            .min_h(px(0.))
                            .children(groups.is_empty().then(|| {
                                div()
                                    .mt(px(42.))
                                    .flex()
                                    .flex_col()
                                    .gap_3()
                                    .items_center()
                                    .text_color(crate::themes::rgb(MUTED))
                                    .child(icon("Folder", 28., MUTED))
                                    .child(tr(if self.config.profiles.is_empty() {
                                        "还没有保存的会话"
                                    } else {
                                        "没有匹配的会话"
                                    }))
                                    .children(self.config.profiles.is_empty().then(|| {
                                        Self::button("create-first", tr("创建第一个连接")).on_click(
                                            cx.listener(|v, _: &ClickEvent, w, cx| {
                                                v.show_new_connection(w, cx)
                                            }),
                                        )
                                    }))
                            }))
                            .children(groups.into_iter().enumerate().map(|(i, (group, items))| {
                                let hidden = self.folded.contains(&group);
                                div()
                                    .child(
                                        div()
                                            .id(("group", i))
                                            .cursor_pointer()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .h(px(36.))
                                            .text_color(crate::themes::rgb(MUTED))
                                            .child(icon(
                                                if hidden {
                                                    "ChevronRight"
                                                } else {
                                                    "ChevronDown"
                                                },
                                                14.,
                                                MUTED,
                                            ))
                                            .child(icon("Folder", 14., MUTED))
                                            .child(div().flex_1().truncate().child(group.clone()))
                                            .child(items.len().to_string())
                                            .on_click(cx.listener(
                                                move |v, _: &ClickEvent, _, cx| {
                                                    if !v.folded.remove(&group) {
                                                        v.folded.insert(group.clone());
                                                    }
                                                    cx.notify();
                                                },
                                            )),
                                    )
                                    .children(
                                        items
                                            .into_iter()
                                            .filter(|_| !hidden)
                                            .map(|idx| self.profile_row(idx, cx)),
                                    )
                            })),
                    )
            }))
            .child(gear)
            .children(self.sidebar_open.then(|| {
                div()
                    .absolute()
                    .right_0()
                    .top_0()
                    .bottom_0()
                    .w(px(5.))
                    .cursor_col_resize()
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |v, _: &MouseDownEvent, _, _| {
                            v.sidebar_resize = Some(width)
                        }),
                    )
            }))
    }

    fn profile_row(&self, index: usize, cx: &Context<Self>) -> impl IntoElement {
        let p = &self.config.profiles[index];
        let (glyph, detail) = match &p.target {
            Target::Serial {
                port,
                baud,
                options,
            } => (
                if options.assistant.is_some() {
                    "Activity"
                } else {
                    "Cable"
                },
                format!("{port} · {baud}"),
            ),
            Target::Ssh { host, username, .. } => ("Server", format!("{username}@{host}")),
            Target::Local { shell, cwd, .. } => {
                ("Terminal", format!("{} {}", shell.code(), cwd.display()))
            }
        };
        let active = self.profile_menu == Some(index);
        let selected = self
            .sessions
            .iter()
            .any(|s| s.id == self.active && s.profile_id.as_ref() == Some(&p.id));
        let online = self
            .sessions
            .iter()
            .any(|s| s.profile_id.as_ref() == Some(&p.id) && s.status == Status::Connected);
        let light = crate::themes::ratio(crate::themes::color(PANEL), 0)
            > crate::themes::ratio(crate::themes::color(PANEL), 0xffffff);
        let (hover_bg, selected_bg, selected_hover) = if light {
            (0xd6e5f5, 0xc2e3dc, 0xa6d7cd)
        } else {
            (0x374451, 0x203434, 0x315954)
        };
        let (bg, ink) = match glyph {
            "Terminal" => (0x403823, 0xe8c982),
            "Server" => (0x243641, 0x81b1da),
            "Activity" => (crate::themes::color(0x203d38), 0x68ddbd),
            _ => (0x302b40, 0xb3a0d8),
        };
        div()
            .id(("session-row", index))
            .relative()
            .flex()
            .items_center()
            .h(px(59.))
            .mt(px(3.))
            .rounded(px(6.))
            .border_1()
            .border_color(gpui_kit::transparent_black())
            .when(selected || active, |e| {
                e.bg(gpui_kit::rgb(selected_bg))
                    .border_color(gpui_kit::rgba(0x72d7bb1c))
            })
            .hover(|s| {
                s.border_color(gpui_kit::rgba(0x72d7bb66)).bg(gpui_kit::rgb(
                    if selected || active {
                        selected_hover
                    } else {
                        hover_bg
                    },
                ))
            })
            .child(
                div()
                    .id(("profile", index))
                    .flex_1()
                    .min_w(px(0.))
                    .overflow_hidden()
                    .cursor_pointer()
                    .flex()
                    .items_center()
                    .h_full()
                    .px(px(8.))
                    .gap(px(10.))
                    .child(
                        div()
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .size(px(30.))
                            .rounded(px(7.))
                            .bg(gpui_kit::rgb(bg))
                            .child(icon(glyph, 17., ink)),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .flex()
                            .flex_col()
                            .gap(px(5.))
                            .child(
                                div()
                                    .truncate()
                                    .text_size(px(15.))
                                    .line_height(px(18.))
                                    .font_weight(gpui_kit::FontWeight::MEDIUM)
                                    .child(p.name.clone()),
                            )
                            .child(
                                div()
                                    .truncate()
                                    .line_height(px(14.))
                                    .text_size(px(12.))
                                    .text_color(crate::themes::rgb(MUTED))
                                    .child(detail),
                            ),
                    )
                    .children(online.then(|| {
                        div()
                            .size(px(7.))
                            .rounded_full()
                            .bg(gpui_kit::rgb(0x68ddbd))
                    }))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |v, e: &MouseDownEvent, w, cx| {
                            if e.click_count == 2 {
                                v.profile_action(index, 0, w, cx);
                            } else {
                                v.profile_menu = None;
                                cx.notify();
                            }
                        }),
                    )
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(move |v, _: &MouseDownEvent, _, cx| {
                            v.profile_menu = Some(index);
                            cx.notify();
                        }),
                    ),
            )
            .child(
                div()
                    .id(("profile-menu", index))
                    .cursor_pointer()
                    .rounded(px(4.))
                    .hover(|s| s.bg(gpui_kit::rgba(0x8098af44)))
                    .p_1()
                    .child(icon("Ellipsis", 17., MUTED))
                    .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                        v.profile_menu = (!active).then_some(index);
                        cx.notify();
                    })),
            )
            .children(active.then(|| {
                gpui_kit::deferred(
                    div()
                        .absolute()
                        .top(px(38.))
                        .right(px(4.))
                        .occlude()
                        .w(px(if crate::locale::is_english() {
                            212.
                        } else {
                            146.
                        }))
                        .rounded(px(6.))
                        .p_1()
                        .bg(crate::themes::rgb(RAISED))
                        .border_1()
                        .border_color(crate::themes::rgb(BORDER))
                        .children(
                            [
                                ("Power", "连接"),
                                ("Pencil", "编辑"),
                                ("Copy", "复制配置"),
                                ("Trash2", "删除"),
                            ]
                            .into_iter()
                            .enumerate()
                            .map(|(i, (glyph, text))| {
                                div()
                                    .id(("profile-action", i))
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .h(px(34.))
                                    .px_2()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(crate::themes::rgb(HEADER)))
                                    .child(icon(glyph, 15., MUTED))
                                    .child(tr(text))
                                    .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                        v.profile_action(index, i, w, cx)
                                    }))
                            }),
                        ),
                )
                .with_priority(1)
            }))
    }
    fn profile_action(
        &mut self,
        index: usize,
        action: usize,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.profile_menu = None;
        let Some(mut p) = self.config.profiles.get(index).cloned() else {
            return;
        };
        match action {
            0 => {
                self.open_target(p.target, p.name, Some(p.id), w, cx);
            }
            1 => self.edit_profile(p, w, cx),
            2 => {
                let mut next = self.config.clone();
                if next.profiles.len() >= 500 {
                    self.operation_error = Some("会话配置已达上限".into());
                    cx.notify();
                    return;
                }
                p.name = format!("{}{}", p.name, tr(" 副本"))
                    .chars()
                    .take(100)
                    .collect();
                p.id = uuid::Uuid::new_v4().to_string();
                if let Target::Ssh { ssh, .. } = &mut p.target {
                    ssh.credential_id = None;
                }
                next.profiles.insert(index + 1, p);
                if self.update_config(next, cx) {
                    self.show_toast("已复制连接配置，未复制凭据", 6, cx);
                }
            }
            _ => {
                self.deleting = Some(p.id);
                w.focus(&self.overlay_focus, cx);
            }
        }
        cx.notify();
    }

    pub(super) fn save_tab_edit(&mut self, cx: &mut Context<Self>) {
        if let Some(edit) = self.tab_edit.take()
            && let Some(s) = self.sessions.iter_mut().find(|s| s.id == edit.id)
        {
            let name: String = edit
                .name
                .read(cx)
                .value()
                .trim()
                .chars()
                .take(100)
                .collect();
            if name.is_empty() {
                cx.notify();
                return;
            }
            if name != s.name {
                if let Some(log) = &s.logger
                    && let Err(e) = log.rename(&name)
                {
                    self.operation_error = Some(e);
                }
                s.name = name;
            }
            let c = edit.color.read(cx).value().to_string();
            s.color = u32::from_str_radix(c.trim_start_matches('#'), 16)
                .ok()
                .filter(|c| *c <= 0xffffff);
        }
        cx.notify();
    }
    fn pick_tab_color(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(edit) = &self.tab_edit else { return };
        let color = edit.color.downgrade();
        let initial = u32::from_str_radix(edit.color.read(cx).value().trim_start_matches('#'), 16)
            .unwrap_or(0x68ddbd);
        let choice = cx.background_executor().spawn(async move {
            use windows_sys::Win32::UI::Controls::Dialogs::*;
            let mut custom = [0u32; 16];
            let mut dialog = CHOOSECOLORW {
                lStructSize: std::mem::size_of::<CHOOSECOLORW>() as u32,
                rgbResult: initial.swap_bytes() >> 8,
                lpCustColors: custom.as_mut_ptr(),
                Flags: CC_RGBINIT | CC_FULLOPEN,
                ..Default::default()
            };
            // The modal call borrows the custom colors until it returns.
            (unsafe { ChooseColorW(&mut dialog) } != 0)
                .then_some(dialog.rgbResult.swap_bytes() >> 8)
        });
        cx.spawn_in(window, async move |view, cx| {
            if let Some(value) = choice.await {
                let _ = cx.update(|w, cx| {
                    let _ = color.update(cx, |s, cx| s.set_value(format!("#{value:06x}"), w, cx));
                    let _ = view.update(cx, |_, cx| cx.notify());
                });
            }
        })
        .detach();
    }
    fn tab_popover(&self, t: &TabEdit, cx: &Context<Self>) -> Div {
        div()
            .absolute()
            .top(px(if self.menu_visible { 103. } else { 71. }))
            .left(px(t.x))
            .shadow_xl()
            .w(px(278.))
            .occlude()
            .flex()
            .flex_col()
            .gap(px(7.))
            .p(px(13.))
            .text_size(px(12.))
            .bg(crate::themes::rgb(RAISED))
            .border_1()
            .border_color(crate::themes::rgb(BORDER))
            .rounded(px(8.))
            .child(tr("标签名称"))
            .child(
                div()
                    .bg(crate::themes::rgb(HEADER))
                    .border_1()
                    .border_color(crate::themes::rgb(BORDER))
                    .rounded(px(5.))
                    .child(Input::new(&t.name).appearance(false).bordered(false)),
            )
            .child(
                div()
                    .text_color(crate::themes::rgb(MUTED))
                    .text_size(px(10.))
                    .line_height(px(16.))
                    .child(tr("仅修改当前打开的会话，不会更改左侧保存的连接。")),
            )
            .child(
                div()
                    .mt(px(5.))
                    .text_size(px(11.))
                    .text_color(crate::themes::rgb(MUTED))
                    .child(tr("标签颜色")),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap_2()
                    .children(
                        ["", "#68ddbd", "#73a7ff", "#bd93f9", "#e8c982"]
                            .into_iter()
                            .enumerate()
                            .map(|(i, c)| {
                                let input = t.color.clone();
                                div()
                                    .id(("color", i))
                                    .cursor_pointer()
                                    .when(i == 0, |el| el.rounded(px(4.)))
                                    .when(i != 0, |el| el.rounded_full())
                                    .when(t.color.read(cx).value().as_ref() == c, |el| {
                                        el.border_2().border_color(crate::themes::rgb(TEXT))
                                    })
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_size(px(10.))
                                    .h(px(if i == 0 { 24. } else { 22. }))
                                    .min_w(px(if i == 0 { 36. } else { 22. }))
                                    .when(i == 0, |el| el.px(px(6.)).whitespace_nowrap())
                                    .bg(gpui_kit::rgb(
                                        u32::from_str_radix(c.trim_start_matches('#'), 16)
                                            .unwrap_or(crate::themes::color(PANEL)),
                                    ))
                                    .children((i == 0).then(|| tr("默认")))
                                    .on_click(cx.listener(move |_, _: &ClickEvent, w, cx| {
                                        input.update(cx, |s, cx| s.set_value(c, w, cx));
                                        cx.notify();
                                    }))
                            }),
                    )
                    .child(
                        div()
                            .id("custom-color")
                            .cursor_pointer()
                            .w(px(25.))
                            .rounded(px(4.))
                            .h(px(24.))
                            .border(px(4.))
                            .border_color(crate::themes::rgb(HEADER))
                            .bg(gpui_kit::rgb(
                                u32::from_str_radix(
                                    t.color.read(cx).value().trim_start_matches('#'),
                                    16,
                                )
                                .unwrap_or(0x68ddbd),
                            ))
                            .on_click(
                                cx.listener(|v, _: &ClickEvent, w, cx| v.pick_tab_color(w, cx)),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap_2()
                    .child(
                        Self::button("dismiss-tab", tr("取消"))
                            .text_size(px(14.))
                            .bg(crate::themes::rgb(HEADER))
                            .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                v.tab_edit = None;
                                v.activate(v.active, w, cx);
                                cx.notify();
                            })),
                    )
                    .child(
                        Self::button("save-tab", tr("保存"))
                            .text_size(px(14.))
                            .bg(crate::themes::rgb(ACCENT))
                            .text_color(crate::themes::rgb(0x20211c))
                            .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                v.save_tab_edit(cx);
                                v.activate(v.active, w, cx);
                            })),
                    ),
            )
    }
    fn tabs(&self, cx: &mut Context<Self>) -> impl IntoElement {
        div()
            .id("session-tabs")
            .h(px(28.))
            .flex_shrink_0()
            .flex()
            .items_stretch()
            .overflow_x_scroll()
            .bg(crate::themes::rgb(HEADER))
            .border_b_1()
            .border_color(crate::themes::rgb(BORDER))
            .children(self.sessions.is_empty().then(|| {
                div()
                    .flex()
                    .items_center()
                    .px_6()
                    .border_t_2()
                    .border_color(crate::themes::rgb(ACCENT))
                    .bg(crate::themes::rgb(BACKGROUND))
                    .gap(px(8.))
                    .child(icon("Terminal", 15., TEXT))
                    .child(tr("工作台"))
            }))
            .children(self.sessions.iter().map(|session| {
                let id = session.id;
                let label = if let Some(sim) = &session.simulated {
                    format!("模拟 {}", sim.slot + 1)
                } else {
                    session.name.clone()
                };
                let failed = matches!(session.status, Status::Failed(_) | Status::Idle)
                    && session.simulated.is_none();
                let active = self.active == id;
                use crate::themes::{color, readable, selected_tab};
                let strip = color(HEADER);
                let accent = session.color.unwrap_or_else(|| color(ACCENT));
                let (surface, label_color) = if failed {
                    (if active { 0xa12c40 } else { 0x50212c }, 0xffe4e7)
                } else if active {
                    (
                        selected_tab(strip, accent),
                        session.color.unwrap_or_else(|| color(TEXT)),
                    )
                } else if session.unread {
                    (0x172231, session.color.unwrap_or(0xc5d8e8))
                } else {
                    (strip, session.color.unwrap_or_else(|| color(MUTED)))
                };
                let edge = if active {
                    readable(if failed { 0xffb6bc } else { accent }, surface)
                } else if failed {
                    0xff7987
                } else {
                    color(BORDER)
                };
                let insertion = cx
                    .has_active_drag()
                    .then_some(self.tab_insertion)
                    .flatten()
                    .filter(|(target, _)| *target == id)
                    .map(|(_, after)| after);
                div()
                    .relative()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap_1()
                    .border_r_1()
                    .border_t(px(if active { 3. } else { 2. }))
                    .border_color(gpui_kit::rgb(edge))
                    .bg(gpui_kit::rgb(surface))
                    .child(
                        div()
                            .id(("session", id))
                            .pl(px(15.))
                            .pr(px(6.))
                            .text_size(px(11.))
                            .h_full()
                            .flex()
                            .items_center()
                            .cursor_pointer()
                            .text_color(gpui_kit::rgb(readable(label_color, surface)))
                            .child(
                                div()
                                    .truncate()
                                    .max_w(px(380.))
                                    .font_weight(gpui_kit::FontWeight::SEMIBOLD)
                                    .text_size(px(
                                        if matches!(session.target, Some(Target::Local { .. })) {
                                            11.
                                        } else {
                                            13.
                                        },
                                    ))
                                    .child(label.clone()),
                            )
                            .children(session.control.lease.is_some().then(|| {
                                div()
                                    .ml(px(12.))
                                    .text_size(px(11.))
                                    .text_color(gpui_kit::rgb(readable(color(ACCENT), surface)))
                                    .child(tr("智能体控制中"))
                            }))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |v, e: &MouseDownEvent, w, cx| {
                                    if e.click_count == 2
                                        && let Some(s) = v.sessions.iter().find(|s| s.id == id)
                                    {
                                        let name = cx.new(|cx| {
                                            super::InputState::new(w, cx)
                                                .default_value(s.name.clone())
                                        });
                                        let color = cx.new(|cx| {
                                            super::InputState::new(w, cx).default_value(
                                                s.color
                                                    .map(|c| format!("#{c:06x}"))
                                                    .unwrap_or_default(),
                                            )
                                        });
                                        let x = (f32::from(e.position.x) - 40.).clamp(
                                            8.,
                                            (f32::from(w.viewport_size().width) - 286.).max(8.),
                                        );
                                        w.focus(&name.read(cx).focus_handle(cx), cx);
                                        v.tab_edit = Some(TabEdit { id, name, color, x });
                                        cx.notify();
                                    }
                                }),
                            )
                            .on_drag(TabDrag { id, label }, |tab, _, _, cx| {
                                cx.new(|_| tab.clone())
                            })
                            .on_click(cx.listener(move |view, _: &ClickEvent, window, cx| {
                                if view.tab_edit.is_none() {
                                    view.activate(id, window, cx)
                                }
                            })),
                    )
                    .children(active.then(|| {
                        div()
                            .id(("session-close", id))
                            .size(px(22.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(4.))
                            .mr(px(2.))
                            .bg(gpui_kit::rgb(0xa94450))
                            .hover(|s| s.bg(gpui_kit::rgb(0xcf4d5b)))
                            .cursor_pointer()
                            .child(icon("X", 13., 0xffffff))
                            .on_click(cx.listener(move |view, _: &ClickEvent, window, cx| {
                                view.close(id, window, cx)
                            }))
                    }))
                    .children(insertion.map(|after| {
                        let marker = div()
                            .absolute()
                            .top_0()
                            .bottom_0()
                            .w(px(2.))
                            .bg(crate::themes::rgb(ACCENT));
                        if after {
                            marker.right_0()
                        } else {
                            marker.left_0()
                        }
                    }))
                    .on_drag_move(
                        cx.listener(move |view, drag: &DragMoveEvent<TabDrag>, _, cx| {
                            let target = if drag.drag(cx).id != id
                                && drag.bounds.contains(&drag.event.position)
                            {
                                Some((
                                    id,
                                    drag.event.position.x
                                        > drag.bounds.origin.x + drag.bounds.size.width / 2.,
                                ))
                            } else if view.tab_insertion.is_some_and(|(target, _)| target == id) {
                                None
                            } else {
                                return;
                            };
                            if view.tab_insertion != target {
                                view.tab_insertion = target;
                                cx.notify();
                            }
                        }),
                    )
                    .on_drop(cx.listener(move |view, tab: &TabDrag, _, cx| {
                        view.move_tab(tab.id, id, cx);
                    }))
            }))
            .children((!self.sessions.is_empty()).then(|| {
                div()
                    .flex_1()
                    .min_w(px(36.))
                    .drag_over::<TabDrag>(|style, _, _, _| style.bg(crate::themes::rgb(RAISED)))
                    .on_drop(cx.listener(|view, tab: &TabDrag, window, cx| {
                        if window.mouse_position().x >= window.viewport_size().width - px(48.) {
                            view.dock_tab(tab.id, view.split.map_or(0, |s| s.focus), window, cx);
                        } else if let Some(last) = view.sessions.last() {
                            let id = last.id;
                            view.tab_insertion = Some((id, true));
                            view.move_tab(tab.id, id, cx);
                        }
                    }))
            }))
            .children(self.sessions.iter().find(|s| s.id == self.active).map(|s| {
                let serial = matches!(s.target, Some(Target::Serial { .. }));
                let local = matches!(s.target, Some(Target::Local { .. }));
                let summary = match &s.target {
                    Some(Target::Serial { port, baud, .. }) => format!("{port} / {baud}"),
                    Some(Target::Ssh {
                        host,
                        username,
                        port,
                        ..
                    }) => format!("{username}@{host}:{port}"),
                    Some(Target::Local { shell, cwd, .. }) => format!(
                        "{} / {}",
                        shell.code(),
                        if let Some(d) = &s.current_dir {
                            d.clone()
                        } else if cwd.as_os_str().is_empty() {
                            std::env::var("USERPROFILE").unwrap_or_default()
                        } else {
                            cwd.display().to_string()
                        }
                    ),
                    _ => String::new(),
                };
                let connected = s.status == Status::Connected;
                let id = s.id;
                div()
                    .flex()
                    .items_center()
                    .gap(px(9.))
                    .pr_2()
                    .text_size(px(11.))
                    .text_color(crate::themes::rgb(MUTED))
                    .child(summary)
                    .child(
                        div()
                            .px_1()
                            .rounded(px(3.))
                            .bg(crate::themes::rgb(if connected {
                                0x234039
                            } else {
                                RAISED
                            }))
                            .text_color(crate::themes::rgb(if connected {
                                0x68ddbd
                            } else {
                                MUTED
                            }))
                            .when(matches!(s.status, Status::Failed(_)), |b| {
                                b.bg(gpui_kit::rgb(0x482931))
                                    .text_color(gpui_kit::rgb(0xf2afb5))
                            })
                            .child(tr(if matches!(s.status, Status::Failed(_)) {
                                "连接失败"
                            } else if s.status == Status::Connecting {
                                "正在连接…"
                            } else if connected {
                                "已连接"
                            } else if s.has_connected && s.status == Status::Idle {
                                "已断开"
                            } else {
                                "未连接"
                            })),
                    )
                    .child(
                        div()
                            .id("tab-search")
                            .cursor_pointer()
                            .child(icon("Search", 15., MUTED))
                            .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                if let Some(s) = v.sessions.iter().find(|s| s.id == id) {
                                    if v.debug_visible(id) {
                                        v.debug_action(id, "find", w, cx)
                                    } else {
                                        s.terminal.update(cx, |t, cx| t.open_search(w, cx));
                                    }
                                }
                            })),
                    )
                    .children((serial || local).then(|| {
                        div()
                            .id("tab-more")
                            .px_1()
                            .cursor_pointer()
                            .child(icon("Ellipsis", 16., MUTED))
                            .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                                v.terminal_menu = !v.terminal_menu;
                                cx.notify();
                            }))
                    }))
            }))
    }
    fn terminal_actions(&self, cx: &mut Context<Self>) -> Div {
        let session = self.sessions.iter().find(|s| s.id == self.active);
        let mut local = None;
        let labels = if let Some(Target::Local {
            shell,
            cwd,
            local: options,
        }) = session.and_then(|s| s.target.as_ref())
        {
            let dir = if let Some(d) = session.and_then(|s| s.current_dir.clone()) {
                d
            } else if cwd.as_os_str().is_empty() {
                std::env::var("USERPROFILE").unwrap_or_default()
            } else {
                cwd.display().to_string()
            };
            let mut options = options.clone();
            options.startup_command.clear();
            local = Some((*shell, dir, options));
            vec![
                "命令历史",
                "复制当前目录",
                "在资源管理器打开",
                "以当前目录复制新标签",
            ]
        } else {
            vec![
                if session.is_some_and(|s| s.paused) {
                    "继续显示串口输出"
                } else {
                    "暂停显示串口输出"
                },
                "发送 Break",
                "串口调试助手",
            ]
        };
        div()
            .absolute()
            .right(px(8.))
            .top(px(if self.menu_visible { 103. } else { 71. }))
            .occlude()
            .bg(crate::themes::rgb(RAISED))
            .border_1()
            .border_color(crate::themes::rgb(BORDER))
            .rounded(px(6.))
            .p_1()
            .w(px(if crate::locale::is_english() {
                310.
            } else {
                218.
            }))
            .children(labels.into_iter().enumerate().map(|(i, label)| {
                let local = local.clone();
                div()
                    .id(("terminal-action", i))
                    .cursor_pointer()
                    .px_2()
                    .py_2()
                    .hover(|s| s.bg(crate::themes::rgb(PANEL)))
                    .child(tr(label))
                    .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                        v.terminal_menu = false;
                        if let Some((shell, dir, options)) = &local {
                            match i {
                                0 => v.show_tools(ToolsDialog::History, w, cx),
                                1 => cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(
                                    dir.clone(),
                                )),
                                2 => {
                                    let folder = if *shell == crate::pty::Shell::Wsl
                                        && dir.starts_with('/')
                                    {
                                        let distro = if options.distribution.is_empty() {
                                            crate::pty::Shell::distributions()
                                                .into_iter()
                                                .next()
                                                .unwrap_or_default()
                                        } else {
                                            options.distribution.clone()
                                        };
                                        format!(r"\\wsl$\{distro}{}", dir.replace('/', r"\"))
                                    } else {
                                        dir.clone()
                                    };
                                    let dir = &folder;
                                    if std::path::Path::new(dir).is_dir() {
                                        let _ = std::process::Command::new("explorer.exe")
                                            .arg(dir)
                                            .spawn();
                                    }
                                }
                                _ => v.open_target(
                                    Target::Local {
                                        shell: *shell,
                                        cwd: dir.into(),
                                        local: options.clone(),
                                    },
                                    shell.code().into(),
                                    None,
                                    w,
                                    cx,
                                ),
                            }
                        } else if i == 2 {
                            v.debug_action(v.active, "view", w, cx);
                        } else if i == 1 {
                            v.serial_break(cx);
                        } else if let Some(s) = v.sessions.iter_mut().find(|s| s.id == v.active) {
                            if s.paused {
                                Self::resume_display(s, cx);
                            } else if s.status == Status::Connected {
                                s.paused = true;
                            }
                        }
                        cx.notify();
                    }))
            }))
    }

    fn welcome(&self, cx: &mut Context<Self>) -> Div {
        let card = |id: &'static str,
                    kind,
                    title: &'static str,
                    desc: &'static str,
                    second: &'static str,
                    action: &'static str,
                    glyph: &'static str,
                    color,
                    width| {
            div()
                .id(id)
                .w(px(width))
                .h(px(194.))
                .flex_shrink_0()
                .flex()
                .flex_col()
                .p(px(16.))
                .rounded(px(10.))
                .border_1()
                .border_color(crate::themes::rgb(0x303c51))
                .bg(crate::themes::rgb(0x171e29))
                .cursor_pointer()
                .hover(|s| {
                    s.bg(crate::themes::rgb(0x202a39))
                        .border_color(crate::themes::rgb(color))
                })
                .child(
                    div()
                        .size(px(39.))
                        .rounded(px(9.))
                        .bg(rgba((color << 8) | 24))
                        .border_1()
                        .border_color(rgba((color << 8) | 50))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(icon(glyph, 21., color)),
                )
                .child(
                    div()
                        .mt(px(12.))
                        .mb(px(7.))
                        .text_size(px(16.))
                        .font_weight(gpui_kit::FontWeight::BOLD)
                        .child(tr(title)),
                )
                .child(
                    div()
                        .text_color(crate::themes::rgb(MUTED))
                        .line_height(px(25.))
                        .child(tr(desc)),
                )
                .child(
                    div()
                        .text_color(crate::themes::rgb(MUTED))
                        .line_height(px(25.))
                        .child(tr(second)),
                )
                .child(div().flex_1())
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .text_color(crate::themes::rgb(color))
                        .child(tr(action))
                        .child(icon("ArrowRight", 16., color)),
                )
                .on_click(
                    cx.listener(move |v, _: &ClickEvent, w, cx| v.show_connection(kind, w, cx)),
                )
        };
        div().size_full().child(
            div()
                .id("welcome-scroll")
                .size_full()
                .overflow_y_scroll()
                .flex()
                .flex_col()
                .items_center()
                .border(px(3.))
                .border_color(crate::themes::rgb(BORDER))
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .items_center()
                        .flex_shrink_0()
                        .my_auto()
                        .relative()
                        .top(px(-8.))
                        .pb(px(12.))
                        .child(
                            div()
                                .size(px(76.))
                                .rounded(px(20.))
                                .bg(crate::themes::rgb(0x203d38))
                                .border_1()
                                .border_color(crate::themes::rgb(0x365750))
                                .flex()
                                .items_center()
                                .justify_center()
                                .relative()
                                .child(icon("Terminal", 41., 0x68ddbd))
                                .child(
                                    div()
                                        .absolute()
                                        .bottom(px(9.))
                                        .right(px(-5.))
                                        .size(px(12.))
                                        .rounded_full()
                                        .border_2()
                                        .border_color(crate::themes::rgb(HEADER))
                                        .bg(crate::themes::rgb(0x68ddbd)),
                                ),
                        )
                        .child(
                            div()
                                .mt(px(18.))
                                .h(px(57.))
                                .text_size(px(28.))
                                .font_weight(gpui_kit::FontWeight::BOLD)
                                .child(tr("连接，从这里开始")),
                        )
                        .child(div().h(px(14.)))
                        .child(
                            div()
                                .flex()
                                .gap(px(16.))
                                .child(card(
                                    "welcome-ssh",
                                    ConnectionKind::Ssh,
                                    "SSH 连接",
                                    "安全连接 Linux 服务器",
                                    "支持密码与私钥认证",
                                    "新建 SSH 会话",
                                    "Server",
                                    0x70e0c3,
                                    307.,
                                ))
                                .child(card(
                                    "welcome-serial",
                                    ConnectionKind::Serial,
                                    "串口连接",
                                    "连接开发板与串口设备",
                                    "灵活配置通信参数",
                                    "新建串口会话",
                                    "Cable",
                                    0x9cbaff,
                                    307.,
                                )),
                        )
                        .child(div().h(px(16.)))
                        .child(
                            div()
                                .flex()
                                .gap(px(16.))
                                .child(card(
                                    "welcome-local",
                                    ConnectionKind::Local,
                                    "本地终端",
                                    "PowerShell、CMD、WSL",
                                    "与 Git Bash",
                                    "新建本地终端",
                                    "Terminal",
                                    0xeaca79,
                                    307.,
                                ))
                                .child(card(
                                    "welcome-debug",
                                    ConnectionKind::Debug,
                                    "串口调试助手",
                                    "查看原始字节与 HEX 数据",
                                    "支持定时发送和收发统计",
                                    "新建调试会话",
                                    "Activity",
                                    0x68ddbd,
                                    307.,
                                )),
                        )
                        .child(
                            div()
                                .mt(px(12.))
                                .flex()
                                .items_center()
                                .gap_2()
                                .text_color(crate::themes::rgb(MUTED))
                                .text_size(px(12.))
                                .child(icon("ShieldCheck", 15., MUTED))
                                .child(tr("配置本地保存 · 凭据由 Windows 安全保管")),
                        ),
                ),
        )
    }

    pub(super) fn modal_visible(&self) -> bool {
        self.close_request.is_some()
            || self.import_pending.is_some()
            || self.retry_input.is_some()
            || self.file_dialog.is_some()
            || self.deleting.is_some()
            || self.connection.is_some()
            || self.about_open
            || self.tools_dialog.is_some()
    }

    fn retry_ssh(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let Some((id, input)) = &self.retry_input else {
            return;
        };
        let Some(s) = self.sessions.iter_mut().find(|s| {
            s.id == *id
                && s.id == self.active
                && matches!(s.status, Status::Failed(_))
                && matches!(s.target, Some(Target::Ssh { .. }))
        }) else {
            return;
        };
        let secret = input.read(cx).value().to_string();
        if secret.encode_utf16().count() > 1200 {
            return;
        }
        if secret.is_empty()
            || s.commands
                .try_send(super::Command::RetrySsh(crate::pty::Secret(secret)))
                .is_err()
        {
            return;
        }
        s.status = Status::Connecting;
        self.close_overlay(w, cx);
    }
    fn connection_error(&self, cx: &Context<Self>) -> Option<Div> {
        let s = self.sessions.iter().find(|s| s.id == self.active)?;
        let (Some(target @ (Target::Serial { .. } | Target::Ssh { .. })), Status::Failed(error)) =
            (&s.target, &s.status)
        else {
            return None;
        };
        let id = s.id;
        Some(
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap_3()
                .px(px(16.))
                .py(px(9.))
                .text_size(px(11.))
                .line_height(px(16.))
                .text_color(gpui_kit::rgb(0xf2afb5))
                .bg(gpui_kit::rgb(0x32212b))
                .border_b_1()
                .border_color(gpui_kit::rgb(0x59323e))
                .child(div().flex_1().min_w(px(0.)).truncate().child(error.clone()))
                .children(matches!(target, Target::Ssh { .. }).then(|| {
                    div()
                        .id("retry-ssh")
                        .cursor_pointer()
                        .hover(|s| s.underline())
                        .child(tr("重新输入凭据"))
                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                            let input = cx.new(|cx| super::InputState::new(w, cx).masked(true));
                            cx.subscribe_in(&input, w, |v, _, e: &super::InputEvent, w, cx| {
                                if matches!(e, super::InputEvent::PressEnter { .. })
                                    && v.close_request.is_none()
                                {
                                    v.retry_ssh(w, cx)
                                }
                            })
                            .detach();
                            w.focus(&input.focus_handle(cx), cx);
                            v.retry_input = Some((id, input));
                            cx.notify()
                        }))
                })),
        )
    }
    fn overlay(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let close =
            |view: &mut Workspace,
             _: &ClickEvent,
             window: &mut Window,
             cx: &mut Context<Workspace>| view.close_overlay(window, cx);
        let dialog = div()
            .id("configuration-dialog")
            .w(px(if self.tools_dialog == Some(ToolsDialog::Scripts) {
                1000.
            } else if matches!(
                self.tools_dialog,
                Some(ToolsDialog::Group | ToolsDialog::SessionGroup)
            ) {
                410.
            } else if self.tools_dialog == Some(ToolsDialog::Quick) {
                480.
            } else if self.tools_dialog == Some(ToolsDialog::History) {
                900.
            } else if matches!(self.tools_dialog, Some(ToolsDialog::Agent)) {
                850.
            } else if self.tools_dialog == Some(ToolsDialog::Preferences) {
                680.
            } else {
                560.
            }))
            .max_w_full()
            .max_h_full()
            .overflow_y_scroll()
            .p_5()
            .rounded(px(12.))
            .bg(crate::themes::rgb(PANEL))
            .border_1()
            .border_color(crate::themes::rgb(BORDER))
            .flex()
            .flex_col()
            .gap_3();
        let dialog = if matches!(
            self.tools_dialog,
            Some(
                ToolsDialog::History
                    | ToolsDialog::Logs
                    | ToolsDialog::Scripts
                    | ToolsDialog::Agent
                    | ToolsDialog::Quick
                    | ToolsDialog::Group
                    | ToolsDialog::SessionGroup
            )
        ) {
            dialog.p_0().gap_0()
        } else {
            dialog
        };
        let content = if let Some(req) = self.close_request {
            let (title, message) = match req {
                CloseRequest::Application => (
                    tr("退出 ShellXu"),
                    tr(
                        if self.sessions.iter().any(|s| {
                            matches!(
                                s.status,
                                Status::Connecting | Status::Connected | Status::Disconnecting
                            )
                        }) {
                            "退出将断开所有正在运行的会话，确定退出吗？"
                        } else {
                            "确定退出 ShellXu 吗？"
                        },
                    )
                    .to_string(),
                ),
                CloseRequest::Session(id) => (
                    tr("关闭会话"),
                    format!(
                        "{}「{}」？",
                        tr("确定断开并关闭会话"),
                        self.sessions
                            .iter()
                            .find(|s| s.id == id)
                            .map(|s| s.name.as_str())
                            .unwrap_or_default()
                    ),
                ),
            };
            dialog
                .w(px(430.))
                .p_5()
                .gap_4()
                .child(
                    div()
                        .text_size(px(20.))
                        .font_weight(gpui_kit::FontWeight::BOLD)
                        .child(title),
                )
                .child(message)
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_3()
                        .child(
                            Self::button("dismiss-close", tr("取消"))
                                .py_2()
                                .on_click(cx.listener(close)),
                        )
                        .child(
                            Self::button("approve-close", tr("确定"))
                                .py_2()
                                .bg(gpui_kit::rgb(0xa84250))
                                .text_color(gpui_kit::rgb(0xffffff))
                                .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                    match v.close_request.take() {
                                        Some(CloseRequest::Session(id)) => {
                                            v.finish_close(id, w, cx)
                                        }
                                        Some(CloseRequest::Application) => w.remove_window(),
                                        None => {}
                                    }
                                })),
                        ),
                )
        } else if let Some(imported) = &self.import_pending {
            dialog
                .w(px(480.))
                .p_6()
                .gap_4()
                .child(
                    div()
                        .text_size(px(20.))
                        .font_weight(gpui_kit::FontWeight::BOLD)
                        .child(tr("导入配置？")),
                )
                .child(
                    tr("将导入 {0} 个会话，并替换当前偏好设置和快捷命令。")
                        .replace("{0}", &imported.profiles.len().to_string()),
                )
                .child(div().text_color(crate::themes::rgb(MUTED)).child(tr(
                    "同 ID 的会话配置将被更新，其他已有会话保留。密码和私钥口令不会从文件导入。",
                )))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_3()
                        .child(
                            Self::button("import-cancel", tr("取消"))
                                .py_2()
                                .on_click(cx.listener(close)),
                        )
                        .child(
                            Self::button("import-ok", tr("导入"))
                                .py_2()
                                .bg(crate::themes::rgb(ACCENT))
                                .text_color(crate::themes::rgb(0x20211c))
                                .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                    let Some(incoming) = v.import_pending.take() else {
                                        return;
                                    };
                                    let mut next = v.config.clone();
                                    v.close_overlay(w, cx);
                                    if let Err(e) = next.merge(incoming) {
                                        v.operation_error = Some(e.to_string());
                                        cx.notify();
                                        return;
                                    }
                                    if v.update_config(next, cx) {
                                        v.quick_group = "default".into();
                                        v.show_config_toast(true, cx)
                                    }
                                })),
                        ),
                )
        } else if let Some((id, input)) = &self.retry_input {
            let session = self.sessions.iter().find(|s| s.id == *id);
            let key = matches!(session.and_then(|s|s.target.as_ref()),Some(Target::Ssh{key,..}) if !key.as_os_str().is_empty());
            dialog
                .w(px(410.))
                .p(px(27.))
                .gap(px(15.))
                .child(
                    div()
                        .text_size(px(21.))
                        .font_weight(gpui_kit::FontWeight::BOLD)
                        .child(tr("重新输入凭据")),
                )
                .child(
                    div()
                        .text_color(crate::themes::rgb(MUTED))
                        .text_size(px(12.))
                        .child(format!(
                            "{} {}",
                            session.map(|s| s.name.as_str()).unwrap_or_default(),
                            tr("· 仅用于当前会话")
                        )),
                )
                .child(div().text_size(px(12.)).child(tr(if key {
                    "私钥口令"
                } else {
                    "密码"
                })))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .h(px(40.))
                        .rounded(px(6.))
                        .border_1()
                        .border_color(crate::themes::rgb(ACCENT))
                        .bg(crate::themes::rgb(HEADER))
                        .child(Input::new(input).appearance(false).bordered(false)),
                )
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_3()
                        .child(
                            Self::button("retry-cancel", tr("取消")).on_click(cx.listener(close)),
                        )
                        .child(
                            Self::button("retry-ok", tr("重新连接"))
                                .bg(crate::themes::rgb(ACCENT))
                                .text_color(crate::themes::rgb(0x20211c))
                                .on_click(
                                    cx.listener(|v, _: &ClickEvent, w, cx| v.retry_ssh(w, cx)),
                                ),
                        ),
                )
        } else if let Some((id, name, size, choice)) = &self.file_dialog {
            self.file_transfer_dialog(*id, name, *size, *choice, cx)
        } else if let Some(id) = &self.deleting {
            let name = self
                .config
                .profiles
                .iter()
                .find(|p| p.id == *id)
                .map(|p| p.name.clone())
                .unwrap_or_default();
            dialog
                .w(px(420.))
                .child("删除会话")
                .child(format!("确定删除「{name}」吗？"))
                .child(
                    div()
                        .flex()
                        .justify_end()
                        .gap_2()
                        .child(Self::button("keep", "取消").on_click(cx.listener(close)))
                        .child(Self::button("delete", "删除").on_click(cx.listener(
                            |v, _: &ClickEvent, w, cx| {
                                if let Some(id) = v.deleting.take() {
                                    v.remove_profile(&id, cx);
                                }
                                v.close_overlay(w, cx);
                            },
                        ))),
                )
        } else if self.tools_dialog == Some(ToolsDialog::Preferences) {
            div()
                .id("preferences-shell")
                .flex()
                .flex_col()
                .w(px(if self.editing_colors() { 1060. } else { 680. }))
                .max_w_full()
                .max_h_full()
                .overflow_hidden()
                .when(self.editing_colors(), |v| v.h_full().max_h(px(890.)))
                .rounded(px(12.))
                .border_1()
                .border_color(crate::themes::rgb(BORDER))
                .bg(crate::themes::rgb(PANEL))
                .when(self.editing_colors(), |v| v.px(px(27.)).pt(px(16.)))
                .child(
                    div()
                        .id("prefs-scroll")
                        .when(self.editing_colors(), |v| v.flex_1())
                        .min_h(px(0.))
                        .overflow_y_scroll()
                        .child(self.tools_content(ToolsDialog::Preferences, window, cx)),
                )
                .children(self.operation_error.as_ref().map(|e| {
                    div()
                        .text_color(crate::themes::rgb(0xffaa80))
                        .child(e.clone())
                }))
                .child(self.preferences_footer(cx))
        } else if let Some(tools) = self.tools_dialog {
            dialog
                .child(self.tools_content(tools, window, cx))
                .children(self.operation_error.as_ref().map(|error| {
                    div()
                        .text_color(crate::themes::rgb(0xffaa80))
                        .child(error.clone())
                }))
                .children(
                    (!matches!(
                        tools,
                        ToolsDialog::History
                            | ToolsDialog::Preferences
                            | ToolsDialog::Group
                            | ToolsDialog::SessionGroup
                            | ToolsDialog::Quick
                            | ToolsDialog::Logs
                            | ToolsDialog::Agent
                            | ToolsDialog::Scripts
                    ))
                    .then(|| Self::button("tools-close", tr("关闭")).on_click(cx.listener(close))),
                )
        } else if let Some(draft) = &self.connection {
            div()
                .id("connect-container")
                .flex()
                .flex_col()
                .max_h_full()
                .child(self.connection_panel(draft, cx))
        } else {
            dialog
                .relative()
                .bg(crate::themes::rgb(RAISED))
                .child(
                    Self::dialog_close("about-x")
                        .absolute()
                        .top(px(14.))
                        .right(px(14.))
                        .on_click(cx.listener(close)),
                )
                .items_center()
                .w(px(410.))
                .h(px(246.))
                .justify_center()
                .child(icon("Terminal", 40., 0x68ddbd))
                .child(div().text_size(px(26.)).child("ShellXu"))
                .child(tr("SSH 与串口终端工作台"))
                .child("by xuchaoqing")
                .child(
                    div()
                        .text_color(crate::themes::rgb(0x68ddbd))
                        .child(format!("{} {}", tr("版本"), env!("CARGO_PKG_VERSION"))),
                )
        };
        div()
            .absolute()
            .inset_0()
            .flex()
            .items_center()
            .justify_center()
            .py(px(25.))
            .bg(rgba(0x050911b8))
            .occlude()
            .track_focus(&self.overlay_focus)
            .on_key_down(cx.listener(|view, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "escape" {
                    if view.menu.take().is_some() || view.close_choice() || view.cancel_colors(cx) {
                        cx.notify();
                    } else {
                        view.close_overlay(window, cx);
                    }
                    cx.stop_propagation();
                }
            }))
            .children(self.about_open.then(|| {
                div()
                    .id("about-backdrop")
                    .absolute()
                    .inset_0()
                    .on_click(cx.listener(close))
            }))
            .child(content.shadow_xl().occlude())
    }

    fn status_bar(
        &self,
        protocol: &'static str,
        encoding: crate::serial::Encoding,
        cx: &Context<Self>,
    ) -> Div {
        use crate::themes::{color, readable, rgb};
        let base = color(PANEL).to_be_bytes();
        let accent = color(ACCENT).to_be_bytes();
        let mut mix = [0; 4];
        for i in 1..4 {
            mix[i] = ((9 * u16::from(base[i]) + u16::from(accent[i]) + 5) / 10) as u8;
        }
        let bg = u32::from_be_bytes(mix);
        let ink = gpui_kit::rgb(readable(color(ACCENT), bg));
        let chip = || {
            div()
                .flex()
                .items_center()
                .gap(px(3.))
                .flex_none()
                .h(px(26.))
                .max_w(px(320.))
                .px(px(5.))
                .border_1()
                .border_color(rgb(BORDER))
                .rounded(px(5.))
                .bg(gpui_kit::rgb(bg))
        };
        let link = |id, label: String| {
            div()
                .id(id)
                .cursor_pointer()
                .truncate()
                .min_w(px(0.))
                .max_w(px(280.))
                .px(px(5.))
                .py(px(2.))
                .text_color(ink)
                .hover(|s| s.underline())
                .child(label)
        };
        let sep = || div().flex_none().w(px(1.)).h(px(13.)).bg(rgb(BORDER));
        let busy = self
            .sessions
            .iter()
            .any(|s| s.job.is_some() || s.control.lease.is_some());
        let raw = self.status();
        let mut lines = raw.lines().map(str::trim).filter(|s| !s.is_empty()).rev();
        let last = lines.next().unwrap_or_default();
        let status = if last.starts_with("退出码")
            && let Some(reason) = lines.next()
        {
            format!("{last} · {reason}")
        } else {
            last.to_owned()
        };
        div()
            .flex_none()
            .h(px(31.))
            .overflow_hidden()
            .flex()
            .items_center()
            .justify_between()
            .px(px(15.))
            .gap(px(10.))
            .border_t_1()
            .border_color(rgb(BORDER))
            .bg(rgb(HEADER))
            .text_color(rgb(MUTED))
            .text_size(px(12.))
            .line_height(px(16.))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w(px(0.))
                    .items_center()
                    .gap(px(10.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .flex_none()
                            .gap(px(5.))
                            .text_size(px(11.))
                            .child(icon("Terminal", 13., ACCENT))
                            .child(
                                div()
                                    .flex()
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .child("Shell")
                                    .child(div().text_color(rgb(ACCENT)).child("Xu")),
                            ),
                    )
                    .children((busy || !status.is_empty()).then(sep))
                    .child(
                        div()
                            .id("status-tasks")
                            .flex()
                            .flex_1()
                            .min_w(px(0.))
                            .h_full()
                            .items_center()
                            .gap(px(8.))
                            .overflow_x_scroll()
                            .track_scroll(&self.status_scroll)
                            .on_scroll(cx.listener(|v, event: &gpui_kit::ScrollEvent, _, cx| {
                                let dx = match event.delta {
                                    gpui_kit::ScrollDelta::Lines(d) if d.x == 0. => px(d.y * 36.),
                                    gpui_kit::ScrollDelta::Pixels(d) if d.x == px(0.) => d.y,
                                    _ => return,
                                };
                                let scroll = &v.status_scroll;
                                let mut offset = scroll.offset();
                                offset.x = (offset.x + dx).clamp(-scroll.max_offset().x, px(0.));
                                scroll.set_offset(offset);
                                cx.stop_propagation();
                                cx.notify();
                            }))
                            .children((!status.is_empty()).then(|| {
                                div()
                                    .id("status-description")
                                    .when(busy, |s| s.flex_none().max_w(px(250.)))
                                    .min_w(px(0.))
                                    .truncate()
                                    .when(raw.contains(['\r', '\n']), |s| {
                                        s.cursor_pointer()
                                            .text_color(rgb(0xffaa80))
                                            .hover(|s| s.underline())
                                            .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                                let _response = w.prompt(
                                                    gpui_kit::PromptLevel::Warning,
                                                    tr("错误提示"),
                                                    Some(&v.status()),
                                                    &[gpui_kit::PromptButton::ok(tr("关闭"))],
                                                    cx,
                                                );
                                            }))
                                    })
                                    .child(status)
                            }))
                            .children(
                                self.sessions
                                    .iter()
                                    .filter(|s| s.control.lease.is_some())
                                    .map(|s| {
                                        let id = s.id;
                                        chip()
                                            .child(
                                                link(
                                                    ("controlled", id),
                                                    format!("{} · {}", s.name, tr("智能体控制中")),
                                                )
                                                .on_click(cx.listener(
                                                    |v, _: &ClickEvent, w, cx| {
                                                        v.show_tools(ToolsDialog::Agent, w, cx)
                                                    },
                                                )),
                                            )
                                            .child(
                                                div()
                                                    .id(("take-over", id))
                                                    .flex_none()
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .min_w(px(40.))
                                                    .h(px(20.))
                                                    .text_size(px(11.))
                                                    .line_height(px(14.))
                                                    .px(px(6.))
                                                    .cursor_pointer()
                                                    .rounded(px(3.))
                                                    .border_1()
                                                    .border_color(rgb(BORDER))
                                                    .bg(rgb(0x1c2533))
                                                    .text_color(rgb(TEXT))
                                                    .hover(|s| s.bg(rgb(0x424439)))
                                                    .child(tr("接管"))
                                                    .on_click(cx.listener(
                                                        move |v, _: &ClickEvent, _, cx| {
                                                            if let Some(s) = v
                                                                .sessions
                                                                .iter_mut()
                                                                .find(|s| s.id == id)
                                                            {
                                                                s.revoke(cx)
                                                            }
                                                        },
                                                    )),
                                            )
                                    }),
                            )
                            .children(self.sessions.iter().filter_map(|s| {
                                let job = s.job.as_ref()?;
                                let run = job.id.clone();
                                let stop = job.stop.clone();
                                Some(
                                    chip()
                                        .child(
                                            link(("running-job", s.id), {
                                                format!(
                                                    "{} · {} {}",
                                                    s.name,
                                                    job.name,
                                                    tr("运行中")
                                                )
                                            })
                                            .on_click(cx.listener(
                                                move |v, _: &ClickEvent, w, cx| {
                                                    v.show_tools(ToolsDialog::Scripts, w, cx);
                                                    if let Some(d) = &mut v.editor {
                                                        d.select_run(run.clone());
                                                    }
                                                },
                                            )),
                                        )
                                        .child(
                                            div()
                                                .id(("status-stop", s.id))
                                                .flex_none()
                                                .cursor_pointer()
                                                .px(px(5.))
                                                .py(px(3.))
                                                .rounded(px(3.))
                                                .hover(|s| s.bg(rgb(0x424439)))
                                                .child(
                                                    div()
                                                        .size(px(15.))
                                                        .rounded(px(3.))
                                                        .border_1()
                                                        .border_color(rgb(0xf07178))
                                                        .flex()
                                                        .items_center()
                                                        .justify_center()
                                                        .child(icon("X", 12., 0xf07178)),
                                                )
                                                .on_click(move |_, _, _| {
                                                    let _ = stop.try_send(());
                                                }),
                                        ),
                                )
                            })),
                    ),
            )
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(20.))
                    .flex_none()
                    .children(self.config.settings.logging_enabled.then(|| {
                        div()
                            .flex()
                            .gap(px(6.))
                            .items_center()
                            .child(div().size(px(7.)).rounded_full().bg(rgb(0xf07178)))
                            .child(if self.sessions.iter().any(|s| s.logger.is_some()) {
                                tr("正在记录日志")
                            } else {
                                tr("全局日志已启用")
                            })
                    }))
                    .child(if encoding == crate::serial::Encoding::Gb18030 {
                        "GB18030"
                    } else {
                        "UTF-8"
                    })
                    .child(protocol)
                    .child(icon("ShieldCheck", 13., MUTED)),
            )
    }

    fn status(&self) -> String {
        if let Some(error) = &self.operation_error {
            return error.clone();
        }
        if let Some(error) = &self.scan_error {
            return format!("串口枚举失败 · {error}");
        }
        let Some(session) = self
            .sessions
            .iter()
            .find(|session| session.id == self.active)
        else {
            return String::new();
        };
        if let Some((error, _)) = &session.script_failure {
            return error.clone();
        }
        match &session.status {
            Status::Idle | Status::Connected | Status::Connecting | Status::Disconnecting => {
                String::new()
            }
            Status::Failed(_)
                if matches!(
                    session.target,
                    Some(Target::Serial { .. } | Target::Ssh { .. })
                ) =>
            {
                tr("连接失败").into()
            }
            Status::Failed(error) => format!("连接失败 · {error}"),
        }
    }
}

impl Render for Workspace {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.pending_paint = None;
        let mut unread = 0;
        for s in &mut self.sessions {
            if super::session_visible(self.active, self.split.as_ref(), s.id) {
                s.unread = false;
            } else if s.unread {
                unread += 1;
            }
        }
        if unread != self.unread_title {
            self.unread_title = unread;
            let title = if unread == 0 {
                "ShellXu".into()
            } else {
                format!("({unread}) ShellXu")
            };
            window.set_window_title(&title);
        }
        if self.sessions.iter().any(|s| s.job.is_some()) {
            if self.script_clock.is_none() {
                let delay = cx
                    .background_executor()
                    .timer(std::time::Duration::from_secs(1));
                self.script_clock = Some(cx.spawn(async move |view, cx| {
                    delay.await;
                    let _ = view.update(cx, |v, cx| {
                        v.script_clock = None;
                        cx.notify();
                    });
                }));
            }
        } else {
            self.script_clock = None;
        }
        if let Some((start, _)) = self.sidebar_motion {
            if start.elapsed().as_millis() < 220 {
                window.request_animation_frame();
            } else {
                self.sidebar_motion = None;
            }
        }
        let terminal = self
            .sessions
            .iter()
            .find(|session| session.id == self.active)
            .map(|session| session.terminal.clone());
        crate::themes::activate(&self.config.settings);
        let muted = crate::themes::rgb(MUTED).into();
        if gpui_kit::component::Theme::global(cx).muted_foreground != muted {
            gpui_kit::component::Theme::global_mut(cx).muted_foreground = muted;
        }
        let caret = crate::themes::rgb(TEXT).into();
        if gpui_kit::component::Theme::global(cx).caret != caret {
            gpui_kit::component::Theme::global_mut(cx).caret = caret;
        }
        let mut font = gpui_kit::font("Courier New");
        font.fallbacks = Some(gpui_kit::FontFallbacks::from_fonts(vec![
            "Microsoft YaHei UI".into(),
            "Microsoft YaHei".into(),
        ]));
        // Let the menu disappear before sampling the workspace behind the dialog.
        let wait_for_clean_frame = self.modal_visible() && self.menu_was_visible;
        self.menu_was_visible =
            self.app_menu.is_some() || self.quick_menu.is_some() || self.profile_menu.is_some();
        if wait_for_clean_frame {
            window.request_animation_frame();
        }
        let modal = self.modal_visible() && !wait_for_clean_frame;
        if modal && !self.modal_shown {
            self.sidebar_delay = None;
            self.backdrop = crate::backdrop::capture(window);
        } else if !modal && let Some(previous) = self.backdrop.take() {
            let _ = window.drop_image(previous);
        }
        self.modal_shown = modal;
        let active = self.sessions.iter().find(|s| s.id == self.active);
        let (protocol, encoding) = match active.and_then(|s| s.target.as_ref()) {
            Some(Target::Serial { options, .. }) => ("SERIAL", options.encoding),
            Some(Target::Ssh { ssh, .. }) => ("SSH", ssh.encoding),
            Some(Target::Local { .. }) => ("LOCAL", crate::serial::Encoding::Utf8),
            _ => ("WINDOWS", crate::serial::Encoding::Utf8),
        };
        div()
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .bg(crate::themes::rgb(BACKGROUND))
            .text_color(crate::themes::rgb(TEXT))
            .text_size(px(13.))
            .font(font)
            .on_mouse_move(cx.listener(|view, event: &MouseMoveEvent, _, cx| {
                if let Some(s)=&mut view.split && let Some((i,start,ratio))=s.drag {
                    if event.dragging() {
                        let pos=if s.axes[i]{event.position.y}else{event.position.x};
                        s.resize(i,view.pane_area.get(),ratio,f32::from(pos)-start);
                        cx.notify();
                    }else{s.drag=None;}
                }
                if event.dragging() {
                    if view.sidebar_resize.is_some(){view.sidebar_resize=Some((f32::from(event.position.x) as u16).clamp(210,420));cx.notify();}
                    view.move_command_resize(event.position.y.into(), cx);
                } else {
                    view.finish_command_resize(cx);
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|view, e: &MouseUpEvent, _, cx| view.finish_resize(e,false,cx)),
            )
            .on_mouse_up_out(
                MouseButton::Left,
                cx.listener(|view, e: &MouseUpEvent, _, cx| view.finish_resize(e,true,cx)),
            )
            .children(self.menu_visible.then(|| self.menu_bar(window,cx)))
            .child(self.toolbar(window,cx))
            .child(
                div()
                    .flex_1()
                    .min_h(px(0.))
                    .flex()
                    .capture_any_mouse_down(cx.listener(|view, _: &MouseDownEvent, _, cx| {
                        if view.app_menu.take().is_some() | view.tab_edit.take().is_some() {
                            cx.notify();
                        }
                    }))
                    .child(self.sidebar(cx))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .flex()
                            .flex_col()
                            .child(self.tabs(cx)).children(self.connection_error(cx))
                            .children(self.sessions.iter().any(|s|s.id==self.active&&s.paused).then(||div().flex().items_center().gap_2().bg(crate::themes::rgb(RAISED)).child("屏幕显示已暂停；串口仍在接收，文本日志仍会继续写入。").child(Self::button("resume","继续显示").on_click(cx.listener(|v,_:&ClickEvent,_,cx|{if let Some(s)=v.sessions.iter_mut().find(|s|s.id==v.active){Self::resume_display(s,cx);cx.notify();}})))))
                            .child(
                                div()
                                    .flex_1()
                                    .min_h(px(0.))
                                    .relative().child({
                                        let area=self.pane_area.clone();
                                        gpui_kit::canvas(|_,_,_|(),move|bounds,_,_,_|area.set([bounds.size.width.into(),bounds.size.height.into()])).absolute().inset_0()
                                    })
                                    .overflow_hidden().when(terminal.is_some(),|el|el.border(px(2.)).border_b(px(3.)).border_color(crate::themes::rgb(BORDER))).capture_any_mouse_down(cx.listener(|v,_:&MouseDownEvent,_,cx|{v.profile_menu=None;v.terminal_menu=false;v.quick_groups_open=false;cx.notify();}))
                                    .when(self.split.is_none(), |area| {
                                        area
                                        .on_drop(
                                            cx.listener(|view, tab: &TabDrag, window, cx| {
                                                view.dock_tab(tab.id,view.split.map_or(0,|s|s.focus),window,cx);
                                            }),
                                        )
                                    })
                                    .children((terminal.is_none()&&self.split.is_none()).then(|| self.welcome(cx)))
                                    .children(self.split.map(|split| self.split_view(split, cx)))
                                    .children((self.split.is_none()&&self.debug_visible(self.active)).then(||self.debug_panel(self.active,cx))).children(terminal.filter(|_| self.split.is_none()&&!self.debug_visible(self.active))).children((self.split.is_none()&&cx.has_active_drag()).then(Self::dock_preview)),
                            )
                            .children(
                                ( !self.debug_visible(self.active) && self.sessions.iter().any(|session| session.simulated.is_none()))
                                    .then(|| self.command_panel(cx)),
                            ),
                    ),
            )
            .child(self.status_bar(protocol,encoding,cx))
            .children((!self.config.settings.wallpaper_path.is_empty()).then(||gpui_kit::img(std::path::PathBuf::from(&self.config.settings.wallpaper_path)).absolute().inset_0().size_full().opacity(self.config.settings.wallpaper_opacity.min(100) as f32/100.)))
            .children(self.toast_timer.is_some().then(|| {
                div()
                    .absolute()
                    .right(px(20.))
                    .bottom(px(44.))
                    .px_3()
                    .py_2()
                    .rounded(px(5.))
                    .bg(crate::themes::rgb(RAISED))
                    .child(tr(self.toast_message))
            }))
            .children(self.terminal_menu.then(||div().id("terminal-backdrop").absolute().inset_0().occlude().on_click(cx.listener(|v,_:&ClickEvent,_,cx|{v.terminal_menu=false;cx.notify();}))))
            .children(self.terminal_menu.then(||self.terminal_actions(cx))).children(self.quick_menu.is_some().then(||self.quick_popup(cx)))
            .children(self.tab_edit.is_some().then(||div().id("tab-backdrop").absolute().inset_0().occlude().on_click(cx.listener(|v,_:&ClickEvent,w,cx|{v.save_tab_edit(cx);v.activate(v.active,w,cx);}))))
            .children(self.tab_edit.as_ref().map(|t|self.tab_popover(t,cx)))
            .children(self.app_menu.map(|menu| self.dropdown(menu, cx)))
            .children(
                self.backdrop.as_ref().map(|frame| gpui_kit::img(frame.clone()).absolute().inset_0().size_full().object_fit(gpui_kit::ObjectFit::Fill)),
            ).children(modal.then(|| self.overlay(window,cx)),
            )
    }
}

impl Workspace {
    fn file_transfer_dialog(
        &self,
        id: usize,
        name: &str,
        size: u64,
        choice: usize,
        cx: &mut Context<Self>,
    ) -> gpui_kit::Stateful<Div> {
        let color = crate::themes::rgb;
        let bytes = if size < 1024 {
            format!("{size} B")
        } else if size < 1048576 {
            format!("{:.1} KB", size as f64 / 1024.)
        } else {
            format!("{:.1} MB", size as f64 / 1048576.)
        };
        div().id("file-transfer-dialog").w(px(510.)).max_w_full().flex().flex_col().rounded(px(12.)).overflow_hidden().border_1().border_color(color(BORDER)).bg(color(RAISED)).text_color(color(TEXT))
 .child(div().flex().items_center().justify_between().px(px(27.)).py_4().bg(color(PANEL))
 .child(div().flex().flex_col().gap_1().child(div().text_size(px(10.)).text_color(color(MUTED)).child("SERIAL FILE TRANSFER")).child(div().text_size(px(21.)).child(tr("发送文件"))))
 .child(Self::dialog_close("transfer-x").on_click(cx.listener(|v,_:&ClickEvent,w,cx|v.close_overlay(w,cx)))))
 .child(div().flex().flex_col().px(px(27.)).pt(px(8.)).pb(px(25.))
 .child(div().flex().items_center().gap(px(13.)).rounded(px(8.)).border_1().border_color(color(BORDER)).bg(color(HEADER)).p(px(14.)).child(icon("FileUp",22.,ACCENT)).child(div().flex_1().overflow_hidden().flex().flex_col().gap_1().child(div().truncate().child(name.to_string())).child(div().text_size(px(11.)).text_color(color(MUTED)).child(bytes))))
 .child(div().my(px(17.)).text_color(color(MUTED)).text_size(px(11.)).child(tr("请先让设备进入对应协议的接收模式，再开始发送。传输期间将暂停普通终端输入。")))
 .child(div().flex().gap(px(9.)).children([("XMODEM","兼容性好，单文件"),("YMODEM","携带文件名，1024 字节数据块"),("ZMODEM","流式传输，需设备支持")].into_iter().enumerate().map(|(i,(label,hint))|{
 let selected=choice==i;
 div().id(("protocol",i)).cursor_pointer().w(px(145.)).flex_shrink_0().flex().flex_col().p(px(13.)).gap(px(7.)).rounded(px(7.)).border_1().border_color(color(if selected{ACCENT}else{BORDER})).bg(color(if selected{PANEL}else{HEADER})).hover(|s|s.border_color(color(ACCENT)))
 .child(div().flex().items_center().justify_between().child(label).children(selected.then(||icon("Check",15.,ACCENT))))
 .child(div().text_size(px(11.)).text_color(color(MUTED)).child(tr(hint)))
 .on_click(cx.listener(move|v,_:&ClickEvent,_,cx|{if let Some(f)=&mut v.file_dialog{f.3=i;cx.notify();}}))
 }))))
 .child(div().flex().justify_end().items_center().gap_2().px(px(27.)).py_4().bg(color(PANEL)).border_t_1().border_color(color(BORDER))
 .child(Self::button("transfer-dismiss",tr("取消")).py_2().on_click(cx.listener(|v,_:&ClickEvent,w,cx|v.close_overlay(w,cx))))
 .child(Self::button("transfer-start",tr("开始发送")).py_2().bg(color(ACCENT)).text_color(color(HEADER)).on_click(cx.listener(move|v,_:&ClickEvent,w,cx|{
 if let Some(s)=v.sessions.iter().find(|s|s.id==id){s.terminal.update(cx,|t,cx|t.upload_file(choice==1,choice==2,cx));}
 v.close_overlay(w,cx);
 }))))
    }
}
