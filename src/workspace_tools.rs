#[path = "workspace_history.rs"]
mod history;
use super::chrome::TabDrag;
use super::{QuickDraft, Split, Status, ToolsDialog, Workspace, data_directory};
use crate::icons::icon;
use crate::{
    config::{Language, QuickCommand, Settings, command_rows},
    locale::tr,
    log,
};
use gpui_kit::StyledImage;
use gpui_kit::component::Sizable;
use gpui_kit::component::input::{Input, InputState, Textarea, TextareaState};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState, SliderValue};
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::{
    AppContext, AsyncApp, ClickEvent, Context, Div, Entity, EntityInputHandler, Focusable,
    InteractiveElement, Keystroke, MouseButton, MouseDownEvent, ParentElement, PathPromptOptions,
    StatefulInteractiveElement, Styled, WeakEntity, Window, div, px,
};
pub(super) use history::History;
use std::{collections::VecDeque, time::Duration};

fn quick_input(text: &str, enter: bool) -> String {
    let mut command = text.replace("\r\n", "\n").replace(['\r', '\n'], "\r");
    if enter && !command.ends_with('\r') {
        command.push('\r');
    }
    command
}
#[test]
fn shortcut_input_preserves_partial_commands_and_explicit_newlines() {
    assert_eq!(quick_input("echo 中文", false), "echo 中文");
    assert_eq!(quick_input("one\r\ntwo\nthree", true), "one\rtwo\rthree\r");
    assert_eq!(quick_input("one\r\n", true), "one\r");
    assert_eq!(quick_input("one\ntwo", false), "one\rtwo");
}
#[derive(Clone)]
struct QuickDrag {
    id: String,
    label: String,
}
impl gpui_kit::Render for QuickDrag {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl gpui_kit::IntoElement {
        div()
            .px_2()
            .py_1()
            .bg(crate::themes::rgb(0x34352d))
            .child(self.label.clone())
    }
}
struct ColorFields {
    inputs: [Entity<InputState>; 2],
}
impl ColorFields {
    fn value(&self, index: usize, cx: &Context<Workspace>) -> Option<u32> {
        let text = self.inputs[index].read(cx).value();
        if index == 0 {
            crate::themes::parse(text.as_ref())
        } else {
            crate::themes::parse_rgb(text.as_ref())
        }
    }
    fn valid(&self, cx: &Context<Workspace>) -> bool {
        self.value(0, cx)
            .is_some_and(|v| self.value(1, cx) == Some(v))
    }
}
pub(super) struct PreferencesDraft {
    fields: std::collections::HashMap<String, ColorFields>,
    patterns: Vec<Entity<InputState>>,
    opacity: Entity<SliderState>,
    expanded: [bool; 3],
    open: Option<&'static str>,
    custom_name: Entity<InputState>,
    base_theme: Option<String>,
    rename: Option<Entity<InputState>>,
    confirm_theme: Option<String>,
    color_backup: Option<Settings>,
    expanded_colors: [bool; 3],
    settings: Settings,
    font: Entity<InputState>,
    size: Entity<InputState>,
    lines: Entity<InputState>,
}

#[derive(Default)]
pub(super) struct CommandHistory {
    entries: VecDeque<String>,
    index: Option<usize>,
    draft: String,
}

fn matches_for_command<'a>(draft: &str, entries: impl Iterator<Item = &'a String>) -> Vec<String> {
    let prefix = draft.trim_start().to_lowercase();
    let mut values = Vec::new();
    for item in entries {
        if item != draft && item.to_lowercase().starts_with(&prefix) && !values.contains(item) {
            values.push(item.clone());
            if values.len() == 12 {
                break;
            }
        }
    }
    values
}
#[test]
fn completion_prefers_recent_unique_commands() {
    let items = ["GET", "get_status", "GET", "unrelated", "get"].map(String::from);
    assert_eq!(
        matches_for_command("get", items.iter()),
        ["GET", "get_status"]
    );
    let items = (0..30).map(|i| format!("命令{i}")).collect::<Vec<_>>();
    assert_eq!(matches_for_command("  命令", items.iter()).len(), 12);
}
impl CommandHistory {
    fn remember(&mut self, command: &str) {
        self.index = None;
        self.draft.clear();
        if command.trim().is_empty() || self.entries.back().is_some_and(|last| last == command) {
            return;
        }
        if self.entries.len() >= 200 {
            self.entries.pop_front();
        }
        self.entries.push_back(command.into());
    }

    fn step(&mut self, previous: bool, draft: &str) -> Option<String> {
        match (previous, self.index) {
            (true, None) if !self.entries.is_empty() => {
                self.draft = draft.into();
                self.index = Some(self.entries.len() - 1);
            }
            (true, Some(index)) => self.index = Some(index.saturating_sub(1)),
            (false, Some(index)) if index + 1 < self.entries.len() => self.index = Some(index + 1),
            (false, Some(_)) => {
                self.index = None;
                return Some(std::mem::take(&mut self.draft));
            }
            _ => return None,
        }
        self.index.map(|index| self.entries[index].clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_history_keeps_unique_consecutive_entries_and_restores_the_draft() {
        let mut history = CommandHistory::default();
        for number in 0..201 {
            history.remember(&format!("command_{number}_with_a_long_name"));
        }
        history.remember("command_200_with_a_long_name");
        assert_eq!(history.entries.len(), 200);
        assert_eq!(
            history.step(true, "保留的草稿").as_deref(),
            Some("command_200_with_a_long_name")
        );
        assert_eq!(
            history.step(true, "").as_deref(),
            Some("command_199_with_a_long_name")
        );
        assert_eq!(
            history.step(false, "").as_deref(),
            Some("command_200_with_a_long_name")
        );
        assert_eq!(history.step(false, "").as_deref(), Some("保留的草稿"));
        assert!(
            CommandHistory::default()
                .step(true, "other session")
                .is_none()
        );
    }
}

impl Workspace {
    pub(super) fn move_tab(&mut self, from_id: usize, to_id: usize, cx: &mut Context<Self>) {
        let after = self.tab_insertion.take() == Some((to_id, true));
        let from = self
            .sessions
            .iter()
            .position(|session| session.id == from_id);
        let to = self.sessions.iter().position(|session| session.id == to_id);
        if let (Some(from), Some(to)) = (from, to)
            && from != to
        {
            let tab = self.sessions.remove(from);
            self.sessions
                .insert(to - usize::from(from < to) + usize::from(after), tab);
        }
        cx.notify();
    }

    pub(super) fn dock_tab(
        &mut self,
        id: usize,
        slot: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.tab_insertion = None;
        let order: Vec<_> = self.sessions.iter().map(|s| s.id).collect();
        let current = self.split.unwrap_or_else(|| Split::new(self.active));
        let Some(next) = current.dock(id, slot, &order) else {
            self.operation_error = Some(
                tr(if order.len() < 2 {
                    "至少打开两个标签才能分屏"
                } else {
                    "当前无法在此处分屏，最多支持 4 个窗格"
                })
                .into(),
            );
            cx.notify();
            return;
        };
        let [width, height] = next.extents(self.pane_area.get(), next.count - 1)[next.focus];
        if width.round() < 320. || height.round() < 200. {
            self.operation_error =
                Some(tr("当前空间不足以分屏；每个窗格至少需要 320 × 200px").into());
            cx.notify();
            return;
        }
        self.split = (next.count > 1).then_some(next);
        self.activate(id, window, cx);
        self.save_layout(cx);
    }

    pub(super) fn change_settings(
        &mut self,
        cx: &mut Context<Self>,
        edit: impl FnOnce(&mut Settings),
    ) {
        let mut next = self.config.clone();
        edit(&mut next.settings);
        self.update_config(next, cx);
    }

    pub(super) fn transfer_config(&mut self, import: bool, cx: &mut Context<Self>) {
        let directory = data_directory();
        if import {
            let picker = cx.prompt_for_paths(PathPromptOptions {
                files: true,
                directories: false,
                multiple: false,
                prompt: Some(tr("导入配置").into()),
            });
            cx.spawn(async move |weak: WeakEntity<Self>, cx: &mut AsyncApp| {
                if let Ok(Ok(Some(paths))) = picker.await
                    && let Some(path) = paths.first()
                {
                    let _ = weak.update(cx, |view, cx| match super::Config::portable(path) {
                        Ok(imported) => {
                            view.import_pending = Some(imported);
                            cx.notify();
                        }
                        Err(error) => {
                            view.operation_error = Some(error.to_string());
                            cx.notify();
                        }
                    });
                }
            })
            .detach();
        } else {
            let initial = if directory.is_dir() {
                directory
            } else {
                log::downloads()
            };
            let picker = cx.prompt_for_new_path(&initial, Some("shellxu-config.json"));
            let snapshot = self.config.clone();
            cx.spawn(async move |weak: WeakEntity<Self>, cx: &mut AsyncApp| {
                if let Ok(Ok(Some(path))) = picker.await {
                    let result = snapshot.export(&path);
                    let _ = weak.update(cx, |view, cx| {
                        match result {
                            Ok(()) => view.show_config_toast(false, cx),
                            Err(error) => view.operation_error = Some(error.to_string()),
                        }
                        cx.notify();
                    });
                }
            })
            .detach();
        }
    }

    pub(super) fn show_config_toast(&mut self, imported: bool, cx: &mut Context<Self>) {
        self.operation_error = None;
        self.show_toast(
            if imported {
                "配置已导入；密码和私钥口令需重新输入"
            } else {
                "配置已导出"
            },
            1,
            cx,
        );
    }
    pub(super) fn show_toast(
        &mut self,
        message: &'static str,
        seconds: u64,
        cx: &mut Context<Self>,
    ) {
        self.toast_message = message;
        cx.notify();
        let delay = cx.background_executor().timer(Duration::from_secs(seconds));
        self.toast_timer = Some(cx.spawn(async move |view, cx| {
            delay.await;
            let _ = view.update(cx, |view, cx| {
                view.toast_timer = None;
                cx.notify();
            });
        }));
    }

    fn focus_blank(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(old) = self.sessions.iter_mut().find(|s| s.id == self.active) {
            old.draft = self.command_input.read(cx).value().to_string();
        }
        self.command_input
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.active = 0;
        window.focus(&self.overlay_focus, cx);
    }
    pub(super) fn set_split(
        &mut self,
        vertical: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut s = self.split.unwrap_or_else(|| Split::new(self.active));
        let axis = vertical as usize;
        let extent = s.extents(self.pane_area.get(), s.count - 1)[s.focus][axis];
        let min = [320, 200][axis];
        s.picker = None;
        if s.count == 4 {
            self.operation_error = Some(tr("最多支持 4 个分屏窗格").into())
        } else if extent < (min * 2) as f32 {
            self.operation_error = Some(
                tr("当前空间不足以分屏；每个窗格至少需要 {0}px").replace("{0}", &min.to_string()),
            )
        } else if s.insert(vertical, 0) {
            self.split = Some(s);
            self.operation_error = None;
            self.focus_blank(window, cx);
            self.save_layout(cx);
        }
        cx.notify();
    }
    pub(super) fn split_view(&self, split: Split, cx: &mut Context<Self>) -> Div {
        let pane = |slot: usize| {
            let id = split.ids[slot];
            let terminal = self
                .sessions
                .iter()
                .find(|session| session.id == id)
                .map(|session| session.terminal.clone());
            div()
                .flex_1()
                .min_h(px(0.))
                .min_w(px(0.))
                .overflow_hidden()
                .border_1()
                .border_color(crate::themes::rgb(if split.focus == slot {
                    0x90b853
                } else {
                    0x55564b
                }))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |view, _: &MouseDownEvent, window, cx| {
                        if id == 0 {
                            if let Some(s) = &mut view.split {
                                s.focus = slot;
                            }
                            view.focus_blank(window, cx);
                            cx.notify();
                        } else {
                            view.activate(id, window, cx)
                        }
                    }),
                )
                .drag_over::<TabDrag>(|style, _, _, _| {
                    style.border_color(crate::themes::rgb(0x90b853))
                })
                .on_drop(cx.listener(move |view, tab: &TabDrag, window, cx| {
                    view.dock_tab(tab.id, slot, window, cx);
                }))
                .children((id == 0).then(|| {
                    div()
                        .size_full()
                        .flex()
                        .flex_col()
                        .items_center()
                        .justify_center()
                        .gap_3()
                        .px(px(18.))
                        .bg(crate::themes::rgb(0x121821))
                        .child(icon("Terminal", 28., 0x5cd6b8))
                        .child(
                            div()
                                .text_size(px(14.))
                                .font_weight(gpui_kit::FontWeight::BOLD)
                                .text_color(crate::themes::rgb(0xdbe6f8))
                                .child(tr("选择要显示的会话")),
                        )
                        .child(
                            div()
                                .id(("pick-session", slot))
                                .w_full()
                                .max_w(px(280.))
                                .h(px(36.))
                                .px(px(10.))
                                .flex()
                                .items_center()
                                .justify_between()
                                .border_1()
                                .border_color(crate::themes::rgb(0x55564b))
                                .rounded(px(6.))
                                .bg(crate::themes::rgb(0x1f201b))
                                .cursor_pointer()
                                .child(
                                    div()
                                        .min_w(px(0.))
                                        .truncate()
                                        .child(tr("选择已打开的会话…")),
                                )
                                .child(Self::select_arrow())
                                .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                    if let Some(s) = &mut v.split {
                                        s.picker = if s.picker == Some(slot) {
                                            None
                                        } else {
                                            Some(slot)
                                        }
                                    }
                                    cx.notify()
                                })),
                        )
                        .children((split.picker == Some(slot)).then(|| {
                            div()
                                .id(("pane-list", slot))
                                .max_h(px(130.))
                                .overflow_y_scroll()
                                .children(
                                    self.sessions
                                        .iter()
                                        .filter(|s| !split.ids[..split.count].contains(&s.id))
                                        .map(|session| {
                                            let sid = session.id;
                                            div()
                                                .id(("pane-target", sid))
                                                .w(px(278.))
                                                .p_1()
                                                .cursor_pointer()
                                                .hover(|el| el.bg(crate::themes::rgb(0x39404b)))
                                                .child(session.name.clone())
                                                .on_click(cx.listener(
                                                    move |v, _: &ClickEvent, w, cx| {
                                                        if let Some(s) = &mut v.split {
                                                            s.picker = None;
                                                            s.focus = slot;
                                                        }
                                                        v.activate(sid, w, cx)
                                                    },
                                                ))
                                        }),
                                )
                        }))
                        .child(
                            div()
                                .id(("pane-connect", slot))
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .text_color(crate::themes::rgb(0x68ddbd))
                                .child(icon("Plus", 15., 0x68ddbd))
                                .cursor_pointer()
                                .child(tr("新建连接"))
                                .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                    v.show_new_connection(w, cx)
                                })),
                        )
                }))
                .children(self.debug_visible(id).then(|| self.debug_panel(id, cx)))
                .children(terminal.filter(|_| !self.debug_visible(id)))
                .children(cx.has_active_drag().then(Self::dock_preview))
                .relative()
                .child(
                    div()
                        .absolute()
                        .top(px(5.))
                        .right(px(if id == 0 { 6. } else { 17. }))
                        .id(("pane-close", slot))
                        .size(px(24.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(5.))
                        .border_1()
                        .border_color(gpui_kit::rgb(0x39485d))
                        .cursor_pointer()
                        .bg(gpui_kit::rgba(0x111822d9))
                        .hover(|s| s.bg(gpui_kit::rgb(0xa94450)))
                        .child(icon("X", 15., 0xaab8c9))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                            let Some(mut s) = v.split else { return };
                            s.remove(slot);
                            s.focus = 0;
                            let target = s.ids[s.focus];
                            v.split = (s.count > 1).then_some(s);
                            if target != 0 {
                                v.activate(target, w, cx)
                            } else if s.count == 1 && !v.sessions.is_empty() {
                                v.activate(v.sessions[0].id, w, cx)
                            } else {
                                v.focus_blank(w, cx)
                            }
                            v.save_layout(cx);
                            cx.notify();
                        })),
                )
        };
        let pair = |a: Div, b: Div, axis: bool, i: usize| {
            let mut row = div().flex().flex_1().min_w(px(0.)).min_h(px(0.));
            let mut bar = div()
                .flex_shrink_0()
                .bg(gpui_kit::rgb(0x293448))
                .hover(|s| s.bg(gpui_kit::rgb(0x5fc5aa)));
            let fraction = gpui_kit::relative(split.ratios[i]);
            let a = if axis {
                row = row.flex_col();
                bar = bar.h(px(6.)).cursor_row_resize();
                a.flex_none().h(fraction)
            } else {
                bar = bar.w(px(6.)).cursor_col_resize();
                a.flex_none().w(fraction)
            };
            row.child(a)
                .child(bar.on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |v, e: &MouseDownEvent, _, cx| {
                        if let Some(s) = &mut v.split {
                            if e.click_count == 2 {
                                s.ratios[i] = 0.5;
                                v.save_layout(cx);
                            } else {
                                s.drag = Some((
                                    i,
                                    if axis {
                                        e.position.y.into()
                                    } else {
                                        e.position.x.into()
                                    },
                                    s.ratios[i],
                                ));
                            }
                            cx.notify();
                        }
                    }),
                ))
                .child(b)
        };
        let mut panes: Vec<Option<Div>> = (0..split.count).map(|i| Some(pane(i))).collect();
        for i in (0..split.count - 1).rev() {
            let j = split.parents[i];
            let left = panes[j].take().unwrap();
            let right = panes[i + 1].take().unwrap();
            panes[j] = Some(pair(left, right, split.axes[i], i));
        }
        panes[0].take().unwrap().size_full()
    }

    fn send_active(&mut self, text: &str, enter: bool, cx: &mut Context<Self>) -> bool {
        let Some(session) = self
            .sessions
            .iter_mut()
            .find(|session| session.id == self.active && session.status == Status::Connected)
        else {
            self.operation_error = Some(tr("请先连接会话").into());
            cx.notify();
            return false;
        };
        if text.is_empty() && !enter {
            return false;
        }
        let command = quick_input(text, enter);
        let sent = session
            .terminal
            .update(cx, |terminal, tcx| terminal.send(command.into_bytes(), tcx));
        if sent && session.paused {
            Self::resume_display(session, cx);
            cx.notify();
        }
        if sent
            && enter
            && !matches!(&session.target,Some(crate::pty::Target::Local{local,..}) if !local.history_enabled)
        {
            session.command_history.remember(text);
        }
        sent
    }

    pub(super) fn send_command_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.command_input.read(cx).value();
        if self.send_active(text.as_ref(), true, cx) {
            self.command_input
                .update(cx, |input, cx| input.set_value("", window, cx));
        }
    }

    pub(super) fn recall_command(
        &mut self,
        key: &Keystroke,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let previous = match key.key.as_str() {
            "up" => true,
            "down" | "tab" => false,
            _ => return,
        };
        let input = self.command_input.read(cx);
        if key.modifiers.control
            || key.modifiers.alt
            || key.modifiers.shift
            || key.modifiers.platform
            || !input.focus_handle(cx).is_focused(window)
        {
            return;
        }
        let draft = input.value();
        if self
            .command_input
            .update(cx, |input, cx| input.marked_text_range(window, cx))
            .is_some()
        {
            return;
        }
        let Some(session) = self
            .sessions
            .iter_mut()
            .find(|session| session.id == self.active)
        else {
            return;
        };
        if key.key == "tab" || self.completion.is_some() {
            cx.stop_propagation();
            window.prevent_default();
            if let Some((items, i)) = &mut self.completion {
                *i = (*i + if previous { items.len() - 1 } else { 1 }) % items.len();
            } else {
                let items = matches_for_command(
                    &draft,
                    session.command_history.entries.iter().rev().chain(
                        self.config
                            .settings
                            .quick_commands
                            .iter()
                            .filter(|q| !q.script)
                            .map(|q| &q.command),
                    ),
                );
                if items.is_empty() {
                    return;
                }
                self.completion = Some((items, 0));
            }
            let (items, i) = self.completion.as_ref().unwrap();
            let command = items[*i].clone();
            self.command_input
                .update(cx, |input, cx| input.set_value(command, window, cx));
            cx.notify();
            return;
        }
        if let Some(command) = session.command_history.step(previous, &draft) {
            cx.stop_propagation();
            window.prevent_default();
            self.command_input
                .update(cx, |input, cx| input.set_value(command, window, cx));
        }
    }

    pub(super) fn set_command_rows(&self, height: u16, cx: &mut Context<Self>) {
        self.command_input
            .update(cx, |input, cx| input.set_rows(command_rows(height), cx));
    }

    pub(super) fn move_command_resize(&mut self, y: f32, cx: &mut Context<Self>) {
        let Some((origin, initial, current)) = self.command_resize else {
            return;
        };
        let height = (f32::from(initial) + origin - y).round().clamp(36., 480.) as u16;
        if height != current {
            self.command_resize = Some((origin, initial, height));
            if command_rows(height) != command_rows(current) {
                self.set_command_rows(height, cx);
            }
            cx.notify();
        }
    }

    pub(super) fn finish_command_resize(&mut self, cx: &mut Context<Self>) {
        if let Some((_, initial, height)) = self.command_resize.take() {
            if initial != height {
                self.change_settings(cx, |settings| settings.command_window_height = height);
            }
            self.set_command_rows(self.config.settings.command_window_height, cx);
            cx.notify();
        }
    }

    pub(super) fn show_tools(
        &mut self,
        dialog: ToolsDialog,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.app_menu = None;
        self.connection = None;
        self.about_open = false;
        self.tools_dialog = Some(dialog);
        if dialog == ToolsDialog::Scripts {
            self.open_editor(window, cx);
        }
        self.log_draft = (dialog == ToolsDialog::Logs).then(|| self.config.settings.clone());
        self.completion = None;
        self.operation_error = None;
        if dialog == ToolsDialog::History {
            self.open_history(window, cx);
        }
        if dialog == ToolsDialog::Preferences {
            let settings = self.config.settings.clone();
            let opacity = cx.new(|_| {
                SliderState::new()
                    .min(0.)
                    .max(100.)
                    .step(1.)
                    .default_value(settings.wallpaper_opacity.min(100) as f32)
            });
            cx.subscribe(&opacity, |_, _, _: &SliderEvent, cx| cx.notify())
                .detach();
            let size = cx.new(|cx| {
                InputState::new(window, cx).default_value(settings.font_size.to_string())
            });
            cx.subscribe(
                &size,
                |_, _, _: &gpui_kit::component::input::InputEvent, cx| cx.notify(),
            )
            .detach();
            self.preferences = Some(PreferencesDraft {
                patterns: settings
                    .keyword_rules
                    .iter()
                    .map(|r| {
                        cx.new(|cx| InputState::new(window, cx).default_value(r.pattern.clone()))
                    })
                    .collect(),
                opacity,
                expanded: [false; 3],
                open: None,
                confirm_theme: None,
                color_backup: None,
                fields: Default::default(),
                expanded_colors: [false; 3],
                custom_name: cx.new(|cx| InputState::new(window, cx).placeholder(tr("新主题名称"))),
                base_theme: None,
                rename: None,
                font: cx.new(|cx| {
                    InputState::new(window, cx).default_value(settings.font_family.clone())
                }),
                size,
                lines: cx.new(|cx| {
                    InputState::new(window, cx).default_value(settings.scrollback_lines.to_string())
                }),
                settings,
            });
        }
        if matches!(
            dialog,
            ToolsDialog::Quick | ToolsDialog::Group | ToolsDialog::SessionGroup
        ) {
            self.quick_draft = Some(QuickDraft {
                script: false,
                script_path: Default::default(),
                options: None,
                id: None,
                name: cx.new(|cx| {
                    InputState::new(window, cx).placeholder(tr(if dialog == ToolsDialog::Quick {
                        "例如：查看进程"
                    } else {
                        "例如：设备调试"
                    }))
                }),
                group: cx
                    .new(|cx| InputState::new(window, cx).default_value(self.quick_group.clone())),
                command: cx.new(|cx| {
                    TextareaState::new(window, cx)
                        .rows(4)
                        .placeholder(tr("例如：ps aux | head"))
                }),
                enter: true,
            });
        }
        if let Some(d) = &self.quick_draft
            && matches!(
                dialog,
                ToolsDialog::Quick | ToolsDialog::Group | ToolsDialog::SessionGroup
            )
        {
            window.focus(&d.name.read(cx).focus_handle(cx), cx)
        } else {
            window.focus(&self.overlay_focus, cx)
        }
        cx.notify();
    }

    pub(super) fn save_preferences(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = &self.preferences else {
            return;
        };
        let mut settings = draft.settings.clone();
        let size = draft
            .size
            .read(cx)
            .value()
            .parse::<u16>()
            .ok()
            .filter(|size| (10..=32).contains(size));
        let lines = draft
            .lines
            .read(cx)
            .value()
            .parse::<usize>()
            .ok()
            .filter(|lines| *lines <= 100000);
        let font = draft.font.read(cx).value().trim().to_owned();
        let (Some(size), Some(lines)) = (size, lines) else {
            self.operation_error = Some(tr("字号范围 10–32，缓冲行数范围 0–100000").into());
            cx.notify();
            return;
        };
        if font.is_empty() || font.len() > 120 {
            return;
        }
        if let SliderValue::Single(value) = draft.opacity.read(cx).value() {
            settings.wallpaper_opacity = value.round() as u8;
        }
        for (rule, input) in settings.keyword_rules.iter_mut().zip(&draft.patterns) {
            rule.pattern = input.read(cx).value().to_string();
            if rule.pattern.is_empty()
                || rule.pattern.chars().count() > 200
                || rule.compile().is_err()
            {
                self.operation_error = Some("请检查关键词和正则表达式".into());
                cx.notify();
                return;
            }
        }
        settings.font_family = font;
        settings.font_size = size;
        settings.scrollback_lines = lines;
        let mut next = self.config.clone();
        next.settings = settings;
        if self.update_config(next, cx) {
            self.close_overlay(window, cx);
        }
    }

    fn save_quick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = &self.quick_draft else {
            return;
        };
        let name = draft.name.read(cx).value().trim().to_owned();
        let group = draft.group.read(cx).value().trim().to_owned();
        let command = if draft.script {
            if !draft.script_path.is_absolute() {
                self.operation_error = Some(tr("请编辑快捷按钮并重新选择脚本").into());
                cx.notify();
                return;
            }
            if let Err(e) = super::scripts::source(&draft.script_path) {
                self.operation_error = Some(e);
                cx.notify();
                return;
            }
            draft.script_path.display().to_string()
        } else {
            draft.command.read(cx).value().to_string()
        };
        if name.is_empty()
            || name.chars().count() > 40
            || group.chars().count() > 40
            || command.is_empty()
            || command.chars().count() > 4096
            || (draft.id.is_none() && self.config.settings.quick_commands.len() >= 30)
        {
            self.operation_error = Some(tr("请检查快捷命令的名称和内容").into());
            cx.notify();
            return;
        }
        let mut next = self.config.clone();
        let command = QuickCommand {
            script: draft.script,
            id: draft
                .id
                .clone()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            name,
            command,
            send_enter: draft.enter,
            group: if group.is_empty() {
                "default".into()
            } else {
                group
            },
        };
        let selected = command.group.clone();
        if !next.settings.groups().contains(&selected)
            && let Err(e) = next.settings.add_group(&selected)
        {
            self.operation_error = Some(tr(e).into());
            cx.notify();
            return;
        }
        if let Some(current) = next
            .settings
            .quick_commands
            .iter_mut()
            .find(|current| current.id == command.id)
        {
            *current = command;
        } else {
            next.settings.quick_commands.push(command);
        }
        if self.update_config(next, cx) {
            self.quick_group = selected;
            self.quick_scroll.set_offset(Default::default());
            self.close_overlay(window, cx);
        }
    }

    fn edit_quick(&mut self, quick: QuickCommand, window: &mut Window, cx: &mut Context<Self>) {
        self.quick_draft = Some(QuickDraft {
            script: quick.script,
            options: None,
            script_path: if quick.script {
                self.config
                    .settings
                    .resolve_script(&quick.command)
                    .unwrap_or_else(|| quick.command.clone().into())
            } else {
                Default::default()
            },
            id: Some(quick.id),
            name: cx.new(|cx| InputState::new(window, cx).default_value(quick.name)),
            group: cx.new(|cx| InputState::new(window, cx).default_value(quick.group)),
            command: cx.new(|cx| {
                TextareaState::new(window, cx)
                    .rows(4)
                    .default_value(if quick.script {
                        String::new()
                    } else {
                        quick.command
                    })
            }),
            enter: quick.send_enter,
        });
        self.tools_dialog = Some(ToolsDialog::Quick);
        window.focus(&self.overlay_focus, cx);
        cx.notify();
    }

    pub(super) fn choose_connection_path(
        &mut self,
        folder: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(draft) = self.connection.as_ref() else {
            return;
        };
        let input = if folder {
            draft.cwd.downgrade()
        } else {
            draft.key.downgrade()
        };
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: !folder,
            directories: folder,
            multiple: false,
            prompt: Some(
                tr(if folder {
                    "选择目录"
                } else {
                    "选择私钥文件"
                })
                .into(),
            ),
        });
        cx.spawn_in(window, async move |_, cx| {
            if let Ok(Ok(Some(paths))) = picker.await
                && let Some(path) = paths.first()
            {
                let _ = cx.update(|window, cx| {
                    input.update(cx, |input, cx| {
                        input.set_value(path.to_string_lossy().into_owned(), window, cx)
                    })
                });
            }
        })
        .detach();
    }

    fn show_quick_menu(
        &mut self,
        id: Option<String>,
        e: &MouseDownEvent,
        w: &Window,
        cx: &mut Context<Self>,
    ) {
        let x: f32 = e.position.x.into();
        let y: f32 = e.position.y.into();
        let width: f32 = w.viewport_size().width.into();
        self.quick_groups_open = false;
        self.completion = None;
        self.quick_menu = Some((x.min(width - 200.).max(0.), (y - 188.).max(0.), id));
        cx.notify()
    }
    pub(super) fn quick_popup(&self, cx: &mut Context<Self>) -> Div {
        let (x, y, id) = self.quick_menu.clone().unwrap();
        div()
            .absolute()
            .inset_0()
            .occlude()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|v, _: &MouseDownEvent, _, cx| {
                    v.quick_menu = None;
                    cx.notify()
                }),
            )
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|v, _: &MouseDownEvent, _, cx| {
                    v.quick_menu = None;
                    cx.notify()
                }),
            )
            .child(
                div()
                    .absolute()
                    .left(px(x))
                    .top(px(y))
                    .w(px(150.))
                    .shadow_xl()
                    .p_1()
                    .rounded_sm()
                    .bg(crate::themes::rgb(0x34352d))
                    .border_1()
                    .border_color(crate::themes::rgb(0x55564b))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .children(
                        [
                            "新建快捷按钮",
                            "编辑快捷按钮",
                            "删除快捷按钮",
                            "新建分组",
                            "删除当前组",
                        ]
                        .into_iter()
                        .enumerate()
                        .map(|(i, label)| {
                            let disabled = match i {
                                0 => self.config.settings.quick_commands.len() >= 30,
                                1 | 2 => id.is_none(),
                                3 => self.config.settings.groups().len() >= 20,
                                4 => self.quick_group == "default",
                                _ => false,
                            };
                            let id = id.clone();
                            div()
                                .id(("quick-action", i))
                                .mt(px(if i == 3 { 7. } else { 0. }))
                                .h(px(34.))
                                .flex()
                                .items_center()
                                .gap_2()
                                .px_2()
                                .opacity(if disabled { 0.45 } else { 1. })
                                .cursor_pointer()
                                .hover(|el| el.bg(crate::themes::rgb(0x55564b)))
                                .child(icon(
                                    ["Plus", "Pencil", "Trash2", "Plus", "Trash2"][i],
                                    14.,
                                    if i == 2 || i == 4 { 0xf07178 } else { 0xc7c9bb },
                                ))
                                .child(tr(label))
                                .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                    if disabled {
                                        return;
                                    }
                                    v.quick_menu = None;
                                    match i {
                                        0 => v.show_tools(ToolsDialog::Quick, w, cx),
                                        1 => {
                                            if let Some(q) = v
                                                .config
                                                .settings
                                                .quick_commands
                                                .iter()
                                                .find(|q| Some(&q.id) == id.as_ref())
                                                .cloned()
                                            {
                                                v.edit_quick(q, w, cx)
                                            }
                                        }
                                        2 => {
                                            v.change_settings(cx, |s| {
                                                s.quick_commands
                                                    .retain(|q| Some(&q.id) != id.as_ref())
                                            });
                                        }
                                        3 => v.show_tools(ToolsDialog::Group, w, cx),
                                        _ => {
                                            let mut next = v.config.clone();
                                            next.settings.delete_group(&v.quick_group);
                                            if v.update_config(next, cx) {
                                                v.quick_group = "default".into();
                                            }
                                        }
                                    }
                                    cx.notify();
                                }))
                        }),
                    ),
            )
    }
    fn run_quick(&mut self, quick: &QuickCommand, w: &mut Window, cx: &mut Context<Self>) {
        let id = self.active;
        let Some(session) = self
            .sessions
            .iter()
            .find(|s| s.id == id && s.status == Status::Connected)
        else {
            self.show_toast("请先连接会话", 3, cx);
            return;
        };
        if !quick.script {
            if self.send_active(&quick.command, quick.send_enter, cx) {
                if let Some(session) = self.sessions.iter().find(|s| s.id == id) {
                    let focus = session.terminal.read(cx).focus_handle();
                    w.focus(&focus, cx);
                }
            }
            return;
        }
        if let Some(job) = &session.job {
            let run = job.id.clone();
            self.show_tools(ToolsDialog::Scripts, w, cx);
            if let Some(d) = &mut self.editor {
                d.target = id;
                d.select_run(run);
            }
            return;
        }
        if let Some(path) = self
            .config
            .settings
            .resolve_script(&quick.command)
            .filter(|p| p.is_file())
        {
            self.run_file(id, path, cx)
        } else {
            self.edit_quick(quick.clone(), w, cx);
            cx.notify();
        }
    }
    fn quick_strip(&self, cx: &mut Context<Self>) -> impl gpui_kit::IntoElement + use<> {
        let settings = &self.config.settings;
        div()
            .id("quick-strip")
            .flex_1()
            .min_w(px(0.))
            .flex()
            .items_center()
            .h_full()
            .gap(px(5.))
            .overflow_x_scroll()
            .track_scroll(&self.quick_scroll)
            .on_scroll(cx.listener(|v, event: &gpui_kit::ScrollEvent, _, cx| {
                let dx = match event.delta {
                    gpui_kit::ScrollDelta::Lines(d) if d.x == 0. => px(d.y * 36.),
                    gpui_kit::ScrollDelta::Pixels(d) if d.x == px(0.) => d.y,
                    _ => return,
                };
                let mut offset = v.quick_scroll.offset();
                offset.x = (offset.x + dx).clamp(-v.quick_scroll.max_offset().x, px(0.));
                v.quick_scroll.set_offset(offset);
                cx.stop_propagation();
                cx.notify();
            }))
            .children(
                settings
                    .quick_commands
                    .iter()
                    .enumerate()
                    .filter(|(_, q)| q.group == self.quick_group)
                    .map(|(index, quick)| {
                        let action = quick.clone();
                        let script = quick.script;
                        let insertion = self
                            .quick_insertion
                            .filter(|(i, _)| *i == index && cx.has_active_drag());
                        let label = quick.name.clone();
                        let edit_id = quick.id.clone();
                        div()
                            .id(("quick", index))
                            .on_drag(
                                QuickDrag {
                                    id: quick.id.clone(),
                                    label: label.clone(),
                                },
                                |drag, _, _, cx| cx.new(|_| drag.clone()),
                            )
                            .drag_over::<QuickDrag>(|style, _, _, _| {
                                style.bg(crate::themes::rgb(0x55564b))
                            })
                            .relative()
                            .flex_shrink_0()
                            .on_drag_move(cx.listener(
                                move |v, drag: &gpui_kit::DragMoveEvent<QuickDrag>, _, cx| {
                                    let next = if drag.bounds.contains(&drag.event.position)
                                        && v.config
                                            .settings
                                            .quick_commands
                                            .get(index)
                                            .is_some_and(|q| q.id != drag.drag(cx).id)
                                    {
                                        Some((
                                            index,
                                            drag.event.position.x
                                                >= drag.bounds.origin.x
                                                    + drag.bounds.size.width * 0.35,
                                        ))
                                    } else if v.quick_insertion.is_some_and(|(i, _)| i == index) {
                                        None
                                    } else {
                                        return;
                                    };
                                    if next != v.quick_insertion {
                                        v.quick_insertion = next;
                                        cx.notify();
                                    }
                                },
                            ))
                            .children(insertion.map(|(_, after)| {
                                let line = div()
                                    .absolute()
                                    .top_0()
                                    .bottom_0()
                                    .w(px(2.))
                                    .bg(crate::themes::rgb(0xa6e22e));
                                if after { line.right_0() } else { line.left_0() }
                            }))
                            .on_drop(cx.listener({
                                let target = quick.id.clone();
                                move |v, drag: &QuickDrag, _, cx| {
                                    cx.stop_propagation();
                                    let after = v
                                        .quick_insertion
                                        .take()
                                        .is_some_and(|(i, after)| i == index && after);
                                    let mut next = v.config.clone();
                                    if next
                                        .settings
                                        .reorder_quick(&drag.id, Some((&target, after)))
                                    {
                                        v.update_config(next, cx);
                                    }
                                    cx.notify();
                                }
                            }))
                            .flex()
                            .items_center()
                            .gap(px(4.))
                            .h(px(28.))
                            .max_w(px(180.))
                            .px(px(8.))
                            .text_size(px(12.))
                            .border_1()
                            .border_color(crate::themes::rgb(0x303d50))
                            .bg(crate::themes::rgb(0x1d2634))
                            .text_color(crate::themes::rgb(0x9cbaff))
                            .rounded(px(4.))
                            .cursor_pointer()
                            .hover(|s| s.bg(crate::themes::rgb(0x28364a)))
                            .children(script.then(|| icon("Play", 12., 0x9cbaff)))
                            .child(div().min_w(px(0.)).truncate().child(label))
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(move |v, e: &MouseDownEvent, w, cx| {
                                    cx.stop_propagation();
                                    v.show_quick_menu(Some(edit_id.clone()), e, w, cx)
                                }),
                            )
                            .on_click(cx.listener(move |view, _: &ClickEvent, w, cx| {
                                view.run_quick(&action, w, cx)
                            }))
                    }),
            )
            .child(
                div()
                    .id("quick-tail")
                    .h_full()
                    .flex_1()
                    .min_w(px(24.))
                    .drag_over::<QuickDrag>(|s, _, _, _| s.bg(crate::themes::rgb(0x34352d)))
                    .on_drop(cx.listener(|v, drag: &QuickDrag, _, cx| {
                        v.quick_insertion = None;
                        let mut next = v.config.clone();
                        if next.settings.reorder_quick(&drag.id, None) {
                            v.update_config(next, cx);
                        }
                        cx.notify();
                    })),
            )
    }
    pub(super) fn command_panel(&self, cx: &mut Context<Self>) -> Div {
        let settings = &self.config.settings;
        let disabled = !self.sessions.iter().any(|s| {
            s.id == self.active && s.status == Status::Connected && s.control.lease.is_none()
        });
        let height = self
            .command_resize
            .map_or(settings.command_window_height, |(_, _, height)| height);
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .bg(crate::themes::rgb(0x22231e))
            .border_t_1()
            .border_color(crate::themes::rgb(0x55564b))
            .children(settings.quick_commands_visible.then(|| {
                let groups = settings.groups();
                let total = groups.len();
                let full = settings.quick_commands.len() >= 30;
                div()
                    .flex()
                    .items_center()
                    .gap(px(7.))
                    .px(px(10.))
                    .h(px(35.))
                    .on_mouse_down(
                        MouseButton::Right,
                        cx.listener(|v, e: &MouseDownEvent, w, cx| {
                            v.show_quick_menu(None, e, w, cx)
                        }),
                    )
                    .flex_shrink_0()
                    .child(
                        div()
                            .id("quick-new")
                            .opacity(if full { 0.45 } else { 1. })
                            .justify_center()
                            .rounded(px(4.))
                            .h(px(26.))
                            .hover(|s| s.bg(crate::themes::rgb(0x20352f)))
                            .flex()
                            .items_center()
                            .gap_1()
                            .w(px(58.))
                            .cursor_pointer()
                            .text_color(crate::themes::rgb(0x68ddbd))
                            .child(icon("Plus", 14., 0x68ddbd))
                            .child(tr("新建"))
                            .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                if !full {
                                    v.show_tools(ToolsDialog::Quick, w, cx)
                                }
                            })),
                    )
                    .child(
                        div()
                            .relative()
                            .child(
                                div()
                                    .id("quick-list")
                                    .w(px(125.))
                                    .h(px(27.))
                                    .rounded(px(5.))
                                    .border_1()
                                    .border_color(crate::themes::rgb(0x55564b))
                                    .bg(crate::themes::rgb(0x1f201b))
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .pl(px(8.))
                                    .pr(px(1.))
                                    .cursor_pointer()
                                    .child(
                                        div()
                                            .min_w(px(0.))
                                            .flex_1()
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .child(self.quick_group.clone()),
                                    )
                                    .child(Self::select_arrow())
                                    .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                                        v.quick_groups_open = !v.quick_groups_open;
                                        cx.notify();
                                    })),
                            )
                            .children(self.quick_groups_open.then(|| {
                                gpui_kit::deferred(
                                    div()
                                        .id("quick-select")
                                        .absolute()
                                        .bottom(px(28.))
                                        .w(px(180.))
                                        .max_h(px(240.))
                                        .overflow_y_scroll()
                                        .occlude()
                                        .bg(crate::themes::rgb(0x34352d))
                                        .children(
                                            groups
                                                .into_iter()
                                                .chain(Some(tr("＋ 新建分组…").to_string()))
                                                .chain(
                                                    (self.quick_group != "default")
                                                        .then(|| tr("删除当前组").to_string()),
                                                )
                                                .enumerate()
                                                .map(|(i, s)| {
                                                    div()
                                                        .id(("quick-group", i))
                                                        .px_2()
                                                        .py_1()
                                                        .cursor_pointer()
                                                        .hover(|el| {
                                                            el.bg(crate::themes::rgb(0x22231e))
                                                        })
                                                        .child(s.clone())
                                                        .on_click(cx.listener(
                                                            move |v, _: &ClickEvent, w, cx| {
                                                                v.quick_groups_open = false;
                                                                if i == total {
                                                                    v.show_tools(
                                                                        ToolsDialog::Group,
                                                                        w,
                                                                        cx,
                                                                    );
                                                                } else if i > total {
                                                                    let mut next = v.config.clone();
                                                                    next.settings.delete_group(
                                                                        &v.quick_group,
                                                                    );
                                                                    if v.update_config(next, cx) {
                                                                        v.quick_group =
                                                                            "default".into();
                                                                    }
                                                                } else {
                                                                    v.quick_group = s.clone();
                                                                    v.quick_scroll.set_offset(
                                                                        Default::default(),
                                                                    );
                                                                }
                                                                cx.notify();
                                                            },
                                                        ))
                                                }),
                                        ),
                                )
                            })),
                    )
                    .child(self.quick_strip(cx))
            }))
            .children(settings.command_window_visible.then(|| {
                div()
                    .flex()
                    .flex_col()
                    .h(px(f32::from(height)))
                    .relative()
                    .children(self.completion.as_ref().map(|(items, selected)| {
                        gpui_kit::deferred(
                            div()
                                .absolute()
                                .bottom(px(f32::from(height)))
                                .left(px(10.))
                                .w(px(440.))
                                .bg(crate::themes::rgb(0x34352d))
                                .border_1()
                                .border_color(crate::themes::rgb(0x55564b))
                                .occlude()
                                .child(div().p_1().child(tr("Tab 补全 · 当前会话历史与快捷命令")))
                                .children(items.iter().enumerate().map(|(i, value)| {
                                    let value = value.clone();
                                    div()
                                        .id(("completion", i))
                                        .px_2()
                                        .py_1()
                                        .overflow_hidden()
                                        .whitespace_nowrap()
                                        .cursor_pointer()
                                        .bg(crate::themes::rgb(if i == *selected {
                                            0x28364a
                                        } else {
                                            0x34352d
                                        }))
                                        .child(value.clone())
                                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                            v.completion = None;
                                            v.command_input.update(cx, |input, cx| {
                                                input.set_value(value.clone(), w, cx)
                                            });
                                            w.focus(&v.command_input.read(cx).focus_handle(cx), cx);
                                            cx.notify();
                                        }))
                                })),
                        )
                    }))
                    .child(
                        div()
                            .id("command-resize")
                            .absolute()
                            .top(px(if settings.quick_commands_visible {
                                -38.
                            } else {
                                -3.
                            }))
                            .w_full()
                            .h(px(7.))
                            .cursor_row_resize()
                            .hover(|s| s.bg(gpui_kit::rgba(0x68ddbd66)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(|view, event: &MouseDownEvent, _, cx| {
                                    if view.config_writable {
                                        let height = view.config.settings.command_window_height;
                                        view.command_resize =
                                            Some((event.position.y.into(), height, height));
                                        cx.stop_propagation();
                                    }
                                }),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_1()
                            .min_h(px(0.))
                            .items_start()
                            .border_t_1()
                            .border_color(crate::themes::rgb(0x55564b))
                            .pl(px(10.))
                            .pr(px(7.))
                            .gap(px(1.))
                            .child(div().mt(px(10.)).child(icon("Terminal", 15., 0x68ddbd)))
                            .child(
                                div()
                                    .flex_1()
                                    .overflow_hidden()
                                    .opacity(if self.command_input.read(cx).value().is_empty() {
                                        0.74
                                    } else {
                                        1.
                                    })
                                    .child(
                                        Textarea::new(&self.command_input)
                                            .disabled(disabled)
                                            .text_size(px(16.))
                                            .line_height(px(23.))
                                            .h(px(f32::from(height) - 4.))
                                            .py(px(0.))
                                            .px(px(0.))
                                            .appearance(false)
                                            .bordered(false),
                                    ),
                            ),
                    )
            }))
    }

    fn log_folder(&mut self, cx: &mut Context<Self>) {
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: false,
            directories: true,
            multiple: false,
            prompt: Some(tr("选择目录").into()),
        });
        cx.spawn(async move |weak: WeakEntity<Self>, cx: &mut AsyncApp| {
            if let Ok(Ok(Some(paths))) = picker.await
                && let Some(path) = paths.into_iter().next()
            {
                let _ = weak.update(cx, |view, cx| {
                    if let Some(d) = &mut view.log_draft {
                        d.log_directory = path;
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    fn valid_theme_name(s: &Settings, name: &str, exclude: Option<&str>) -> bool {
        let name = name.trim().to_lowercase();
        !name.is_empty()
            && name.chars().count() <= 40
            && !crate::themes::builtins()
                .iter()
                .any(|t| t.name.to_lowercase() == name)
            && !s
                .custom_themes
                .iter()
                .any(|t| Some(t.id.as_str()) != exclude && t.name.trim().to_lowercase() == name)
    }
    fn load_colors(d: &mut PreferencesDraft, w: &mut Window, cx: &mut Context<Self>) {
        d.rename = d
            .settings
            .custom_themes
            .iter()
            .find(|t| t.id == d.settings.terminal_theme)
            .map(|t| {
                let entity = cx.new(|cx| InputState::new(w, cx).default_value(t.name.clone()));
                cx.subscribe(&entity, |v, input, event: &super::InputEvent, cx| {
                    if matches!(event, super::InputEvent::Change)
                        && let Some(d) = &mut v.preferences
                        && d.rename.as_ref() == Some(&input)
                        && let Some(t) = d
                            .settings
                            .custom_themes
                            .iter_mut()
                            .find(|t| t.id == d.settings.terminal_theme)
                    {
                        t.name = input.read(cx).value().to_string();
                        cx.notify()
                    }
                })
                .detach();
                entity
            });
        Self::color_fields(d, None, w, cx)
    }
    fn color_fields(
        d: &mut PreferencesDraft,
        only: Option<&str>,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let c = d.settings.appearance();
        if only.is_none() {
            d.fields.clear()
        }
        for (ui, map) in [(false, c.terminal), (true, c.ui)] {
            for (key, hex) in map {
                if only.is_some_and(|k| k != key)
                    || (ui
                        && !matches!(
                            key.as_str(),
                            "text" | "muted" | "menu" | "accent" | "error" | "buttonText"
                        ))
                {
                    continue;
                }
                let Some(n) = crate::themes::parse(&hex) else {
                    continue;
                };
                let inputs = [hex, crate::themes::rgb_text(n)]
                    .map(|s| cx.new(|cx| InputState::new(w, cx).default_value(s)));
                for (index, input) in inputs.iter().enumerate() {
                    let key = key.clone();
                    cx.subscribe_in(
                        input,
                        w,
                        move |v, input, event: &super::InputEvent, w, cx| {
                            if !matches!(event, super::InputEvent::Change) {
                                return;
                            }
                            let Some(d) =
                                v.preferences.as_mut().filter(|d| d.color_backup.is_some())
                            else {
                                return;
                            };
                            let Some(f) = d.fields.get(&key) else { return };
                            if &f.inputs[index] != input {
                                return;
                            }
                            cx.notify();
                            let Some(n) = f.value(index, cx) else { return };
                            let hex = format!("#{n:06x}");
                            if f.value(1 - index, cx) != Some(n) {
                                let text = if index == 0 {
                                    crate::themes::rgb_text(n)
                                } else {
                                    hex.clone()
                                };
                                f.inputs[1 - index].update(cx, |s, cx| s.set_value(text, w, cx));
                            }
                            let colors = d.settings.edit_colors();
                            (if ui {
                                &mut colors.ui
                            } else {
                                &mut colors.terminal
                            })
                            .insert(key.clone(), hex);
                            v.operation_error = None;
                        },
                    )
                    .detach();
                }
                d.fields.insert(key, ColorFields { inputs });
            }
        }
    }
    fn theme_preview(
        draft: &PreferencesDraft,
        colors: &crate::themes::Colors,
        cx: &Context<Self>,
    ) -> Div {
        let ink = |key: &str| gpui_kit::rgb(crate::themes::parse(&colors.terminal[key]).unwrap());
        let size = draft
            .size
            .read(cx)
            .value()
            .parse::<u16>()
            .unwrap_or(draft.settings.font_size)
            .clamp(10, 32) as f32;
        let family = draft
            .font
            .read(cx)
            .value()
            .split(',')
            .next()
            .unwrap_or("Courier New")
            .trim()
            .to_owned();
        div()
            .flex()
            .flex_col()
            .overflow_hidden()
            .font_family(family)
            .text_size(px(size))
            .line_height(px(size * 1.45))
            .text_color(ink("foreground"))
            .bg(ink("background"))
            .px(px(10.))
            .py(px(8.))
            .border_1()
            .border_color(crate::themes::rgb(0x55564b))
            .rounded(px(7.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .whitespace_nowrap()
                    .child(div().text_color(ink("green")).child("shellxu"))
                    .child(" ~ $ ")
                    .child(div().text_color(ink("blue")).child("echo"))
                    .child(" ")
                    .child(div().text_color(ink("yellow")).child(tr("你好，世界"))),
            )
            .child(
                div()
                    .text_size(px(size * 0.83))
                    .line_height(px(size * 1.2))
                    .child("0123456789 ABCDEFG abcdefg"),
            )
    }

    fn preference_paths(draft: &PreferencesDraft, image: bool, cx: &mut Context<Self>) -> Div {
        let paths = if image {
            vec![("image", "选择壁纸", "", &draft.settings.wallpaper_path)]
        } else {
            vec![
                (
                    "upload",
                    "选择上传目录",
                    "上传目录",
                    &draft.settings.zmodem_upload_directory,
                ),
                (
                    "download",
                    "选择下载目录",
                    "下载目录",
                    &draft.settings.zmodem_download_directory,
                ),
            ]
        };
        let row = div()
            .flex()
            .flex_col()
            .gap_2()
            .pt_2()
            .children(paths.into_iter().map(|(key, label, caption, path)| {
                let value = if path.is_empty() {
                    if image {
                        tr("未设置壁纸").to_string()
                    } else {
                        log::downloads().display().to_string()
                    }
                } else {
                    path.clone()
                };
                div()
                    .flex()
                    .gap_2()
                    .items_center()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .flex()
                            .items_center()
                            .gap(px(10.))
                            .children((!image).then(|| {
                                div()
                                    .flex_none()
                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                    .child(tr(caption))
                            }))
                            .child(div().min_w(px(0.)).flex_1().truncate().child(value)),
                    )
                    .child(
                        Self::button(key, tr(label))
                            .text_size(px(11.))
                            .bg(crate::themes::rgb(0x1c2533))
                            .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                v.choose_preference_path(key, cx)
                            })),
                    )
                    .children((!path.is_empty()).then(|| {
                        Self::button(
                            match key {
                                "upload" => "reset-upload",
                                "download" => "reset-download",
                                _ => "clear-image",
                            },
                            tr(if image { "清除" } else { "默认" }),
                        )
                        .on_click(cx.listener(
                            move |v, _: &ClickEvent, _, cx| {
                                if let Some(d) = &mut v.preferences {
                                    match key {
                                        "upload" => d.settings.zmodem_upload_directory.clear(),
                                        "download" => d.settings.zmodem_download_directory.clear(),
                                        _ => d.settings.wallpaper_path.clear(),
                                    }
                                    cx.notify()
                                }
                            },
                        ))
                    }))
            }));
        if !image {
            return row;
        }
        let path = &draft.settings.wallpaper_path;
        row.children((!path.is_empty()).then(|| {
            div()
                .w_full()
                .rounded(px(6.))
                .overflow_hidden()
                .h(px(92.))
                .child(
                    gpui_kit::img(std::path::PathBuf::from(path))
                        .size_full()
                        .object_fit(gpui_kit::ObjectFit::Cover),
                )
        }))
        .child(
            div()
                .flex()
                .gap_3()
                .items_center()
                .h(px(30.))
                .child(tr("壁纸透明度"))
                .child(
                    div().flex_1().child(
                        Slider::new(&draft.opacity)
                            .bg(crate::themes::rgb(0x68ddbd))
                            .text_color(crate::themes::rgb(0x68ddbd))
                            .horizontal()
                            .accessibility_label(tr("壁纸透明度")),
                    ),
                )
                .child(
                    div()
                        .w(px(42.))
                        .child(format!("{}%", draft.opacity.read(cx).value())),
                ),
        )
    }

    fn add_keyword_rule(&mut self, _: &ClickEvent, w: &mut Window, cx: &mut Context<Self>) {
        if let Some(d) = &mut self.preferences
            && d.patterns.len() < 30
        {
            let pattern = tr("关键词");
            d.patterns
                .push(cx.new(|cx| InputState::new(w, cx).default_value(pattern)));
            d.settings.keyword_rules.push(crate::config::Rule {
                id: uuid::Uuid::new_v4().to_string(),
                pattern: pattern.into(),
                color: "#73a7ff".into(),
                regex: false,
                case_sensitive: false,
                enabled: true,
            });
            cx.notify()
        }
    }
    fn preferences_content(&self, cx: &mut Context<Self>) -> Div {
        let content = div().flex().flex_col().gap_3();
        let Some(draft) = &self.preferences else {
            return content;
        };

        let opts = crate::themes::builtins()
            .iter()
            .map(|t| {
                (
                    t.id.clone(),
                    if draft.color_backup.is_some()
                        && draft
                            .settings
                            .theme_overrides
                            .get(&t.id)
                            .is_some_and(|c| !c.ui.is_empty() || !c.terminal.is_empty())
                    {
                        format!("{}{}", t.name, tr("（已自定义）"))
                    } else {
                        t.name.clone()
                    },
                )
            })
            .chain(
                draft
                    .settings
                    .custom_themes
                    .iter()
                    .map(|t| (t.id.clone(), format!("{}{}", t.name, tr("（自定义）")))),
            )
            .collect::<Vec<_>>();
        let colors = draft.settings.appearance();
        let title = opts
            .iter()
            .find(|(id, _)| *id == draft.settings.terminal_theme)
            .map(|x| x.1.clone())
            .unwrap_or_default();
        let select = |key: &'static str, label: String, items: Vec<(String, String)>| {
            let expanded = draft.open == Some(key);
            let current = label.clone();
            div()
                .relative()
                .flex_1()
                .child(
                    div()
                        .id(key)
                        .flex()
                        .items_center()
                        .justify_between()
                        .h(px(40.))
                        .px_3()
                        .rounded(px(6.))
                        .bg(crate::themes::rgb(0x1f201b))
                        .cursor_pointer()
                        .pr(px(6.))
                        .border_1()
                        .border_color(crate::themes::rgb(0x55564b))
                        .child(
                            div()
                                .min_w(px(0.))
                                .flex_1()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .child(label),
                        )
                        .child(Self::select_arrow())
                        .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                            if let Some(d) = &mut v.preferences {
                                d.confirm_theme = None;
                                d.open = if expanded { None } else { Some(key) };
                            }
                            cx.notify();
                        })),
                )
                .children(expanded.then(|| {
                    gpui_kit::deferred(
                        div()
                            .absolute()
                            .top(px(40.))
                            .w_full()
                            .occlude()
                            .shadow_lg()
                            .border_1()
                            .border_color(crate::themes::rgb(0x55564b))
                            .on_mouse_down_out(cx.listener(move |v, _: &MouseDownEvent, _, cx| {
                                if let Some(d) = &mut v.preferences
                                    && d.open == Some(key)
                                {
                                    d.open = None;
                                    cx.notify()
                                }
                            }))
                            .id("choices")
                            .max_h(px(186.))
                            .overflow_y_scroll()
                            .bg(crate::themes::rgb(0x34352d))
                            .children(items.into_iter().enumerate().map(|(i, (id, label))| {
                                use crate::themes::{color, readable, selected_tab};
                                let selected = match key {
                                    "theme" => id == draft.settings.terminal_theme,
                                    "theme-source" => draft.base_theme.as_ref() == Some(&id),
                                    _ => false,
                                };
                                let fill = selected_tab(color(0x34352d), color(0xa6e22e));
                                let ink = readable(color(0xfdfff1), fill);
                                div()
                                    .id(("item", i))
                                    .p_2()
                                    .cursor_pointer()
                                    .when(selected, |row| {
                                        row.flex()
                                            .items_center()
                                            .justify_between()
                                            .gap_2()
                                            .bg(gpui_kit::rgb(fill))
                                            .text_color(gpui_kit::rgb(ink))
                                            .font_weight(gpui_kit::FontWeight::SEMIBOLD)
                                    })
                                    .when(!selected, |row| {
                                        row.bg(crate::themes::rgb(
                                            if current == label
                                                && !matches!(key, "theme" | "theme-source")
                                            {
                                                0x28364a
                                            } else {
                                                0x34352d
                                            },
                                        ))
                                        .hover(|s| s.bg(crate::themes::rgb(0x1f201b)))
                                    })
                                    .child(div().min_w(px(0.)).truncate().child(label))
                                    .children(
                                        selected.then(|| crate::icons::icon("BoxTick", 14., ink)),
                                    )
                                    .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                        if let Some(d) = &mut v.preferences {
                                            match key {
                                                "theme" => {
                                                    d.settings.terminal_theme = id.clone();
                                                    if d.color_backup.is_some() {
                                                        Self::load_colors(d, w, cx)
                                                    }
                                                }
                                                "theme-source" => d.base_theme = Some(id.clone()),
                                                "font" => d.font.update(cx, |s, cx| {
                                                    s.set_value(format!("{id}, monospace"), w, cx)
                                                }),
                                                _ => {
                                                    d.settings.ui_language = match i {
                                                        1 => Language::Chinese,
                                                        2 => Language::English,
                                                        _ => Language::System,
                                                    }
                                                }
                                            }
                                            d.open = None;
                                            cx.notify();
                                        }
                                    }))
                            })),
                    )
                    .with_priority(2)
                }))
        };
        if draft.color_backup.is_some() {
            return content
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div().flex().flex_col().child("THEME COLORS").child(
                                div()
                                    .text_size(px(22.))
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .child(tr("自定义颜色")),
                            ),
                        )
                        .child(Self::dialog_close("close-colors").on_click(cx.listener(
                            |v, _: &ClickEvent, _, cx| {
                                v.cancel_colors(cx);
                            },
                        ))),
                )
                .child(
                    div()
                        .flex()
                        .gap_3()
                        .items_center()
                        .child(tr("主题"))
                        .child(select("theme", title, opts.clone()))
                        .child(Self::button("start-theme", tr("＋ 新增主题")).on_click(
                            cx.listener(|v, _: &ClickEvent, w, cx| {
                                if let Some(d) = &mut v.preferences
                                    && d.settings.custom_themes.len() < 30
                                {
                                    d.base_theme = Some(d.settings.terminal_theme.clone());
                                    d.custom_name
                                        .update(cx, |n, cx| n.set_value(String::new(), w, cx));
                                    d.open = None;
                                    v.operation_error = None;
                                    cx.notify()
                                }
                            }),
                        )),
                )
                .children(draft.base_theme.as_ref().map(|source| {
                    let label = opts
                        .iter()
                        .find(|(id, _)| id == source)
                        .map(|(_, n)| n.clone())
                        .unwrap_or_default();
                    div()
                        .flex()
                        .gap_2()
                        .items_center()
                        .child(tr("主题名称"))
                        .child(
                            div().w(px(210.)).bg(crate::themes::rgb(0x1f201b)).child(
                                Input::new(&draft.custom_name)
                                    .appearance(false)
                                    .bordered(false),
                            ),
                        )
                        .child(tr("基于主题"))
                        .child(select("theme-source", label, opts))
                        .child(
                            Self::button("create-theme", tr("创建主题")).on_click(cx.listener(
                                |v, _: &ClickEvent, w, cx| {
                                    let Some(d) = &mut v.preferences else { return };
                                    let Some(source) = d.base_theme.clone() else {
                                        return;
                                    };
                                    let s = &mut d.settings;
                                    let name = d.custom_name.read(cx).value().trim().to_owned();
                                    if !Self::valid_theme_name(s, &name, None)
                                        || s.custom_themes.len() >= 30
                                    {
                                        v.operation_error =
                                            Some(tr("主题名称不能为空或与其他主题重复").into());
                                        cx.notify();
                                        return;
                                    }
                                    let (base, colors) = s
                                        .custom_themes
                                        .iter()
                                        .find(|t| t.id == source)
                                        .map(|t| (t.base.clone(), t.colors.clone()))
                                        .unwrap_or_else(|| {
                                            (
                                                source.clone(),
                                                s.theme_overrides
                                                    .get(&source)
                                                    .cloned()
                                                    .unwrap_or_default(),
                                            )
                                        });
                                    let id = format!("custom:{}", uuid::Uuid::new_v4());
                                    s.custom_themes.push(crate::themes::Custom {
                                        id: id.clone(),
                                        name,
                                        base,
                                        colors,
                                    });
                                    s.terminal_theme = id;
                                    d.base_theme = None;
                                    d.confirm_theme = None;
                                    d.open = None;
                                    Self::load_colors(d, w, cx);
                                    v.operation_error = None;
                                    cx.notify()
                                },
                            )),
                        )
                        .child(
                            Self::button("cancel-new", tr("取消新建")).on_click(cx.listener(
                                |v, _: &ClickEvent, _, cx| {
                                    if let Some(d) = &mut v.preferences {
                                        d.base_theme = None;
                                        d.open = None;
                                        v.operation_error = None;
                                        cx.notify()
                                    }
                                },
                            )),
                        )
                }))
                .child(self.color_editor(&colors, draft, cx));
        }
        let list = |items: &[&str]| {
            items
                .iter()
                .map(|s| (s.to_string(), s.to_string()))
                .collect()
        };
        let block = || {
            div()
                .flex()
                .flex_col()
                .gap(px(5.))
                .px(px(12.))
                .py(px(10.))
                .bg(crate::themes::rgb(0x22231e))
                .border_1()
                .border_color(crate::themes::rgb(0x55564b))
                .rounded(px(8.))
        };
        let input = |e: &Entity<InputState>| {
            div()
                .border_1()
                .border_color(crate::themes::rgb(0x55564b))
                .h(px(38.))
                .flex()
                .items_center()
                .bg(crate::themes::rgb(0x1f201b))
                .rounded(px(6.))
                .child(Input::new(e).appearance(false).bordered(false))
        };
        content
            .gap(px(10.)).pb(px(25.)).bg(crate::themes::rgb(0x34352d)).px(px(27.))
            .text_size(px(12.))
            .line_height(px(17.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between().h(px(76.)).mx(px(-27.)).px(px(27.)).bg(crate::themes::rgb(0x22231e))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_size(px(10.))
                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                    .child("PREFERENCES"),
                            )
                            .child(
                                div()
                                    .text_size(px(22.))
                                    .line_height(px(30.))
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .child(tr("偏好设置")),
                            ),
                    )
                    .child(
                        Self::dialog_close("close-pref").on_click(
                            cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                        ),
                    ),
            )
            .child(
                div().flex().flex_col().gap(px(6.)).child(tr("界面语言")).child(select(
                    "language",
                    tr(match draft.settings.ui_language {
                        Language::System => "跟随系统",
                        Language::Chinese => "简体中文",
                        Language::English => "English",
                    })
                    .into(),
                    list(&[tr("跟随系统"), "简体中文", "English"]),
                )),
            )
            .child(
                block()
                    .flex_row()
                    .gap_3()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.))
                            .flex()
                            .flex_col()
                            .gap(px(6.))
                            .child(tr("终端字体"))
                            .child(select(
                                "font",
                                draft
                                    .font
                                    .read(cx)
                                    .value()
                                    .split(',')
                                    .next()
                                    .unwrap_or_default()
                                    .into(),
                                list(&[
                                    "Cascadia Mono",
                                    "Consolas",
                                    "Courier New",
                                    "Courier",
                                    "JetBrains Mono",
                                    "Fira Code",
                                    "Source Code Pro",
                                    "IBM Plex Mono",
                                    "Lucida Console",
                                ]),
                            )),
                    )
                    .child(
                        div()
                            .w(px(112.))
                            .flex()
                            .flex_col()
                            .gap(px(6.))
                            .child(tr("字号"))
                            .child(input(&draft.size)),
                    ),
            )
            .child(
                block().gap(px(9.))
                    .child(tr("终端缓冲行数"))
                    .child(input(&draft.lines))
                    .child(
                        div()
                            .text_size(px(11.))
                            .text_color(crate::themes::rgb(0xc7c9bb)).child(tr("默认 3,000 行，最大 100,000 行；数值越大占用内存越多。")),
                    ),
            )
            .child(
                block().mb(px(6.))
                    .gap(px(9.))
                    .child(tr("终端主题"))
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(select("theme", title, opts))
                            .child(
                                Self::button("customize", tr("自定义颜色…")).min_w(px(111.)).flex_none().whitespace_nowrap().justify_center()
                                    .flex()
                                    .items_center()
                                    .bg(crate::themes::rgb(0x1c2533))
                                    .h(px(40.))
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        if let Some(d) = &mut v.preferences {
                                            d.confirm_theme = None;
                                            d.color_backup = Some(d.settings.clone());
                                            d.base_theme = None;
                                            Self::load_colors(d, w, cx);
                                            d.open = None;
                                            cx.notify();
                                        }
                                    })),
                            ),
                    )
                    .child(Self::theme_preview(draft, &colors, cx)),
            )
            .children(
                [
                    ("folders", "ZMODEM 默认目录", "SSH 终端运行 rz / sz 时使用"),
                    (
                        "wallpaper",
                        "全局壁纸",
                        "应用到菜单、会话区和终端背景，最大 20 MB。",
                    ),
                    (
                        "rules",
                        "关键词高亮",
                        "支持普通文本和正则表达式，最多 30 条。",
                    ),
                ]
                .into_iter()
                .enumerate()
                .map(|(index, (id, title, note))| {
                    let open = draft.expanded[index];
                    block().min_h(px(if index==0{67.}else if index==1{62.}else{63.}))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_3()
                                .child(
                                    div()
                                        .id(id)
                                        .flex_1()
                                        .cursor_pointer()
                                        .flex()
                                        .items_center()
                                        .justify_between()
                                        .child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .gap(px(4.))
                                                .child(
                                                    div()
                                                        .font_weight(gpui_kit::FontWeight::BOLD)
                                                        .child(tr(title)),
                                                )
                                                .child(
                                                    div()
                                                        .text_size(px(12.))
                                                        .text_color(crate::themes::rgb(0xc7c9bb))
                                                        .child(tr(note)),
                                                ),
                                        )
                                        .child(icon(
                                            if open { "ChevronUp" } else { "ChevronDown" },
                                            16.,
                                            0xc7c9bb,
                                        ))
                                        .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                            if let Some(d) = &mut v.preferences {
                                                d.expanded[index] = !open;
                                            }
                                            cx.notify();
                                        })),
                                )
                                .children((id == "rules" && open).then(|| {
                                    div().id("add-rule").cursor_pointer().text_size(px(11.)).text_color(crate::themes::rgb(0x68ddbd)).flex().items_center().gap(px(5.)).child(icon("Plus",14.,0x68ddbd)).child(tr("添加规则"))
                                        .opacity(if draft.patterns.len() < 30 { 1. } else { 0.45 })
                                        .on_click(cx.listener(Self::add_keyword_rule))
                                })),
                        )
                        .children(open.then(|| match id {
                            "rules" => {
                                div().child(div().id("keyword-rules").max_h(px(220.)).overflow_y_scroll().children(draft.settings.keyword_rules.iter().enumerate().map(
                                    |(i, rule)| {
                                        let toggle = |j: usize, label: &'static str, on: bool| {
                                            div()
                                                .id(("rule", i * 4 + j)).w(px([18.,58.,48.,26.][j])).flex_none()
                                                .cursor_pointer()
                                                .child(if j == 3 {
                                                    div().flex().justify_center().child(icon("Trash2", 15., 0xc7c9bb))
                                                } else if j == 0 {
                                                    Self::checkbox_mark(on)
                                                } else {
                                                    Self::checkbox_label(label, on).gap(px(4.)).text_size(px(10.))
                                                })
                                                .on_click(cx.listener(
                                                    move |v, _: &ClickEvent, _, cx| {
                                                        if let Some(d) = &mut v.preferences {
                                                            let r =
                                                                &mut d.settings.keyword_rules[i];
                                                            match j {
                                                                0 => r.enabled = !r.enabled,
                                                                1 => r.regex = !r.regex,
                                                                2 => {
                                                                    r.case_sensitive =
                                                                        !r.case_sensitive
                                                                }
                                                                _ => {
                                                                    d.patterns.remove(i);
                                                                    d.settings
                                                                        .keyword_rules
                                                                        .remove(i);
                                                                }
                                                            }
                                                            cx.notify();
                                                        }
                                                    },
                                                ))
                                        };
                                        let initial =
                                            crate::themes::parse(&rule.color).unwrap_or_default();
                                        let key = rule.id.clone();
                                        div()
                                            .flex()
                                            .items_center()
                                            .gap_2()
                                            .py(px(7.)).border_b_1().border_color(crate::themes::rgb(0x55564b))
                                            .opacity(if rule.enabled { 1. } else { 0.5 })
                                            .child(toggle(0, "启用", rule.enabled))
                                            .child(div().flex_1().child(input(&draft.patterns[i])))
                                            .child(
                                                div()
                                                    .id(("ink", i))
                                                    .cursor_pointer()
                                                    .w(px(30.)).h(px(28.)).rounded(px(4.)).border_1().border_color(crate::themes::rgb(0x55564b)).p(px(4.)).bg(crate::themes::rgb(0x1f201b)).child(div().size_full().bg(gpui_kit::rgb(initial)))
                                                    .on_click(cx.listener(
                                                        move |v, _: &ClickEvent, w, cx| {
                                                            v.pick_theme_color(
                                                                false,
                                                                key.clone(),
                                                                initial,
                                                                w,
                                                                cx,
                                                            )
                                                        },
                                                    )),
                                            )
                                            .child(toggle(1, "正则", rule.regex))
                                            .child(toggle(2, "Aa", rule.case_sensitive))
                                            .child(toggle(3, "删除", false))
                                    },
                                )))
                            }
                            _ => Self::preference_paths(draft, id == "wallpaper", cx),
                        }))
                }),
            )
    }
    pub(super) fn editing_colors(&self) -> bool {
        self.preferences
            .as_ref()
            .is_some_and(|d| d.color_backup.is_some())
    }
    pub(super) fn close_choice(&mut self) -> bool {
        if self.tools_dialog == Some(ToolsDialog::Scripts)
            && self.editor.as_mut().is_some_and(|d| d.dismiss())
        {
            return true;
        }
        if let Some(d) = &mut self.preferences
            && matches!(d.open, Some("font" | "theme" | "theme-source" | "language"))
        {
            d.open = None;
            return true;
        }
        if let Some(d) = &mut self.quick_draft
            && d.options.take().is_some()
        {
            return true;
        }
        false
    }
    pub(super) fn cancel_colors(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(d) = &mut self.preferences else {
            return false;
        };
        let Some(s) = d.color_backup.take() else {
            return false;
        };
        d.settings = s;
        d.fields.clear();
        d.confirm_theme = None;
        d.open = None;
        self.operation_error = None;
        cx.notify();
        true
    }
    pub(super) fn preferences_footer(&self, cx: &Context<Self>) -> Div {
        if self.editing_colors() {
            return div()
                .h(px(58.))
                .flex_shrink_0()
                .flex()
                .gap_3()
                .items_center()
                .child(
                    Self::button("reset-current", tr("重置当前主题")).on_click(cx.listener(
                        |v, _: &ClickEvent, w, cx| {
                            if let Some(d) = &mut v.preferences {
                                *d.settings.edit_colors() = Default::default();
                                Self::color_fields(d, None, w, cx);
                                cx.notify()
                            }
                        },
                    )),
                )
                .child(div().flex_1())
                .child(
                    Self::button("cancel-colors", tr("取消")).on_click(cx.listener(
                        |v, _: &ClickEvent, _, cx| {
                            v.cancel_colors(cx);
                        },
                    )),
                )
                .child(
                    Self::button("save-colors", tr("保存并应用"))
                        .bg(crate::themes::rgb(0xa6e22e))
                        .text_color(crate::themes::rgb(0x20211c))
                        .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                            let Some(d) = &v.preferences else { return };
                            if d.base_theme.is_some() {
                                v.operation_error = Some(tr("请先完成或取消新建主题").into());
                                cx.notify();
                                return;
                            }
                            if d.settings
                                .custom_themes
                                .iter()
                                .any(|t| !Self::valid_theme_name(&d.settings, &t.name, Some(&t.id)))
                            {
                                v.operation_error =
                                    Some(tr("主题名称不能为空或与其他主题重复").into());
                                cx.notify();
                                return;
                            }
                            if !d.fields.values().all(|f| f.valid(cx)) {
                                v.operation_error = Some(tr("请检查 HEX 或 RGB 颜色格式").into());
                                cx.notify();
                                return;
                            }
                            let mut next = v.config.clone();
                            next.settings.terminal_theme = d.settings.terminal_theme.clone();
                            next.settings.custom_themes = d.settings.custom_themes.clone();
                            for t in &mut next.settings.custom_themes {
                                t.name = t.name.trim().to_string();
                            }
                            next.settings.theme_overrides = d.settings.theme_overrides.clone();
                            if v.update_config(next, cx) {
                                if let Some(d) = &mut v.preferences {
                                    d.color_backup = None;
                                    d.fields.clear();
                                    d.open = None;
                                    d.confirm_theme = None;
                                }
                                v.operation_error = None;
                                cx.notify()
                            }
                        })),
                );
        }
        div()
            .h(px(67.))
            .px(px(27.))
            .flex_shrink_0()
            .border_t_1()
            .border_color(crate::themes::rgb(0x55564b))
            .pt(px(13.))
            .child(
                div()
                    .flex()
                    .justify_between()
                    .child(
                        Self::button("pref-cancel", tr("取消"))
                            .rounded(px(6.))
                            .text_color(crate::themes::rgb(0xc4cfdf))
                            .min_w(px(62.))
                            .flex_none()
                            .whitespace_nowrap()
                            .justify_center()
                            .bg(crate::themes::rgb(0x1c2533))
                            .text_size(px(14.))
                            .h(px(40.))
                            .flex()
                            .items_center()
                            .on_click(
                                cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                            ),
                    )
                    .child(
                        div()
                            .id("pref-save")
                            .cursor_pointer()
                            .rounded(px(6.))
                            .px(px(16.))
                            .flex_none()
                            .whitespace_nowrap()
                            .child(tr("保存设置"))
                            .min_w(px(94.))
                            .justify_center()
                            .text_size(px(14.))
                            .h(px(40.))
                            .flex()
                            .items_center()
                            .bg(crate::themes::rgb(0xa6e22e))
                            .text_color(crate::themes::rgb(0x20211c))
                            .on_click(cx.listener(Self::save_preferences_click)),
                    ),
            )
    }
    fn color_editor(
        &self,
        c: &crate::themes::Colors,
        d: &PreferencesDraft,
        cx: &Context<Self>,
    ) -> Div {
        let raw = |ui: bool, k: &str| {
            gpui_kit::rgb(
                crate::themes::parse(if ui { &c.ui[k] } else { &c.terminal[k] })
                    .unwrap_or_default(),
            )
        };
        div()
            .flex()
            .flex_col()
            .gap_3()
            .children(d.rename.as_ref().map(|name|div().flex().items_center().gap_2().child(tr("名称")).child(div().w(px(240.)).bg(crate::themes::rgb(0x1f201b)).child(Input::new(name).appearance(false).bordered(false)))
.children(d.settings.custom_themes.iter().find(|t|t.id==d.settings.terminal_theme).and_then(|t|crate::themes::builtins().iter().find(|base|base.id==t.base)).map(|base|div().child(format!("{} {}",tr("基础："),base.name))))
                    .children(
                        d.settings
                            .custom_themes
                            .iter()
                            .any(|t| t.id == d.settings.terminal_theme)
                            .then(|| {
                                let confirm =
                                    d.confirm_theme.as_ref() == Some(&d.settings.terminal_theme);
                                div()
                                    .flex()
                                    .gap_1()
                                    .children(confirm.then(||div().child(tr("确定删除？")))).children(confirm.then(|| {
                                        Self::button("cancel-delete-theme", tr("取消")).on_click(
                                            cx.listener(|v, _: &ClickEvent, _, cx| {
                                                if let Some(d) = &mut v.preferences {
                                                    d.confirm_theme = None;
                                                    cx.notify()
                                                }
                                            }),
                                        )
                                    }))
                                    .child(
                                        Self::button(
                                            "delete-theme",
                                            tr(if confirm {
                                                "确认删除"
                                            } else {
                                                "删除主题"
                                            }),
                                        )
                                        .on_click(
                                            cx.listener(|v, _: &ClickEvent, w, cx| {
                                                if let Some(d) = &mut v.preferences {
                                                    let s = &mut d.settings;
                                                    if d.confirm_theme.as_ref()
                                                        != Some(&s.terminal_theme)
                                                    {
                                                        d.confirm_theme =
                                                            Some(s.terminal_theme.clone())
                                                    } else if let Some(i) = s
                                                        .custom_themes
                                                        .iter()
                                                        .position(|t| t.id == s.terminal_theme)
                                                    {
                                                        s.terminal_theme =
                                                            s.custom_themes.remove(i).base;d.base_theme=None;Self::load_colors(d,w,cx);
                                                        d.confirm_theme = None;
                                                    }
                                                    cx.notify()
                                                }
                                            }),
                                        ),
                                    )
                            }),
                    )))
.child(div().text_size(px(12.)).text_color(crate::themes::rgb(0xc7c9bb)).child(tr("修改仅作用于当前主题。保存后应用；程序真彩色和关键词高亮仍按各自设置显示。")))
            .child(
                div()
                    .flex()
                    .gap_6()
                    .child(
                        div().w(px(530.)).flex().flex_col().gap_2().children(
                            [
                                (
                                    "终端文字",
                                    &[
                                        "background","foreground",
                                        "black",
                                        "red",
                                        "green",
                                        "yellow",
                                        "blue",
                                        "magenta",
                                        "cyan",
                                        "white",
                                    ][..],
                                ),
                                (
                                    "亮色文字",
                                    &[
                                        "brightBlack",
                                        "brightRed",
                                        "brightGreen",
                                        "brightYellow",
                                        "brightBlue",
                                        "brightMagenta",
                                        "brightCyan",
                                        "brightWhite",
                                    ][..],
                                ),
                                (
                                    "选区与光标",
                                    &[
                                        "selectionBackground",
                                        "selectionForeground",
                                        "cursor",
                                        "cursorAccent",
                                    ][..],
                                ),
                                (
                                    "界面文字",
                                    &["text", "muted", "menu", "accent", "error", "buttonText"][..],
                                ),
                            ]
                            .into_iter()
                            .enumerate()
                            .map(|(group, (heading, keys))| {
                                let open = group == 0 || d.expanded_colors[group - 1];
                                let ui = group == 3;
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_2()
                                    .child(
                                        div()
                                            .id(("color-group", group))
                                            .cursor_pointer()
                                            .flex().items_center().gap(px(4.))
                                            .children((group!=0).then(||icon(if open {"ChevronDown"} else {"ChevronRight"}, 16.,0xc7c9bb)))
                                            .child(tr(heading))
                                            .on_click(cx.listener(
                                                move |v, _: &ClickEvent, _, cx| {
                                                    if group != 0
                                                        && let Some(d) = &mut v.preferences
                                                    {
                                                        d.expanded_colors[group - 1] = !open;
                                                        cx.notify()
                                                    }
                                                },
                                            )),
                                    )
                                    .children(keys.iter().enumerate().filter(|(_,key)| open && (**key!="background"||d.rename.is_some())).map(
                                        |(i, &key)| {
                                            let hex =
                                                if ui { &c.ui[key] } else { &c.terminal[key] };
                                            let initial =
                                                crate::themes::parse(hex).unwrap_or_default();
                                            let id = group * 100 + i;
                                            let f = &d.fields[key];
                                            let base = if ui {
                                                &c.ui[if key == "buttonText" {
                                                    "accent"
                                                } else {
                                                    "panel"
                                                }]
                                            } else {
                                                &c.terminal[match key {
                                                    "background" => "foreground",
                                                    "selectionBackground" => "selectionForeground",
                                                    "selectionForeground" => "selectionBackground",
                                                    "cursor" => "cursorAccent",
                                                    "cursorAccent" => "cursor",
                                                    _ => "background",
                                                }]
                                            };
                                            let low = crate::themes::ratio(
                                                initial,
                                                crate::themes::parse(base).unwrap_or_default(),
                                            ) < if ui { 4.5 } else { 3. };
                                            let field = |index: usize, width: f32| {
                                                let input = &f.inputs[index];
                                                div()
                                                    .w(px(width))
                                                    .h(px(32.))
                                                    .flex()
                                                    .items_center()
                                                    .border_1()
                                                    .rounded(px(4.))
                                                    .border_color(crate::themes::rgb(
                                                        if f.value(index, cx).is_none() {
                                                            0xffaa80
                                                        } else {
                                                            0x55564b
                                                        },
                                                    ))
                                                    .bg(crate::themes::rgb(0x1f201b))
                                                    .child(
                                                        Input::new(input).small()
                                                            .appearance(false)
                                                            .bordered(false),
                                                    )
                                            };
                                            div()
                                                .flex()
                                                .gap_2()
                                                .items_center()
                                                .child(div().w(px(if crate::locale::is_english() { 115. } else { 95. })).flex_none().child(tr(match key {
                                                    "background" => "背景",
                                                    "foreground" => "普通文字",
                                                    "black" => "黑色",
                                                    "red" => "红色",
                                                    "green" => "绿色",
                                                    "yellow" => "黄色",
                                                    "blue" => "蓝色",
                                                    "magenta" => "品红",
                                                    "cyan" => "青色",
                                                    "white" => "白色",
                                                    "brightBlack" => "亮黑",
                                                    "brightRed" => "亮红",
                                                    "brightGreen" => "亮绿",
                                                    "brightYellow" => "亮黄",
                                                    "brightBlue" => "亮蓝",
                                                    "brightMagenta" => "亮品红",
                                                    "brightCyan" => "亮青",
                                                    "brightWhite" => "亮白",
                                                    "selectionBackground" => "选区背景",
                                                    "selectionForeground" => "选区文字",
                                                    "cursor" => "光标",
                                                    "cursorAccent" => "光标内文字",
                                                    "text" => "主要文字",
                                                    "muted" => "提示文字",
                                                    "menu" => "菜单文字",
                                                    "accent" => "强调色",
                                                    "error" => "错误提示",
                                                    "buttonText" => "主要按钮文字",
                                                    _ => key,
                                                })))
                                                .child(
                                                    div()
                                                        .id(("swatch", id))
                                                        .flex()
                                                        .gap_2()
                                                        .items_center()
                                                        .cursor_pointer()
                                                        .child(
                                                            div()
                                                                .size(px(30.))
                                                                .rounded_sm()
                                                                .border_1()
                                                                .border_color(crate::themes::rgb(
                                                                    0x55564b,
                                                                ))
                                                                .bg(raw(ui, key)),
                                                        )
                                                        .on_click(cx.listener(
                                                            move |v, _: &ClickEvent, w, cx| {
                                                                v.pick_theme_color(
                                                                    ui,
                                                                    key.to_owned(),
                                                                    initial,
                                                                    w,
                                                                    cx,
                                                                )
                                                            },
                                                        )),
                                                )
                                                .child(field(0, 90.))
                                                .child(field(1, 142.))
                                                .child(
                                                    div()
                                                        .id(("reset-color", id))
                                                        .w(px(26.))
                                                        .cursor_pointer()
                                                        .child(icon("RotateCcw",14.,0x8894a4))
                                                        .on_click(cx.listener(
                                                            move |v, _: &ClickEvent, w, cx| {
                                                                if let Some(d) = &mut v.preferences
                                                                {
                                                                    let c =
                                                                        d.settings.edit_colors();
                                                                    let map = if ui {
                                                                        &mut c.ui
                                                                    } else {
                                                                        &mut c.terminal
                                                                    };
                                                                    map.remove(key);
                                                                    Self::color_fields(
                                                                        d,
                                                                        Some(key),
                                                                        w,
                                                                        cx,
                                                                    );
                                                                    cx.notify()
                                                                }
                                                            },
                                                        )),
                                                )
                                                .children((!f.valid(cx) || low).then(|| {
                                                    div()
                                                        .text_size(px(11.))
                                                        .text_color(crate::themes::rgb(0xffaa80))
                                                        .child(tr(if f.valid(cx) {
                                                            "对比偏低"
                                                        } else {
                                                            "颜色格式无效"
                                                        }))
                                                }))
                                        },
                                    ))
                            }),
                        ),
                    )
                    .child(
                        div()
                            .flex_1()
                            .flex()
                            .flex_col()
                            .gap_3()
                            .child(tr("即时预览"))
                            .child(
                                div()
                                    .bg(raw(false, "background"))
                                    .text_color(raw(false, "foreground"))
                                    .p_4()
                                    .flex()
                                    .flex_col()
                                    .gap_2()
                                    .child(tr("ShellXu · 中文与 English"))
.child("user@device:~$ ls")
.child(div().flex().flex_wrap().children([("black","黑色"),("red","红色"),("green","绿色"),("yellow","黄色"),("blue","蓝色"),("magenta","品红"),("cyan","青色"),("white","白色")].into_iter().map(|(k,text)|div().w(gpui_kit::relative(0.5)).text_color(raw(false,k)).child(tr(text)))))
.child(div().flex().child(div().bg(raw(false,"selectionBackground")).text_color(raw(false,"selectionForeground")).child(tr("选中的文字"))))
.child(div().flex().child(div().bg(raw(false,"cursor")).text_color(raw(false,"cursorAccent")).child(tr("光标").chars().next().unwrap().to_string())).child(tr("光标").chars().skip(1).collect::<String>())))
.child(div().bg(raw(true,"panel")).p_4().border_1().border_color(raw(true,"border")).rounded(px(6.)).flex().flex_col().gap_1()
.child(div().text_color(raw(true,"menu")).child(tr("会话 编辑 视图 工具")))
.child(div().text_color(raw(true,"text")).child(tr("界面主要文字")))
.child(div().text_color(raw(true,"muted")).child(tr("提示文字与说明")))
.child(div().text_color(raw(true,"error")).child(tr("错误提示示例")))
.child(div().flex().gap_2().items_center().child(div().text_color(raw(true,"accent")).child(tr("强调文字"))).child(div().bg(raw(true,"accent")).text_color(raw(true,"buttonText")).p_1().rounded_sm().child(tr("保存设置")))))
.child(div().text_size(px(12.)).text_color(crate::themes::rgb(0xc7c9bb)).child(tr("对比偏低时仍可保存。重置不会影响其他主题。"))),
),
)
    }
    fn choose_preference_path(&mut self, key: &'static str, cx: &mut Context<Self>) {
        let image = key == "image";
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: image,
            directories: !image,
            multiple: false,
            prompt: None,
        });
        cx.spawn(async move |v, cx| {
            if let Ok(Ok(Some(paths))) = picker.await
                && let Some(path) = paths.first()
            {
                let _ = v.update(cx, |v, cx| {
                    if let Some(d) = &mut v.preferences {
                        let path_str = path.to_string_lossy().into_owned();
                        match key {
                            "upload" => d.settings.zmodem_upload_directory = path_str,
                            "download" => d.settings.zmodem_download_directory = path_str,
                            _ => {
                                if path.metadata().is_ok_and(|m| m.len() <= 20 * 1024 * 1024)
                                    && matches!(
                                        path.extension()
                                            .unwrap_or_default()
                                            .to_string_lossy()
                                            .to_ascii_lowercase()
                                            .as_str(),
                                        "jpg" | "jpeg" | "png" | "webp"
                                    )
                                {
                                    d.settings.wallpaper_path = path_str;
                                } else {
                                    v.operation_error =
                                        Some("请选择不超过 20 MB 的 PNG、JPEG 或 WebP 图片".into());
                                }
                            }
                        }
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }
    fn pick_theme_color(
        &mut self,
        ui: bool,
        key: String,
        initial: u32,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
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

        let origin = self
            .preferences
            .as_ref()
            .map(|d| d.settings.terminal_theme.clone());
        cx.spawn_in(w, async move |v, cx| {
            if let Some(color) = choice.await {
                let _ = cx.update(|w, cx| {
                    v.update(cx, |v, cx| {
                        if let Some(d) = &mut v.preferences {
                            if let Some(rule) =
                                d.settings.keyword_rules.iter_mut().find(|r| r.id == key)
                            {
                                rule.color = format!("#{color:06x}");
                                cx.notify();
                                return;
                            }
                            if d.color_backup.is_none()
                                || origin.as_ref() != Some(&d.settings.terminal_theme)
                            {
                                return;
                            }
                            let c = d.settings.edit_colors();
                            let map = if ui { &mut c.ui } else { &mut c.terminal };
                            map.insert(key.clone(), format!("#{color:06x}"));
                            Self::color_fields(d, Some(&key), w, cx);
                            cx.notify();
                        }
                    })
                });
            }
        })
        .detach();
    }
    fn save_preferences_click(
        &mut self,
        _: &ClickEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.save_preferences(window, cx);
    }

    pub(super) fn tools_content(
        &self,
        dialog: ToolsDialog,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let settings = &self.config.settings;
        let content = div().flex().flex_col().gap_3();
        match dialog {
            ToolsDialog::Agent => self.agent_ui(cx),
            ToolsDialog::Scripts => self.scripts_ui(cx),
            ToolsDialog::History => self.history_ui(cx),
            ToolsDialog::Preferences => self.preferences_content(cx),
            ToolsDialog::Logs => {
                let draft = self.log_draft.as_ref().expect("log settings draft");
                let action = |id: &'static str, label: &'static str| {
                    Self::button(id, tr(label))
                        .flex()
                        .items_center()
                        .justify_center()
                        .h(px(40.))
                        .px(px(16.))
                        .rounded(px(6.))
                        .text_size(px(14.))
                        .bg(crate::themes::rgb(0x1c2533))
                        .border_color(crate::themes::rgb(0x344158))
                        .text_color(crate::themes::rgb(0xc4cfdf))
                };
                let folder = if draft.log_directory.as_os_str().is_empty() {
                    log::downloads()
                } else {
                    draft.log_directory.clone()
                };
                content
                    .gap_0()
                    .child(
                        div()
                            .flex()
                            .justify_between()
                            .h(px(76.))
                            .pt(px(6.))
                            .px(px(27.))
                            .items_center()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_size(px(10.))
                                            .text_color(crate::themes::rgb(0xc7c9bb))
                                            .child("LOGGING"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(22.))
                                            .font_weight(gpui_kit::FontWeight::BOLD)
                                            .child(tr("日志设置")),
                                    ),
                            )
                            .child(Self::dialog_close("log-x").on_click(
                                cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                            )),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .min_h(px(120.))
                            .px(px(27.))
                            .bg(crate::themes::rgb(0x34352d))
                            .child(
                                div()
                                    .flex()
                                    .flex_wrap()
                                    .gap(px(20.))
                                    .pt(px(2.))
                                    .pb(px(6.))
                                    .mb_2()
                                    .children(
                                        [
                                            ("保存日志", draft.logging_enabled),
                                            ("去除日志里的空行", !draft.log_print_empty_lines),
                                            ("每日零点新建日志", draft.log_daily_rotation),
                                        ]
                                        .into_iter()
                                        .enumerate()
                                        .map(
                                            |(i, (label, on))| {
                                                div()
                                                    .id(("log-check", i))
                                                    .flex()
                                                    .items_center()
                                                    .gap_2()
                                                    .cursor_pointer()
                                                    .child(Self::checkbox_label(label, on))
                                                    .on_click(cx.listener(
                                                        move |v, _: &ClickEvent, _, cx| {
                                                            if let Some(d) = &mut v.log_draft {
                                                                match i {
                                                                    0 => d.logging_enabled = !on,
                                                                    1 => {
                                                                        d.log_print_empty_lines = on
                                                                    }
                                                                    _ => d.log_daily_rotation = !on,
                                                                }
                                                                cx.notify();
                                                            }
                                                        },
                                                    ))
                                            },
                                        ),
                                    ),
                            )
                            .child(
                                div()
                                    .mb_1()
                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                    .child(tr("日志保存位置")),
                            )
                            .child(
                                div()
                                    .flex()
                                    .gap_2()
                                    .items_center()
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w(px(0.))
                                            .overflow_hidden()
                                            .whitespace_nowrap()
                                            .flex()
                                            .items_center()
                                            .h(px(40.))
                                            .px(px(11.))
                                            .text_size(px(14.))
                                            .border_1()
                                            .border_color(crate::themes::rgb(0x55564b))
                                            .rounded(px(6.))
                                            .bg(crate::themes::rgb(0x1f201b))
                                            .child(folder.display().to_string()),
                                    )
                                    .child(action("log-directory", "选择目录…").on_click(
                                        cx.listener(|v, _: &ClickEvent, _, cx| v.log_folder(cx)),
                                    )),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .justify_between()
                            .h(px(67.))
                            .px(px(27.))
                            .items_center()
                            .border_t_1()
                            .border_color(crate::themes::rgb(0x55564b))
                            .child(action("log-cancel", "取消").on_click(
                                cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                            ))
                            .child(
                                action("log-save", "保存设置")
                                    .border_color(crate::themes::rgb(0xa6e22e))
                                    .bg(crate::themes::rgb(0xa6e22e))
                                    .text_color(crate::themes::rgb(0x20211c))
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        let Some(d) = &v.log_draft else { return };
                                        let mut next = v.config.clone();
                                        next.settings.log_directory = d.log_directory.clone();
                                        next.settings.logging_enabled = d.logging_enabled;
                                        next.settings.log_daily_rotation = d.log_daily_rotation;
                                        next.settings.log_print_empty_lines =
                                            d.log_print_empty_lines;
                                        if v.update_config(next, cx) {
                                            v.close_overlay(w, cx)
                                        }
                                    })),
                            ),
                    )
            }
            ToolsDialog::Group | ToolsDialog::SessionGroup => {
                let draft = self.quick_draft.as_ref().unwrap();
                div()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .px(px(27.))
                            .h(px(70.))
                            .flex()
                            .items_center()
                            .text_size(px(22.))
                            .font_weight(gpui_kit::FontWeight::BOLD)
                            .child(tr(if dialog == ToolsDialog::SessionGroup {
                                "新建会话分组"
                            } else {
                                "新建快捷命令组"
                            })),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .px(px(27.))
                            .pt(px(14.))
                            .pb(px(22.))
                            .bg(crate::themes::rgb(0x34352d))
                            .child(div().h(px(22.)).child(tr("组名称")))
                            .child(
                                div()
                                    .bg(crate::themes::rgb(0x1f201b))
                                    .border_1()
                                    .border_color(crate::themes::rgb(0x55564b))
                                    .rounded_sm()
                                    .h(px(38.))
                                    .flex()
                                    .items_center()
                                    .child(
                                        Input::new(&draft.name).appearance(false).bordered(false),
                                    ),
                            ),
                    )
                    .child(
                        div()
                            .border_t_1()
                            .border_color(crate::themes::rgb(0x55564b))
                            .h(px(76.))
                            .px(px(27.))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                Self::button("group-cancel", tr("取消"))
                                    .h(px(40.))
                                    .rounded(px(6.))
                                    .bg(crate::themes::rgb(0x1c2533))
                                    .px(px(17.))
                                    .flex()
                                    .items_center()
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        v.close_overlay(w, cx)
                                    })),
                            )
                            .child(
                                Self::button("group-save", tr("新建分组"))
                                    .h(px(40.))
                                    .rounded(px(6.))
                                    .px(px(18.))
                                    .flex()
                                    .items_center()
                                    .bg(crate::themes::rgb(0xa6e22e))
                                    .text_color(crate::themes::rgb(0x20211c))
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        let Some(d) = &v.quick_draft else { return };
                                        let name = d.name.read(cx).value().trim().to_string();
                                        let mut next = v.config.clone();
                                        if v.tools_dialog == Some(ToolsDialog::SessionGroup) {
                                            if let Err(e) = next.add_profile_group(&name) {
                                                v.operation_error = Some(tr(e).into());
                                                cx.notify();
                                                return;
                                            }
                                            if v.update_config(next, cx) {
                                                v.close_overlay(w, cx);
                                                v.sidebar_open = true;
                                                v.profile_search
                                                    .update(cx, |s, cx| s.set_value("", w, cx));
                                                cx.notify();
                                            }
                                            return;
                                        }
                                        if let Err(e) = next.settings.add_group(&name) {
                                            v.operation_error = Some(tr(e).into());
                                            cx.notify();
                                            return;
                                        }
                                        if v.update_config(next, cx) {
                                            v.quick_group = name;
                                            v.close_overlay(w, cx);
                                        }
                                    })),
                            ),
                    )
            }
            ToolsDialog::Quick => {
                let d = self.quick_draft.as_ref().expect("quick command draft");
                let field = || {
                    div()
                        .border_1()
                        .border_color(crate::themes::rgb(0x55564b))
                        .h(px(39.))
                        .bg(crate::themes::rgb(0x1f201b))
                        .rounded(px(6.))
                        .flex()
                        .items_center()
                        .px_2()
                };
                let chooser = |id: &'static str, text: String, items: Vec<String>| {
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .child(
                            field()
                                .pl(px(15.))
                                .id(id)
                                .cursor_pointer()
                                .justify_between()
                                .child(
                                    div()
                                        .flex_1()
                                        .overflow_hidden()
                                        .whitespace_nowrap()
                                        .child(text),
                                )
                                .pr(px(6.))
                                .child(Self::select_arrow())
                                .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                    if let Some(d) = &mut v.quick_draft {
                                        d.options = (d.options != Some(id)).then_some(id);
                                        cx.notify()
                                    }
                                })),
                        )
                        .children((d.options == Some(id)).then(|| {
                            div()
                                .id("quick-choices")
                                .max_h(px(130.))
                                .overflow_y_scroll()
                                .children(items.into_iter().enumerate().map(|(i, t)| {
                                    let label = if id == "script-path" {
                                        super::scripts::script_label(
                                            std::path::Path::new(&t),
                                            &settings.script_files,
                                        )
                                    } else {
                                        t.clone()
                                    };
                                    div()
                                        .id(("quick-choice", i))
                                        .p_2()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(crate::themes::rgb(0x28364a)))
                                        .child(label)
                                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                            if let Some(d) = &mut v.quick_draft {
                                                d.options = None;
                                                if id == "script-path" {
                                                    d.script_path = t.clone().into()
                                                } else {
                                                    d.group.update(cx, |g, cx| {
                                                        g.set_value(t.clone(), w, cx)
                                                    });
                                                }
                                                cx.notify()
                                            }
                                        }))
                                }))
                        }))
                };
                let title = match (d.script, d.id.is_some()) {
                    (true, true) => "编辑快捷按钮",
                    (true, false) => "新建快捷按钮",
                    (false, true) => "编辑快捷命令",
                    _ => "新建快捷命令",
                };
                let enabled = !d.script || (d.script_path.is_absolute() && d.script_path.is_file());
                let close =
                    |v: &mut Workspace,
                     _: &ClickEvent,
                     w: &mut Window,
                     cx: &mut Context<Workspace>| v.close_overlay(w, cx);
                div()
                    .flex()
                    .flex_col()
                    .child(
                        div()
                            .h(px(76.))
                            .px_6()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .text_size(px(10.))
                                            .text_color(crate::themes::rgb(0xc7c9bb))
                                            .child("QUICK COMMAND"),
                                    )
                                    .child(
                                        div()
                                            .text_size(px(22.))
                                            .font_weight(gpui_kit::FontWeight::BOLD)
                                            .child(tr(title)),
                                    ),
                            )
                            .child(
                                div()
                                    .id("close-quick")
                                    .cursor_pointer()
                                    .child(icon("X", 16., 0xc7c9bb))
                                    .on_click(cx.listener(close)),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .bg(crate::themes::rgb(0x34352d))
                            .px(px(27.))
                            .pt(px(4.))
                            .pb(px(24.))
                            .gap(px(16.))
                            .child(
                                div()
                                    .flex()
                                    .gap_3()
                                    .child(
                                        div()
                                            .flex_1()
                                            .child(
                                                div()
                                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                                    .child(tr("分组")),
                                            )
                                            .child(chooser(
                                                "quick-group",
                                                d.group.read(cx).value().to_string(),
                                                settings.groups(),
                                            )),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .child(
                                                div()
                                                    .text_color(crate::themes::rgb(0xc7c9bb))
                                                    .child(tr("按钮名称")),
                                            )
                                            .child(
                                                field()
                                                    .px(px(1.))
                                                    .when(
                                                        d.name
                                                            .read(cx)
                                                            .focus_handle(cx)
                                                            .is_focused(window),
                                                        |s| {
                                                            s.border_color(crate::themes::rgb(
                                                                0x68ddbd,
                                                            ))
                                                        },
                                                    )
                                                    .child(
                                                        Input::new(&d.name)
                                                            .appearance(false)
                                                            .bordered(false),
                                                    ),
                                            ),
                                    ),
                            )
                            .child(div().child(tr("动作")).child(
                                field().px(px(3.)).h(px(40.)).gap(px(4.)).children(
                                    [false, true].into_iter().map(|script| {
                                        let on = d.script == script;
                                        div()
                                            .id(("quick-kind", script as usize))
                                            .flex_1()
                                            .h(px(32.))
                                            .rounded_sm()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .border_1()
                                            .border_color(crate::themes::rgb(if on {
                                                0xa6e22e
                                            } else {
                                                0x1f201b
                                            }))
                                            .bg(crate::themes::rgb(if on {
                                                0x34352d
                                            } else {
                                                0x1f201b
                                            }))
                                            .child(tr(if script {
                                                "运行脚本"
                                            } else {
                                                "发送终端命令"
                                            }))
                                            .on_click(cx.listener(
                                                move |v, _: &ClickEvent, _, cx| {
                                                    if let Some(d) = &mut v.quick_draft {
                                                        d.script = script;
                                                        d.options = None;
                                                        v.operation_error = None;
                                                        cx.notify()
                                                    }
                                                },
                                            ))
                                    }),
                                ),
                            ))
                            .child(if d.script {
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap(px(9.))
                                    .child(
                                        div()
                                            .text_color(crate::themes::rgb(0xc7c9bb))
                                            .child(tr("脚本")),
                                    )
                                    .child(
                                        div()
                                            .flex()
                                            .gap_2()
                                            .child(chooser(
                                                "script-path",
                                                if d.script_path.as_os_str().is_empty() {
                                                    tr("请选择脚本").into()
                                                } else {
                                                    super::scripts::script_label(
                                                        &d.script_path,
                                                        &settings.script_files,
                                                    )
                                                },
                                                settings
                                                    .script_files
                                                    .iter()
                                                    .filter(|p| p.is_file())
                                                    .take(30)
                                                    .map(|p| p.display().to_string())
                                                    .collect(),
                                            ))
                                            .child(
                                                Self::button("pick-quick", tr("导入…"))
                                                    .px(px(17.))
                                                    .h(px(40.))
                                                    .flex()
                                                    .items_center()
                                                    .rounded(px(6.))
                                                    .bg(crate::themes::rgb(0x1c2533))
                                                    .on_click(cx.listener(
                                                        |v, _: &ClickEvent, w, cx| {
                                                            v.pick_script(2, w, cx)
                                                        },
                                                    )),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_color(crate::themes::rgb(0xc7c9bb))
                                            .text_size(px(12.))
                                            .child(tr(
                                                if !d.script_path.as_os_str().is_empty()
                                                    && !d.script_path.is_file()
                                                {
                                                    "请编辑快捷按钮并重新选择脚本"
                                                } else {
                                                    "点击按钮后，在当前已连接的会话中运行。"
                                                },
                                            )),
                                    )
                            } else {
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_2()
                                    .child(tr("命令内容"))
                                    .child(
                                        div()
                                            .bg(crate::themes::rgb(0x1f201b))
                                            .rounded(px(6.))
                                            .child(
                                                Textarea::new(&d.command)
                                                    .appearance(false)
                                                    .bordered(false),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .id("quick-enter")
                                            .cursor_pointer()
                                            .child(Self::checkbox_label(
                                                "发送命令后追加回车",
                                                d.enter,
                                            ))
                                            .on_click(cx.listener(|v, _: &ClickEvent, _, cx| {
                                                if let Some(d) = &mut v.quick_draft {
                                                    d.enter = !d.enter;
                                                    cx.notify()
                                                }
                                            })),
                                    )
                            }),
                    )
                    .child(
                        div()
                            .flex()
                            .justify_between()
                            .items_center()
                            .h(px(76.))
                            .px(px(27.))
                            .border_t_1()
                            .border_color(crate::themes::rgb(0x55564b))
                            .child(
                                Self::button("quick-cancel", tr("取消"))
                                    .px(px(17.))
                                    .h(px(40.))
                                    .flex()
                                    .items_center()
                                    .rounded(px(6.))
                                    .bg(crate::themes::rgb(0x1c2533))
                                    .on_click(cx.listener(close)),
                            )
                            .child(
                                Self::button(
                                    "quick-save",
                                    tr(if d.id.is_some() {
                                        "保存修改"
                                    } else if d.script {
                                        "保存快捷按钮"
                                    } else {
                                        "保存快捷命令"
                                    }),
                                )
                                .bg(crate::themes::rgb(0xa6e22e))
                                .text_color(crate::themes::rgb(0x20211c))
                                .h(px(40.))
                                .flex()
                                .items_center()
                                .rounded(px(6.))
                                .px(px(18.))
                                .opacity(if enabled { 1. } else { 0.5 })
                                .on_click(cx.listener(
                                    move |v, _: &ClickEvent, w, cx| {
                                        if enabled {
                                            v.save_quick(w, cx)
                                        }
                                    },
                                )),
                            ),
                    )
            }
        }
    }
}
