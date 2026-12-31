use super::*;
use crate::integration::{self, Entry};
use crate::pty::{Shell, Target};
pub(crate) struct History {
    scroll: gpui_kit::UniformListScrollHandle,
    search: Entity<InputState>,
    dir: Entity<InputState>,
    entries: Vec<Entry>,
    filters: [usize; 3],
    selected: usize,
    confirm: bool,
    menu: Option<usize>,
}
impl History {
    fn rows(&self, cx: &Context<Workspace>) -> Vec<usize> {
        let q = self.search.read(cx).value().to_lowercase();
        let dir = self.dir.read(cx).value().to_lowercase();
        let [shell, date, status] = self.filters;
        let now = chrono::Utc::now();
        let mut rows = self
            .entries
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, e)| {
                if shell > 0 && Shell::ALL[shell - 1] != e.shell {
                    return false;
                }
                if date > 0
                    && chrono::DateTime::parse_from_rfc3339(&e.timestamp).is_ok_and(|t| {
                        now.signed_duration_since(t)
                            > chrono::Duration::days(if date == 1 { 1 } else { 7 })
                    })
                {
                    return false;
                }
                if status != 0
                    && status
                        != match e.exit_code {
                            Some(0) => 1,
                            Some(_) => 2,
                            None => 3,
                        }
                {
                    return false;
                }
                if !e.cwd.to_lowercase().contains(&dir) {
                    return false;
                }
                if q.is_empty() {
                    return true;
                }
                let text = format!("{} {}", e.command, e.cwd).to_lowercase();
                let mut chars = text.chars();
                q.chars().all(|c| chars.any(|ch| c == ch))
            })
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        rows.sort_by_key(|i| !self.entries[*i].favorite);
        rows
    }
}
impl Workspace {
    pub(super) fn open_history(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let search = cx.new(|cx| InputState::new(w, cx).placeholder(tr("模糊搜索命令或目录…")));
        let dir = cx.new(|cx| InputState::new(w, cx).placeholder(tr("筛选目录")));
        for field in [&search, &dir] {
            cx.subscribe_in(
                field,
                w,
                |v, _, _: &gpui_kit::component::input::InputEvent, _, cx| {
                    if let Some(h) = &mut v.history {
                        h.selected = 0;
                        h.scroll.scroll_to_item(0, gpui_kit::ScrollStrategy::Top);
                    }
                    cx.notify()
                },
            )
            .detach();
        }
        let shell = self
            .sessions
            .iter()
            .find(|s| s.id == self.active)
            .and_then(|s| match &s.target {
                Some(Target::Local { shell, .. }) => {
                    Shell::ALL.iter().position(|x| x == shell).map(|i| i + 1)
                }
                _ => None,
            })
            .unwrap_or(0);
        w.focus(&search.read(cx).focus_handle(cx), cx);
        self.history = Some(History {
            scroll: gpui_kit::UniformListScrollHandle::new(),
            search,
            dir,
            entries: integration::load(&data_directory()).unwrap_or_else(|e| {
                self.operation_error = Some(e.to_string());
                vec![]
            }),
            filters: [shell, 0, 0],
            selected: 0,
            confirm: false,
            menu: None,
        });
    }
    pub(crate) fn step_history(&mut self, up: bool, cx: &mut Context<Self>) {
        if let Some(h) = &mut self.history {
            h.selected = if up {
                h.selected.saturating_sub(1)
            } else {
                (h.selected + 1).min(h.rows(cx).len().saturating_sub(1))
            };
            h.scroll
                .scroll_to_item(h.selected, gpui_kit::ScrollStrategy::Center);
            cx.notify()
        }
    }
    pub(crate) fn use_history(&mut self, run: bool, w: &mut Window, cx: &mut Context<Self>) {
        let Some(h) = &self.history else { return };
        let Some(&i) = h.rows(cx).get(h.selected) else {
            return;
        };
        let mut bytes = h.entries[i].command.as_bytes().to_vec();
        if run {
            bytes.push(13)
        }
        if let Some(s) = self.sessions.iter().find(|s| s.id == self.active)
            && matches!(s.target, Some(Target::Local { .. }))
        {
            s.terminal.update(cx, |t, cx| t.send(bytes, cx));
            self.close_overlay(w, cx);
        }
    }
    fn edit_history(&mut self, index: Option<usize>, star: bool, cx: &mut Context<Self>) {
        let Some(h) = &mut self.history else { return };
        let result = integration::load(&data_directory()).and_then(|mut list| {
            if let Some(i) = index {
                let Some(e) = h.entries.get(i) else {
                    return Ok(());
                };
                if star {
                    if let Some(item) = list.iter_mut().find(|x| x.id == e.id) {
                        item.favorite = !item.favorite;
                    }
                } else {
                    list.retain(|x| x.id != e.id)
                }
            } else if h.confirm {
                list.clear();
                h.confirm = false;
            } else {
                h.confirm = true;
                return Ok(());
            }
            integration::save(&data_directory(), &list)?;
            h.entries = list;
            h.selected = 0;
            Ok(())
        });
        if let Err(e) = result {
            self.operation_error = Some(e.to_string());
        }
        cx.notify()
    }
    pub(super) fn history_ui(&self, cx: &mut Context<Self>) -> Div {
        let Some(h) = &self.history else { return div() };
        let field = |s: &Entity<InputState>, search: bool| {
            div()
                .flex()
                .items_center()
                .h(px(if search { 44. } else { 36. }))
                .px_2()
                .gap_2()
                .children(search.then(|| icon("Search", 17., 0xfdfff1)))
                .border_1()
                .rounded(px(6.))
                .border_color(crate::themes::rgb(0x55564b))
                .bg(crate::themes::rgb(0x1f201b))
                .child(
                    div()
                        .flex_1()
                        .child(Input::new(s).appearance(false).bordered(false)),
                )
        };
        let mut filters = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .mx(px(18.))
            .mt(px(10.))
            .mb(px(12.));
        let options: [&[&str]; 3] = [
            &[
                "全部 Shell",
                "PowerShell 7",
                "Windows PowerShell",
                "CMD",
                "WSL",
                "Git Bash",
            ],
            &["全部日期", "最近 24 小时", "最近 7 天"],
            &["全部状态", "成功", "失败", "未知"],
        ];
        for (k, labels) in options.iter().enumerate() {
            filters = filters.child(
                div()
                    .id(["hs", "hd", "hx"][k])
                    .w(px(186.))
                    .h(px(36.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .px_2()
                    .rounded(px(6.))
                    .border_1()
                    .border_color(crate::themes::rgb(0x55564b))
                    .bg(crate::themes::rgb(0x1f201b))
                    .cursor_pointer()
                    .child(tr(labels[h.filters[k]]).to_string())
                    .child(icon("ChevronDown", 14., 0xfdfff1))
                    .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                        if let Some(h) = &mut v.history {
                            h.menu = (h.menu != Some(k)).then_some(k);
                            cx.notify()
                        }
                    })),
            );
            if k == 0 {
                filters = filters.child(div().flex_1().child(field(&h.dir, false)))
            }
        }
        let rows = h.rows(cx);
        let mut view =
            div()
                .flex()
                .flex_col()
                .h(px(680.))
                .max_h_full()
                .bg(crate::themes::rgb(0x34352d))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .px(px(27.))
                        .h(px(76.))
                        .bg(crate::themes::rgb(0x22231e))
                        .child(
                            div()
                                .flex()
                                .flex_col()
                                .gap_1()
                                .child(div().text_size(px(10.)).child("COMMAND HISTORY"))
                                .child(
                                    div()
                                        .text_size(px(21.))
                                        .font_weight(gpui_kit::FontWeight::BOLD)
                                        .child(tr("命令历史")),
                                ),
                        )
                        .child(Self::dialog_close("history-close").on_click(
                            cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                        )),
                )
                .child(div().mx(px(18.)).mt(px(14.)).child(field(&h.search, true)))
                .child(filters);
        if let Some(k) = h.menu {
            view = view.child(
                div()
                    .flex()
                    .flex_wrap()
                    .children(options[k].iter().enumerate().map(|(j, label)| {
                        div()
                            .id(("hf", j))
                            .p_2()
                            .cursor_pointer()
                            .child(tr(label).to_string())
                            .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                if let Some(h) = &mut v.history {
                                    h.filters[k] = j;
                                    h.scroll.scroll_to_item(0, gpui_kit::ScrollStrategy::Top);
                                    h.menu = None;
                                    h.selected = 0;
                                    cx.notify()
                                }
                            }))
                    })),
            )
        }
        if rows.is_empty() {
            view = view.child(div().p_5().child(tr("没有匹配的历史命令")))
        }
        let weak = cx.entity().downgrade();
        view.child(
            gpui_kit::uniform_list("hist-list", rows.len(), move |range, _, app| {
                weak.update(app, |v, cx| {
                    let Some(h) = &v.history else { return vec![] };
                    range
                        .filter_map(|n| {
                            let i = rows[n];
                            let e = h.entries.get(i)?;
                            let mut row = div()
                                .w_full()
                                .flex()
                                .h(px(58.))
                                .items_center()
                                .gap(px(7.))
                                .px(px(14.));
                            if n == h.selected {
                                row = row.bg(gpui_kit::rgba(0x68ddbd25))
                            }
                            Some(
                                row.child(
                                    div()
                                        .id(("fav", i))
                                        .cursor_pointer()
                                        .size(px(32.))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .child(icon(
                                            "Star",
                                            16.,
                                            if e.favorite { 0xe6db74 } else { 0x8594a7 },
                                        ))
                                        .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                            v.edit_history(Some(i), true, cx)
                                        })),
                                )
                                .child(
                                    div()
                                        .id(("recall", i))
                                        .flex_1()
                                        .overflow_hidden()
                                        .cursor_pointer()
                                        .on_hover(cx.listener(move |v, inside: &bool, _, cx| {
                                            if *inside
                                                && let Some(h) = &mut v.history
                                                && h.selected != n
                                            {
                                                h.selected = n;
                                                cx.notify()
                                            }
                                        }))
                                        .child(div().truncate().child(e.command.clone()))
                                        .child(
                                            div()
                                                .truncate()
                                                .text_color(crate::themes::rgb(0xc7c9bb))
                                                .text_size(px(12.))
                                                .child(format!(
                                                    "{} · {} · {} · {}",
                                                    e.shell.code(),
                                                    e.cwd,
                                                    chrono::DateTime::parse_from_rfc3339(
                                                        &e.timestamp
                                                    )
                                                    .map(|d| d
                                                        .with_timezone(&chrono::Local)
                                                        .format("%Y/%m/%d %H:%M:%S")
                                                        .to_string())
                                                    .unwrap_or_default(),
                                                    e.exit_code
                                                        .map(|c| format!("{} {c}", tr("退出码")))
                                                        .unwrap_or_else(|| tr("状态未知").into())
                                                )),
                                        )
                                        .on_mouse_down(
                                            MouseButton::Left,
                                            cx.listener(move |v, e: &MouseDownEvent, w, cx| {
                                                if let Some(h) = &mut v.history {
                                                    h.selected = n;
                                                }
                                                if e.click_count == 2 {
                                                    v.use_history(false, w, cx)
                                                }
                                                cx.notify()
                                            }),
                                        ),
                                )
                                .child(
                                    div()
                                        .id(("del", i))
                                        .cursor_pointer()
                                        .size(px(32.))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .child(icon("Trash2", 15., 0x8594a7))
                                        .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                            v.edit_history(Some(i), false, cx)
                                        })),
                                ),
                            )
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
            })
            .w_full()
            .track_scroll(&h.scroll)
            .flex_1()
            .min_h(px(0.))
            .border_y_1()
            .border_color(crate::themes::rgb(0x55564b)),
        )
        .child(
            div()
                .h(px(60.))
                .px(px(18.))
                .flex()
                .items_center()
                .justify_between()
                .child(tr("Enter 填入 · Ctrl+Enter 直接执行 · ↑↓ 选择"))
                .child(
                    Self::button(
                        "history-clear",
                        tr(if h.confirm {
                            "确认清空"
                        } else {
                            "清空历史"
                        }),
                    )
                    .bg(gpui_kit::rgb(0xa84250))
                    .text_color(gpui_kit::rgb(0xffffff))
                    .py_2()
                    .on_click(
                        cx.listener(|v, _: &ClickEvent, _, cx| v.edit_history(None, false, cx)),
                    ),
                ),
        )
    }
}
