use flume::Sender;
use gpui_kit::{
    AppContext, AsyncApp, Context, Entity, FocusHandle, Focusable, InteractiveElement,
    ParentElement, SharedString, Styled, Subscription, Task, WeakEntity, Window, div, px,
};
use std::{
    fmt::Write,
    time::{Duration, Instant},
};

#[path = "workspace_chrome.rs"]
mod chrome;
#[path = "workspace_connection.rs"]
mod connection;
#[path = "workspace_agent.rs"]
mod control;
#[path = "workspace_debug.rs"]
mod debug;
#[path = "workspace_scripts.rs"]
mod scripts;
#[path = "workspace_tools.rs"]
mod tools;

use gpui_kit::component::input::{InputEvent, InputState, TextareaState};

use crate::{
    LaunchOptions,
    config::{Config, Profile},
    log::Logger,
    pty::{self, Shell, Target},
    serial::{self, BAUD_RATES, Command, Event, Port},
    simulation,
    terminal::Terminal,
};

#[derive(PartialEq)]
enum Status {
    Idle,
    Connecting,
    Connected,
    Disconnecting,
    Failed(String),
}

fn connection_title<'a>(
    base: &str,
    profile: Option<&str>,
    open: impl Iterator<Item = (&'a str, Option<&'a str>)>,
) -> String {
    let mut same = false;
    let mut names = std::collections::HashSet::new();
    for (title, id) in open {
        same |= profile.is_some() && id == profile;
        names.insert(title);
    }
    if !same && !names.contains(base) {
        return base.to_string();
    }
    for n in 1..=names.len() + 1 {
        let suffix = format!(" ({n})");
        let mut candidate: String = base.chars().take(100 - suffix.len()).collect();
        candidate.push_str(&suffix);
        if !names.contains(candidate.as_str()) {
            return candidate;
        }
    }
    unreachable!()
}
#[test]
fn connection_titles_are_unique_and_keep_log_suffix() {
    let open = [
        ("板子", Some("p")),
        ("板子 (1)", Some("p")),
        ("板子 (3)", None),
    ];
    assert_eq!(
        connection_title("板子", Some("p"), open.into_iter()),
        "板子 (2)"
    );
    assert_eq!(
        connection_title("板子", Some("p"), [("手动改名", Some("p"))].into_iter()),
        "板子 (1)"
    );
    assert_eq!(connection_title("板子", None, open.into_iter()), "板子 (2)");
    let long = "甲".repeat(100);
    let numbered = connection_title(&long, None, [(long.as_str(), None)].into_iter());
    assert_eq!(numbered.chars().count(), 100);
    assert!(numbered.ends_with(" (1)"));
}
fn adjacent_tab(current: Option<usize>, count: usize, reverse: bool) -> Option<usize> {
    if count == 0 {
        return None;
    }
    Some(match current {
        None if reverse => count - 1,
        None => 0,
        Some(i) if reverse => (i + count - 1) % count,
        Some(i) => (i + 1) % count,
    })
}
#[test]
fn ctrl_tab_wraps_both_ways() {
    assert_eq!(adjacent_tab(None, 0, true), None);
    assert_eq!(adjacent_tab(Some(0), 1, false), Some(0));
    assert_eq!(adjacent_tab(Some(0), 3, true), Some(2));
    assert_eq!(adjacent_tab(Some(2), 3, false), Some(0));
    assert_eq!(adjacent_tab(Some(1), 3, true), Some(0));
    assert_eq!(adjacent_tab(None, 3, false), Some(0));
    assert_eq!(crate::config::Settings::default().font_size, 17);
}
fn session_visible(active: usize, split: Option<&Split>, id: usize) -> bool {
    split.map_or(active == id, |s| s.ids[..s.count].contains(&id))
}
#[test]
fn visible_panes_do_not_raise_unread() {
    let mut s = Split::new(1);
    s.insert(false, 2);
    assert!(session_visible(2, Some(&s), 1));
    assert!(!session_visible(2, None, 1));
    assert!(!session_visible(2, Some(&s), 3));
}
struct Session {
    desk: Option<debug::Desk>,
    profile_id: Option<String>,
    has_connected: bool,
    unread: bool,
    control: control::Control,
    id: usize,
    name: String,
    color: Option<u32>,
    terminal: Entity<Terminal>,
    commands: Sender<Command>,
    _reader: Task<()>,
    target: Option<Target>,
    status: Status,
    simulated: Option<SimulationChecks>,
    job: Option<crate::automation::Job>,
    script_failure: Option<(String, Task<()>)>,
    output: String,
    logger: Option<Logger>,
    draft: String,
    current_dir: Option<String>,
    command_history: tools::CommandHistory,
    serial_line_start: bool,
    paused: bool,
    pending: PendingDisplay,
}

struct SimulationChecks {
    slot: usize,
    sequence: u64,
    errors: usize,
    acknowledgments: usize,
    pending: Option<usize>,
    history: usize,
    scroll_checks: usize,
}

impl SimulationChecks {
    fn new(slot: usize) -> Self {
        Self {
            slot,
            sequence: 0,
            errors: 0,
            acknowledgments: 0,
            pending: None,
            history: 0,
            scroll_checks: 0,
        }
    }

    fn observe(&mut self, bytes: &[u8]) {
        let Ok(text) = std::str::from_utf8(bytes) else {
            self.errors += 1;
            return;
        };
        for line in text.lines().filter(|line| !line.is_empty()) {
            if let Some(ack) = line.strip_prefix("SOAK_ACK_") {
                let parts = ack.split_once('_').and_then(|(slot, probe)| {
                    Some((slot.parse::<usize>().ok()?, probe.parse::<usize>().ok()?))
                });
                if parts == self.pending.map(|probe| (self.slot, probe)) && self.pending.is_some() {
                    self.acknowledgments += 1;
                    self.pending = None;
                } else {
                    self.errors += 1;
                }
            } else if line.starts_with('S') {
                let mut words = line.split_ascii_whitespace();
                let slot = words
                    .next()
                    .and_then(|word| word.strip_prefix('S'))
                    .and_then(|s| s.parse::<usize>().ok());
                let sequence = words.next().and_then(|s| s.parse::<u64>().ok());
                if slot != Some(self.slot) || sequence != Some(self.sequence + 1) {
                    self.errors += 1;
                }
                if let Some(sequence) = sequence {
                    self.sequence = sequence;
                }
            }
        }
    }
}

#[derive(Default)]
struct PendingDisplay {
    bytes: std::collections::VecDeque<u8>,
    truncated: bool,
}
impl PendingDisplay {
    const LIMIT: usize = 8 * 1024 * 1024;
    fn append(&mut self, bytes: &[u8]) -> bool {
        self.bytes.extend(bytes);
        if self.bytes.len() <= Self::LIMIT {
            return false;
        }
        self.bytes.drain(..self.bytes.len() - Self::LIMIT);
        while self.bytes.front().is_some_and(|b| b & 0xc0 == 0x80) {
            self.bytes.pop_front();
        }
        !std::mem::replace(&mut self.truncated, true)
    }
}
#[test]
fn paused_display_retains_recent_utf8_and_warns_once() {
    let mut p = PendingDisplay::default();
    assert!(!p.append("中".as_bytes()));
    assert!(p.append(&vec![b'a'; PendingDisplay::LIMIT - 2]));
    assert!(!p.append("尾".as_bytes()));
    assert!(p.bytes.len() <= PendingDisplay::LIMIT);
    assert!(
        std::str::from_utf8(p.bytes.make_contiguous())
            .unwrap()
            .ends_with('尾')
    );
}
#[derive(Clone, Copy)]
enum CloseRequest {
    Session(usize),
    Application,
}
pub struct Workspace {
    pending_paint: Option<Instant>,
    file_dialog: Option<(usize, String, u64, usize)>,
    sessions: Vec<Session>,
    next_id: usize,
    active: usize,
    unread_title: usize,
    ports: Vec<(String, String)>,
    close_request: Option<CloseRequest>,
    retry_input: Option<(usize, Entity<InputState>)>,
    menu: Option<Menu>,
    app_menu: Option<AppMenu>,
    menu_visible: bool,
    sidebar_open: bool,
    sidebar_motion: Option<(std::time::Instant, f32)>,
    sidebar_pinned: bool,
    sidebar_delay: Option<Task<()>>,
    sidebar_resize: Option<u16>,
    folded: std::collections::HashSet<String>,
    profile_menu: Option<usize>,
    deleting: Option<String>,
    tab_edit: Option<chrome::TabEdit>,
    terminal_menu: bool,
    completion: Option<(Vec<String>, usize)>,
    quick_scroll: gpui_kit::ScrollHandle,
    status_scroll: gpui_kit::ScrollHandle,
    quick_insertion: Option<(usize, bool)>,
    quick_menu: Option<(f32, f32, Option<String>)>,
    quick_groups_open: bool,
    quick_group: String,
    connection: Option<ConnectionDraft>,
    about_open: bool,
    menu_was_visible: bool,
    modal_shown: bool,
    backdrop: Option<std::sync::Arc<gpui_kit::RenderImage>>,
    overlay_focus: FocusHandle,
    scan_error: Option<String>,
    script_clock: Option<Task<()>>,
    operation_error: Option<String>,
    config: Config,
    config_writable: bool,
    command_input: Entity<TextareaState>,
    _workbench_keys: Subscription,
    command_resize: Option<(f32, u16, u16)>,
    tab_insertion: Option<(usize, bool)>,
    history: Option<tools::History>,
    profile_search: Entity<InputState>,
    split: Option<Split>,
    pane_area: std::rc::Rc<std::cell::Cell<[f32; 2]>>,
    tools_dialog: Option<ToolsDialog>,
    server: Option<crate::agent::Server>,
    copy_hint: Option<Task<()>>,
    clients: std::collections::BTreeMap<String, String>,
    editor: Option<scripts::Editor>,
    quick_draft: Option<QuickDraft>,
    log_draft: Option<crate::config::Settings>,
    preferences: Option<tools::PreferencesDraft>,
    toast_timer: Option<Task<()>>,
    import_pending: Option<Config>,
    toast_message: &'static str,
}

#[derive(Clone, Copy, PartialEq)]
enum Menu {
    Auth,
    Shell,
    Distribution,
    Directory,
    ProfileGroup,
    Ports,
    Bauds,
    Serial(serial::Field),
}

#[derive(Clone, Copy, PartialEq)]
enum AppMenu {
    Session,
    Edit,
    View,
    Tools,
}

#[derive(Clone, Copy)]
struct Split {
    ids: [usize; 4],
    count: usize,
    ratios: [f32; 3],
    drag: Option<(usize, f32, f32)>,
    axes: [bool; 3],
    picker: Option<usize>,
    parents: [usize; 3],
    focus: usize,
}
impl Split {
    fn new(id: usize) -> Self {
        Self {
            ids: [id, 0, 0, 0],
            count: 1,
            ratios: [0.5; 3],
            drag: None,
            axes: [false; 3],
            parents: [0; 3],
            picker: None,
            focus: 0,
        }
    }
    // Each divider splits the current rectangle of its parent slot.
    fn extents(&self, area: [f32; 2], dividers: usize) -> [[f32; 2]; 4] {
        let mut sizes = [area; 4];
        for i in 0..dividers {
            let parent = self.parents[i];
            let axis = self.axes[i] as usize;
            let size = sizes[parent][axis];
            sizes[i + 1] = sizes[parent];
            sizes[parent][axis] = size * self.ratios[i];
            sizes[i + 1][axis] = size - sizes[parent][axis];
        }
        sizes
    }
    fn resize(&mut self, i: usize, area: [f32; 2], origin: f32, delta: f32) {
        let axis = self.axes[i] as usize;
        let available = self.extents(area, i)[self.parents[i]][axis];
        if available > 0. {
            let min = ([320., 200.][axis] / available).min(0.5);
            self.ratios[i] = (origin + delta / available).clamp(min, 1. - min);
        }
    }
    fn dock(mut self, id: usize, mut slot: usize, order: &[usize]) -> Option<Self> {
        if slot >= self.count {
            return None;
        }
        let index = order.iter().position(|x| *x == id)?;
        let placed = &self.ids[..self.count];
        if self.ids[slot] == id {
            self.ids[slot] = *order[..index]
                .iter()
                .rev()
                .chain(&order[index + 1..])
                .find(|x| !placed.contains(x))?;
        } else if let Some(source) = placed.iter().position(|x| *x == id) {
            self.focus = slot;
            self.remove(source);
            slot = self.focus;
        }
        self.focus = slot;
        self.picker = None;
        self.drag = None;
        if self.ids[slot] == 0 {
            self.ids[slot] = id;
        } else if !self.insert(false, id) {
            return None;
        }
        Some(self)
    }
    fn insert(&mut self, axis: bool, id: usize) -> bool {
        if self.count >= 4 {
            return false;
        }
        let i = self.count - 1;
        self.parents[i] = self.focus;
        self.axes[i] = axis;
        self.focus = self.count;
        self.ids[self.count] = id;
        self.count += 1;
        true
    }
    // Collapse the innermost divider touching the removed leaf.
    fn remove(&mut self, slot: usize) {
        let old = *self;
        let child = (slot + 1..old.count)
            .rev()
            .find(|i| old.parents[i - 1] == slot);
        let removed = child.unwrap_or(slot);
        let sibling = old.parents[removed - 1];
        if child.is_some() {
            self.ids[slot] = old.ids[removed];
        }
        let remap = |i: usize| {
            if i == removed {
                sibling
            } else {
                i - usize::from(i > removed)
            }
        };
        self.focus = remap(old.focus);
        self.count -= 1;
        self.drag = None;
        self.picker = None;
        for i in 1..old.count {
            if i == removed {
                continue;
            }
            let j = remap(i);
            if i != slot {
                self.ids[j] = old.ids[i];
            }
            self.parents[j - 1] = remap(old.parents[i - 1]);
            self.axes[j - 1] = old.axes[i - 1];
            self.ratios[j - 1] = old.ratios[i - 1];
        }
        self.ratios[self.count - 1] = 0.5;
    }
    fn slots(&self) -> Vec<usize> {
        let mut order = vec![0];
        for i in 1..self.count {
            let at = order
                .iter()
                .position(|slot| *slot == self.parents[i - 1])
                .unwrap();
            order.insert(at + 1, i);
        }
        order
    }
    fn close_session(&mut self, id: usize, remaining: &[usize]) -> usize {
        if let Some(slot) = self.ids[..self.count].iter().position(|x| *x == id) {
            if self.count > 1 {
                self.remove(slot)
            } else {
                self.ids[0] = 0
            }
            let mut free = remaining
                .iter()
                .copied()
                .filter(|id| !self.ids[..self.count].contains(id))
                .collect::<Vec<_>>()
                .into_iter();
            for i in self.slots() {
                if self.ids[i] == 0 {
                    self.ids[i] = free.next().unwrap_or(0)
                }
            }
        }
        remaining
            .first()
            .copied()
            .filter(|id| self.ids[..self.count].contains(id))
            .or_else(|| {
                self.slots()
                    .into_iter()
                    .map(|slot| self.ids[slot])
                    .find(|id| *id != 0)
            })
            .unwrap_or(0)
    }
    fn persisted(&self, profile: impl Fn(usize) -> Option<String>) -> serde_json::Value {
        use serde_json::json;
        let mut leaves: Vec<_> = self.ids[..self.count]
            .iter()
            .map(|id| {
                let mut node = json!({"type":"pane","id":uuid::Uuid::new_v4().to_string()});
                if let Some(p) = profile(*id) {
                    node["profileId"] = p.into();
                }
                node
            })
            .collect();
        for i in (0..self.count - 1).rev() {
            let first = leaves[self.parents[i]].take();
            let second = leaves[i + 1].take();
            leaves[self.parents[i]] = json!({"type":"split","id":uuid::Uuid::new_v4().to_string(),"direction":if self.axes[i]{"horizontal"}else{"vertical"},"ratio":self.ratios[i].clamp(0.2,0.8),"first":first,"second":second});
        }
        leaves[0].take()
    }
    fn select(&mut self, id: usize) {
        if let Some(i) = self.ids[..self.count].iter().position(|x| *x == id) {
            self.focus = i;
        } else {
            self.ids[self.focus] = id;
        }
    }
}
#[test]
fn split_dock_reuses_free_tabs_and_collapses_the_old_slot() {
    let order = [1, 2, 3];
    assert!(Split::new(1).dock(1, 0, &[1]).is_none());
    let mut s = Split::new(2).dock(2, 0, &order).unwrap();
    assert_eq!(&s.ids[..s.count], &[1, 2]);
    s.insert(true, 0);
    let s = s.dock(1, 2, &order).unwrap();
    assert_eq!(s.count, 2);
    assert_eq!(s.ids[s.focus], 1);
    assert_eq!(s.ids[..s.count].iter().filter(|x| **x == 1).count(), 1);
    let s = s.dock(1, 0, &order).unwrap();
    assert_eq!(&s.ids[..s.count], &[2, 1]);
}
#[test]
fn nested_dividers_use_local_dimensions() {
    let mut s = Split::new(1);
    s.insert(false, 2);
    s.insert(false, 3);
    let area = [1600., 840.];
    s.resize(1, area, 0.5, 80.);
    assert!((s.extents(area, 2)[1][0] - 480.).abs() < 0.001);
    assert_eq!(s.extents(area, 2)[1][1], 840.);
    s.resize(1, area, 0.5, -900.);
    assert_eq!(s.extents(area, 2)[1][0], 320.);
    s.insert(true, 4);
    s.resize(2, area, 0.5, 900.);
    assert!((s.extents(area, 3)[3][1] - 200.).abs() < 0.01);
}
#[test]
fn split_close_refills_in_display_order() {
    let mut s = Split::new(1);
    s.insert(false, 2);
    s.focus = 0;
    s.insert(true, 0);
    assert_eq!(s.slots(), [0, 2, 1]);
    let p = s.persisted(|id| (id != 0).then(|| id.to_string()));
    assert_eq!(p["first"]["direction"], "horizontal");
    assert_eq!(p["first"]["first"]["profileId"], "1");
    assert!(p["first"]["second"].get("profileId").is_none());
    assert_eq!(s.close_session(2, &[1, 3]), 1);
    assert_eq!(&s.ids[..s.count], &[1, 3]);
    assert_eq!(s.close_session(1, &[4, 3]), 3);
    assert_eq!(s.count, 1);
    assert_eq!(s.close_session(3, &[4]), 4);
}
#[test]
fn split_limit_and_focus() {
    let mut s = Split::new(1);
    assert!(s.insert(false, 0));
    s.select(2);
    s.select(1);
    s.insert(true, 3);
    s.select(2);
    s.insert(true, 4);
    assert!(!s.insert(true, 5));
    assert_eq!(s.parents, [0, 0, 1]);
    assert_eq!(s.ids, [1, 2, 3, 4]);
    for slot in 0..4 {
        let mut t = s;
        t.remove(slot);
        assert_eq!(t.count, 3);
        assert!(t.focus < 3);
        assert!(!t.ids[..3].contains(&(slot + 1)));
        assert!(t.parents[0] == 0 && t.parents[1] < 2);
    }
    let mut chain = Split::new(1);
    for id in 2..=4 {
        chain.insert(true, id);
    }
    chain.remove(1);
    assert_eq!(&chain.ids[..3], &[1, 3, 4]);
    assert_eq!(&chain.parents[..2], &[0, 1]);
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ToolsDialog {
    Agent,
    Scripts,
    Preferences,
    Logs,
    Quick,
    Group,
    SessionGroup,
    History,
}

struct QuickDraft {
    script_path: std::path::PathBuf,
    options: Option<&'static str>,
    script: bool,
    id: Option<String>,
    name: Entity<InputState>,
    command: Entity<TextareaState>,
    group: Entity<InputState>,
    enter: bool,
}

struct ConnectionDraft {
    debug_only: bool,
    live: Option<usize>,
    kind: ConnectionKind,
    port: Entity<InputState>,
    baud: Entity<InputState>,
    serial: serial::Options,
    name: Entity<InputState>,
    group: Entity<InputState>,
    host: Entity<InputState>,
    ssh_port: Entity<InputState>,
    username: Entity<InputState>,
    key: Entity<InputState>,
    cwd: Entity<InputState>,
    shell: Shell,
    profile_id: Option<String>,
    password: Entity<InputState>,
    by_key: bool,
    remember: bool,
    timeout: Entity<InputState>,
    keep_alive: bool,
    interval: Entity<InputState>,
    args: Entity<TextareaState>,
    environment: Entity<TextareaState>,
    startup: Entity<TextareaState>,
    history: bool,
    distribution: String,
    distributions: Vec<String>,
    available: [bool; 5],
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ConnectionKind {
    Debug,
    Serial,
    Ssh,
    Local,
}

impl Workspace {
    pub fn new(options: LaunchOptions, window: &mut Window, cx: &mut Context<Self>) -> Self {
        if !options.simulate && std::env::var_os("SHELLXU_GPUI_BACKGROUND_TEST").is_none() {
            cx.observe_window_bounds(window, |_, window, _| {
                let state = window.window_bounds();
                let b = state.get_bounds();
                let data: [f32; 5] = [
                    b.origin.x.into(),
                    b.origin.y.into(),
                    b.size.width.into(),
                    b.size.height.into(),
                    if matches!(state, gpui_kit::WindowBounds::Maximized(_)) {
                        1.
                    } else {
                        0.
                    },
                ];
                if let Ok(bytes) = serde_json::to_vec(&data) {
                    let _ = std::fs::create_dir_all(data_directory());
                    let _ = std::fs::write(data_directory().join("window.json"), bytes);
                }
            })
            .detach();
        }
        let loaded = if options.simulate {
            Ok(Config::default())
        } else {
            Config::load(&data_directory())
        };
        let (config, config_error) = match loaded {
            Ok(config) => (config, None),
            Err(error) => (Config::default(), Some(error.to_string())),
        };
        crate::locale::set(config.settings.ui_language);
        let command_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .rows(crate::config::command_rows(
                    config.settings.command_window_height,
                ))
                .submit_on_enter(true)
                .placeholder(crate::locale::tr("输入命令；Enter 发送，Shift+Enter 换行…"))
        });
        cx.subscribe_in(
            &command_input,
            window,
            |view, _, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::Change)
                    && view.completion.as_ref().is_some_and(|(items, i)| {
                        items[*i] != view.command_input.read(cx).value().as_ref()
                    })
                {
                    view.completion = None;
                    cx.notify();
                }
                if matches!(event, InputEvent::PressEnter { shift: false, .. }) {
                    view.send_command_input(window, cx);
                }
            },
        )
        .detach();
        let guard = cx.entity().downgrade();
        window.on_window_should_close(cx, move |w, cx| {
            guard
                .update(cx, |v, cx| v.allow_exit(w, cx))
                .unwrap_or(true)
        });
        let workspace = cx.entity().downgrade();
        let workbench_keys =
            cx.intercept_keystrokes(
                move |event, window, cx| match event.keystroke.key.as_str() {
                    "enter" if event.keystroke.modifiers.control => {
                        let _ = workspace.update(cx, |v, cx| {
                            if !v.modal_visible()
                                && v.sessions
                                    .iter()
                                    .find(|s| s.id == v.active)
                                    .and_then(|s| s.desk.as_ref())
                                    .is_some_and(|d| {
                                        d.visible
                                            && d.input.read(cx).focus_handle(cx).is_focused(window)
                                    })
                            {
                                cx.stop_propagation();
                                window.prevent_default();
                                v.debug_action(v.active, "send", window, cx);
                            }
                        });
                    }
                    "f" | "F"
                        if event.keystroke.modifiers.control
                            && event.keystroke.modifiers.shift
                            && !event.keystroke.modifiers.alt
                            && !event.keystroke.modifiers.platform =>
                    {
                        let _ = workspace.update(cx, |view, cx| {
                            if view.modal_visible() || view.tab_edit.is_some() {
                                return;
                            }
                            if let Some(session) =
                                view.sessions.iter().find(|s| s.id == view.active)
                            {
                                cx.stop_propagation();
                                window.prevent_default();
                                view.app_menu = None;
                                view.terminal_menu = false;
                                if view.debug_visible(view.active) {
                                    view.debug_action(view.active, "find", window, cx)
                                } else {
                                    session
                                        .terminal
                                        .update(cx, |t, cx| t.open_search(window, cx));
                                }
                                cx.notify();
                            }
                        });
                    }
                    "enter" => {
                        let _ = workspace.update(cx, |view, cx| {
                            if view.tools_dialog == Some(ToolsDialog::History) {
                                cx.stop_propagation();
                                window.prevent_default();
                                view.use_history(event.keystroke.modifiers.control, window, cx);
                                return;
                            }
                            if !view.modal_visible()
                                && view.tab_edit.is_none()
                                && view.sessions.iter().any(|s| {
                                    s.id == view.active
                                        && matches!(s.status, Status::Idle | Status::Failed(_))
                                        && s.terminal.read(cx).focus_handle().is_focused(window)
                                })
                            {
                                cx.stop_propagation();
                                window.prevent_default();
                                view.toggle_connection(window, cx);
                                return;
                            }
                            if view.completion.take().is_some()
                                && view
                                    .command_input
                                    .read(cx)
                                    .focus_handle(cx)
                                    .is_focused(window)
                            {
                                cx.stop_propagation();
                                window.prevent_default();
                                cx.notify();
                                return;
                            }
                            if view.tab_edit.is_some() {
                                view.save_tab_edit(cx);
                                view.activate(view.active, window, cx);
                                cx.stop_propagation();
                            }
                        });
                    }
                    "s" if event.keystroke.modifiers.control => {
                        let _ = workspace.update(cx, |view, cx| {
                            if view.tools_dialog == Some(ToolsDialog::Scripts) {
                                view.save_script(false, window, cx);
                                cx.stop_propagation();
                            }
                        });
                    }
                    "n" if event.keystroke.modifiers.control
                        && !event.keystroke.modifiers.alt
                        && !event.keystroke.modifiers.shift =>
                    {
                        let _ = workspace.update(cx, |view, cx| {
                            if view.connection.is_none()
                                && view.tools_dialog.is_none()
                                && !view.about_open
                                && view.deleting.is_none()
                            {
                                view.show_new_connection(window, cx)
                            }
                        });
                        cx.stop_propagation();
                    }
                    "up" | "down" | "tab" => {
                        let _ = workspace.update(cx, |view, cx| {
                            let key = &event.keystroke;
                            if key.key == "tab"
                                && key.modifiers.control
                                && !key.modifiers.alt
                                && !key.modifiers.platform
                            {
                                cx.stop_propagation();
                                window.prevent_default();
                                if !view.modal_visible()
                                    && view.tab_edit.is_none()
                                    && let Some(index) = adjacent_tab(
                                        view.sessions.iter().position(|s| s.id == view.active),
                                        view.sessions.len(),
                                        key.modifiers.shift,
                                    )
                                {
                                    let id = view.sessions[index].id;
                                    view.app_menu = None;
                                    view.terminal_menu = false;
                                    view.activate(id, window, cx);
                                }
                                return;
                            }
                            if view.tools_dialog == Some(ToolsDialog::History) && key.key != "tab" {
                                cx.stop_propagation();
                                window.prevent_default();
                                view.step_history(key.key == "up", cx);
                                return;
                            }
                            if key.key == "tab"
                                && !key.modifiers.control
                                && !key.modifiers.alt
                                && !key.modifiers.platform
                                && !view.modal_visible()
                                && let Some(s) = view
                                    .sessions
                                    .iter()
                                    .find(|s| s.terminal.read(cx).focus_handle().is_focused(window))
                            {
                                cx.stop_propagation();
                                window.prevent_default();
                                s.terminal.update(cx, |t, cx| {
                                    t.send(
                                        if key.modifiers.shift {
                                            b"\x1b[Z".to_vec()
                                        } else {
                                            vec![9]
                                        },
                                        cx,
                                    );
                                });
                                return;
                            }
                            view.recall_command(key, window, cx);
                        });
                    }
                    "escape" if !cx.has_active_drag() => {
                        let _ = workspace.update(cx, |view, cx| {
                            if view.quick_menu.take().is_some()
                                || view.completion.take().is_some()
                                || view.app_menu.take().is_some()
                                || view.profile_menu.take().is_some()
                                || view.menu.take().is_some()
                                || view.close_choice()
                                || view.cancel_colors(cx)
                            {
                                cx.notify();
                                cx.stop_propagation();
                            } else if view.import_pending.is_some()
                                || view.retry_input.is_some()
                                || view.connection.is_some()
                                || view.deleting.is_some()
                                || view.about_open
                                || view.tab_edit.is_some()
                                || view.tools_dialog.is_some()
                            {
                                view.close_overlay(window, cx);
                                cx.stop_propagation();
                            }
                        });
                    }
                    "escape" if cx.stop_active_drag(window) => {
                        let _ = workspace.update(cx, |view, cx| {
                            view.tab_insertion = None;
                            cx.notify();
                        });
                        cx.stop_propagation();
                    }
                    _ => {}
                },
            );
        let profile_search = cx.new(|cx| {
            InputState::new(window, cx).placeholder(crate::locale::tr("搜索名称或地址…"))
        });
        cx.subscribe_in(
            &profile_search,
            window,
            |_, _, event: &InputEvent, _, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            },
        )
        .detach();
        let mut view = Self {
            pending_paint: None,
            file_dialog: None,
            sessions: Vec::new(),
            next_id: 1,
            active: 0,
            unread_title: 0,
            ports: Vec::new(),
            close_request: None,
            retry_input: None,
            menu: None,
            app_menu: None,
            menu_visible: config.settings.menu_bar_visible,
            sidebar_open: false,
            sidebar_motion: None,
            sidebar_pinned: false,
            sidebar_delay: None,
            sidebar_resize: None,
            folded: Default::default(),
            profile_menu: None,
            deleting: None,
            tab_edit: None,
            terminal_menu: false,
            completion: None,
            quick_scroll: gpui_kit::ScrollHandle::new(),
            status_scroll: gpui_kit::ScrollHandle::new(),
            quick_insertion: None,
            quick_menu: None,
            quick_groups_open: false,
            quick_group: "default".into(),
            connection: None,
            about_open: false,
            menu_was_visible: false,
            modal_shown: false,
            backdrop: None,
            overlay_focus: cx.focus_handle(),
            scan_error: None,
            script_clock: None,
            operation_error: config_error.clone(),
            config,
            config_writable: !options.simulate && config_error.is_none(),
            command_input,
            _workbench_keys: workbench_keys,
            command_resize: None,
            tab_insertion: None,
            history: None,
            profile_search,
            split: None,
            pane_area: Default::default(),
            tools_dialog: None,
            server: None,
            copy_hint: None,
            clients: Default::default(),
            editor: None,
            quick_draft: None,
            log_draft: None,
            preferences: None,
            toast_timer: None,
            import_pending: None,
            toast_message: "",
        };
        if options.simulate {
            for slot in 0..simulation::SESSIONS {
                view.add_session(Some(slot), None, String::new(), None, window, cx);
            }
            if let Some(first) = view.sessions.first() {
                view.activate(first.id, window, cx);
            }
        } else {
            view.refresh_ports();
            if view.config.settings.agent_enabled {
                view.service(true, cx);
            }
        }
        // Invalidate the cached scene after desktop/monitor or focus transitions.
        cx.observe_window_visibility(window, |_, _, w, cx| {
            w.refresh();
            cx.notify()
        })
        .detach();
        cx.observe_window_activation(window, |_, w, cx| {
            if w.is_window_active() {
                w.refresh();
                cx.notify()
            }
        })
        .detach();
        // Only intervene when a requested debugger frame hasn't been drawn for a second.
        #[cfg(windows)]
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let result = cx.update(|w, cx| {
                    this.update(cx, |v, cx| {
                        if !v
                            .pending_paint
                            .is_some_and(|t| t.elapsed() >= Duration::from_secs(1))
                        {
                            return;
                        }
                        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
                        use windows_sys::Win32::UI::WindowsAndMessaging::{
                            IsIconic, PostMessageW, WM_PAINT,
                        };
                        let Ok(handle) = HasWindowHandle::window_handle(w) else {
                            return;
                        };
                        let RawWindowHandle::Win32(raw) = handle.as_raw() else {
                            return;
                        };
                        let hwnd = raw.hwnd.get() as _;
                        // The HWND belongs to this window and is accessed on its UI thread.
                        if unsafe { IsIconic(hwnd) } != 0 {
                            return;
                        }
                        w.refresh();
                        cx.notify();
                        unsafe {
                            PostMessageW(hwnd, WM_PAINT, 0, 0);
                        }
                    })
                });
                if !matches!(result, Ok(Ok(()))) {
                    break;
                }
            }
        })
        .detach();
        if let Some((duration, output)) = options.benchmark {
            let started = Instant::now();
            cx.spawn_in(window, async move |this, cx| {
                let mut probe = 0;
                loop {
                    cx.background_executor().timer(Duration::from_secs(2)).await;
                    let done = started.elapsed() >= duration;
                    let result = cx.update(|window, cx| {
                        this.update(cx, |view, cx| {
                            if done {
                                let (passed, report) = view.report(started.elapsed());
                                if std::fs::write(&output, report).is_err() {
                                    std::process::exit(3);
                                }
                                if !passed {
                                    std::process::exit(4);
                                }
                                cx.quit();
                            } else {
                                view.probe(probe, window, cx);
                            }
                        })
                    });
                    if done || !matches!(result, Ok(Ok(()))) {
                        break;
                    }
                    probe += 1;
                }
            })
            .detach();
        }
        view
    }

    fn add_session(
        &mut self,
        slot: Option<usize>,
        target: Option<Target>,
        name: String,
        profile_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let transport = match (slot, target.as_ref()) {
            (Some(slot), _) => simulation::spawn(slot),
            (None, Some(target @ (Target::Ssh { .. } | Target::Local { .. }))) => {
                pty::spawn(target.clone(), data_directory())
            }
            _ => serial::spawn(),
        };
        match transport {
            Ok((commands, updates)) => {
                let id = self.next_id;
                self.next_id += 1;
                let backspace = match target.as_ref() {
                    Some(Target::Serial { options, .. }) => Some(options.backspace),
                    None if slot.is_some() => Some(crate::serial::Backspace::Del),
                    _ => None,
                };
                let copy_on_select = self.config.settings.copy_on_select;
                let terminal =
                    cx.new(|cx| Terminal::new(commands.clone(), backspace, copy_on_select, cx));
                cx.subscribe_in(
                    &terminal,
                    window,
                    move |v, _, file: &crate::terminal::FileOffer, w, cx| {
                        if v.modal_visible() {
                            return;
                        }
                        v.file_dialog = Some((id, file.name.clone(), file.size, 1));
                        w.focus(&v.overlay_focus, cx);
                        cx.notify();
                    },
                )
                .detach();
                terminal.update(cx, |terminal, cx| {
                    terminal.local_shell = match &target {
                        Some(Target::Local { shell, .. }) => Some(*shell),
                        _ => None,
                    };
                    terminal.configure(&self.config.settings, cx)
                });
                let reader = cx.spawn(async move |this: WeakEntity<Self>, cx: &mut AsyncApp| {
                    while let Ok(event) = updates.recv_async().await {
                        if this
                            .update(cx, |view, cx| view.apply(id, event, cx))
                            .is_err()
                        {
                            break;
                        }
                    }
                });
                let desk = match &target {
                    Some(Target::Serial { options, .. }) => options
                        .assistant
                        .clone()
                        .map(|c| debug::Desk::new(id, c, window, cx)),
                    _ => None,
                };
                self.sessions.push(Session {
                    desk,
                    profile_id,
                    has_connected: false,
                    unread: false,
                    control: control::Control::default(),
                    id,
                    name,
                    color: None,
                    terminal,
                    commands,
                    _reader: reader,
                    target,
                    status: Status::Idle,
                    simulated: slot.map(SimulationChecks::new),
                    job: None,
                    script_failure: None,
                    output: String::new(),
                    logger: None,
                    draft: String::new(),
                    current_dir: None,
                    command_history: tools::CommandHistory::default(),
                    serial_line_start: true,
                    paused: false,
                    pending: PendingDisplay::default(),
                });
                self.activate(id, window, cx);
            }
            Err(error) => {
                self.operation_error = Some(error.to_string());
                cx.notify();
            }
        }
    }

    fn probe(&mut self, probe: usize, window: &mut Window, cx: &mut Context<Self>) {
        let slot = probe % simulation::SESSIONS;
        let Some(id) = self
            .sessions
            .iter()
            .find(|session| {
                session
                    .simulated
                    .as_ref()
                    .is_some_and(|sim| sim.slot == slot)
            })
            .map(|session| session.id)
        else {
            return;
        };
        self.activate(id, window, cx);
        let Some(session) = self.sessions.iter_mut().find(|session| session.id == id) else {
            return;
        };
        let sim = session.simulated.as_mut().expect("simulation session");
        if sim.pending.replace(probe).is_some() {
            sim.errors += 1;
        }
        let (history, scrolled) = session.terminal.update(cx, |terminal, cx| {
            let result = terminal.check_history();
            terminal.send(format!("SOAK_CMD_{slot}_{probe}\r").into_bytes(), cx);
            result
        });
        sim.history = history;
        if scrolled && history > 0 {
            sim.scroll_checks += 1;
        } else {
            sim.errors += 1;
        }
    }

    fn report(&self, elapsed: Duration) -> (bool, String) {
        let mut passed = self
            .sessions
            .iter()
            .filter(|session| session.simulated.is_some())
            .count()
            == simulation::SESSIONS;
        let mut report = format!("seconds={:.1}\n", elapsed.as_secs_f64());
        let minimum_lines = (elapsed.as_secs_f64() * 100. * 0.95) as u64;
        for sim in self
            .sessions
            .iter()
            .filter_map(|session| session.simulated.as_ref())
        {
            let checks_completed =
                elapsed.as_secs() < 12 || sim.acknowledgments > 0 && sim.scroll_checks > 0;
            let history_full =
                elapsed.as_secs() < 65 || sim.history == crate::terminal::HISTORY_LINES;
            passed &= sim.errors == 0
                && sim.pending.is_none()
                && sim.sequence >= minimum_lines
                && checks_completed
                && history_full;
            let _ = writeln!(
                report,
                "slot={} lines={} errors={} acknowledgments={} scroll_checks={} history={}",
                sim.slot,
                sim.sequence,
                sim.errors,
                sim.acknowledgments,
                sim.scroll_checks,
                sim.history
            );
        }
        let _ = writeln!(report, "passed={passed}");
        (passed, report)
    }

    fn save_layout(&mut self, cx: &mut Context<Self>) {
        if !self.config_writable {
            return;
        }
        let layout = self
            .split
            .unwrap_or_else(|| Split::new(self.active))
            .persisted(|id| {
                let profile = self
                    .sessions
                    .iter()
                    .find(|s| s.id == id)?
                    .profile_id
                    .as_ref()?;
                self.config
                    .profiles
                    .iter()
                    .any(|p| &p.id == profile)
                    .then(|| profile.clone())
            });
        self.change_settings(cx, |s| s.split_layout = Some(layout));
    }
    fn activate(&mut self, id: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.completion = None;
        self.quick_menu = None;
        if id != self.active {
            let old_id = self.active;
            let draft = self.command_input.read(cx).value().to_string();
            if let Some(old) = self
                .sessions
                .iter_mut()
                .find(|session| session.id == old_id)
            {
                old.draft = draft;
            }
            if let Some(split) = &mut self.split {
                split.picker = None;
                let old = split.ids;
                split.select(id);
                if old != split.ids {
                    self.save_layout(cx);
                }
            }
            if let Some(session) = self.sessions.iter().find(|s| s.id == id) {
                let draft = session.draft.clone();
                self.command_input
                    .update(cx, |input, cx| input.set_value(draft, window, cx));
            }
        }
        if let Some(session) = self.sessions.iter().find(|session| session.id == id) {
            self.active = id;
            self.menu = None;
            self.operation_error = None;
            let focus = if let Some(d) = session.desk.as_ref().filter(|d| d.visible) {
                d.input.read(cx).focus_handle(cx)
            } else {
                session.terminal.read(cx).focus_handle()
            };
            window.focus(&focus, cx);
            cx.notify();
        }
    }

    fn allow_exit(&mut self, w: &mut Window, cx: &mut Context<Self>) -> bool {
        self.close_request = Some(CloseRequest::Application);
        w.focus(&self.overlay_focus, cx);
        cx.notify();
        false
    }
    fn close(&mut self, id: usize, w: &mut Window, cx: &mut Context<Self>) {
        if self.sessions.iter().any(|s| {
            s.id == id
                && matches!(
                    s.status,
                    Status::Connected | Status::Connecting | Status::Disconnecting
                )
        }) {
            self.close_request = Some(CloseRequest::Session(id));
            w.focus(&self.overlay_focus, cx);
            cx.notify();
        } else {
            self.finish_close(id, w, cx)
        }
    }
    fn finish_close(&mut self, id: usize, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(index) = self.sessions.iter().position(|session| session.id == id) {
            self.sessions.remove(index);
            if self.sessions.is_empty() {
                self.split = None;
                self.completion = None;
                self.quick_menu = None;
                self.quick_groups_open = false;
            }
            let mut remaining: Vec<_> = self.sessions.iter().map(|s| s.id).collect();
            if index > 0 {
                remaining[..index].rotate_right(1);
            }
            let mut layout = self.split.unwrap_or_else(|| Split::new(self.active));
            let next = layout.close_session(id, &remaining);
            self.split = (layout.count > 1).then_some(layout);
            if self.active == id {
                self.menu = None;
                self.active = 0;
                if next != 0 {
                    self.activate(next, window, cx);
                }
            }
            self.save_layout(cx);
            cx.notify();
        }
    }

    fn show_new_connection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.show_connection(ConnectionKind::Ssh, window, cx);
    }

    fn show_connection(
        &mut self,
        kind: ConnectionKind,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.refresh_ports();
        self.terminal_menu = false;
        self.profile_menu = None;
        self.tab_edit = None;
        self.quick_groups_open = false;
        self.app_menu = None;
        self.menu = None;
        self.operation_error = None;
        self.connection = Some(ConnectionDraft {
            debug_only: kind == ConnectionKind::Debug,
            live: None,
            by_key: false,
            remember: false,
            keep_alive: true,
            history: true,
            distribution: String::new(),
            distributions: vec![],
            available: Shell::ALL.map(Shell::available),
            password: cx.new(|cx| {
                InputState::new(window, cx)
                    .masked(true)
                    .placeholder(crate::locale::tr("仅用于本次连接，除非勾选记住"))
            }),
            timeout: cx.new(|cx| InputState::new(window, cx).default_value("20")),
            interval: cx.new(|cx| InputState::new(window, cx).default_value("15")),
            args: cx.new(|cx| {
                TextareaState::new(window, cx)
                    .rows(2)
                    .placeholder(crate::locale::tr("例如：-NoLogo"))
            }),
            environment: cx.new(|cx| {
                TextareaState::new(window, cx)
                    .rows(2)
                    .placeholder(crate::locale::tr("例如：KEY=VALUE"))
            }),
            startup: cx.new(|cx| {
                TextareaState::new(window, cx)
                    .rows(2)
                    .placeholder(crate::locale::tr("Shell 就绪后自动执行"))
            }),
            kind,
            port: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("COM3")
                    .default_value(self.ports.first().map(|p| p.0.clone()).unwrap_or_default())
            }),
            baud: cx.new(|cx| InputState::new(window, cx).default_value("115200")),
            serial: serial::Options {
                assistant: (kind == ConnectionKind::Debug).then(Default::default),
                ..Default::default()
            },
            name: cx.new(|cx| InputState::new(window, cx).placeholder(kind.example())),
            group: cx
                .new(|cx| InputState::new(window, cx).placeholder(crate::locale::tr("默认分组"))),
            host: cx.new(|cx| InputState::new(window, cx).placeholder("192.168.1.100")),
            ssh_port: cx.new(|cx| InputState::new(window, cx).default_value("22")),
            username: cx.new(|cx| InputState::new(window, cx).placeholder("root")),
            key: cx.new(|cx| {
                InputState::new(window, cx).placeholder(crate::locale::tr("选择已有私钥文件"))
            }),
            cwd: cx.new(|cx| {
                InputState::new(window, cx).placeholder(crate::locale::tr("留空使用用户主目录"))
            }),
            shell: Shell::default(),
            profile_id: None,
        });
        if let Some(d) = &self.connection {
            window.focus(&d.name.read(cx).focus_handle(cx), cx);
        }
        cx.notify();
    }

    fn edit_profile(&mut self, profile: Profile, window: &mut Window, cx: &mut Context<Self>) {
        let kind = match &profile.target {
            Target::Serial { options, .. } if options.assistant.is_some() => ConnectionKind::Debug,
            Target::Serial { .. } => ConnectionKind::Serial,
            Target::Ssh { .. } => ConnectionKind::Ssh,
            Target::Local { .. } => ConnectionKind::Local,
        };
        self.show_connection(kind, window, cx);
        let draft = self.connection.as_mut().expect("connection draft");
        draft.profile_id = Some(profile.id);
        draft.name = cx.new(|cx| InputState::new(window, cx).default_value(profile.name));
        draft.group = cx.new(|cx| InputState::new(window, cx).default_value(profile.group));
        match profile.target {
            Target::Serial {
                port,
                baud,
                options,
            } => {
                draft.port = cx.new(|cx| InputState::new(window, cx).default_value(port));
                draft.baud =
                    cx.new(|cx| InputState::new(window, cx).default_value(baud.to_string()));
                draft.serial = options;
            }
            Target::Ssh {
                host,
                port,
                username,
                key,
                ssh,
            } => {
                draft.by_key = !key.as_os_str().is_empty();
                draft.keep_alive = ssh.keep_alive;
                draft.remember = ssh.credential_id.is_some();
                if draft.remember {
                    draft.password = cx.new(|cx| {
                        InputState::new(window, cx)
                            .masked(true)
                            .placeholder(crate::locale::tr("留空沿用已保存的凭据"))
                    });
                }
                draft.serial.encoding = ssh.encoding;
                draft.timeout =
                    cx.new(|cx| InputState::new(window, cx).default_value(ssh.timeout.to_string()));
                draft.interval = cx.new(|cx| {
                    InputState::new(window, cx).default_value(ssh.keep_alive_interval.to_string())
                });
                draft.host = cx.new(|cx| InputState::new(window, cx).default_value(host));
                draft.ssh_port =
                    cx.new(|cx| InputState::new(window, cx).default_value(port.to_string()));
                draft.username = cx.new(|cx| InputState::new(window, cx).default_value(username));
                draft.key = cx.new(|cx| {
                    InputState::new(window, cx).default_value(key.to_string_lossy().into_owned())
                });
            }
            Target::Local { shell, cwd, local } => {
                draft.history = local.history_enabled;
                draft.distribution = local.distribution;
                draft.args = cx.new(|cx| {
                    TextareaState::new(window, cx)
                        .rows(2)
                        .default_value(local.args.join("\n"))
                });
                draft.environment = cx.new(|cx| {
                    TextareaState::new(window, cx).rows(2).default_value(
                        local
                            .environment
                            .iter()
                            .map(|(k, v)| format!("{k}={v}"))
                            .collect::<Vec<_>>()
                            .join("\n"),
                    )
                });
                draft.startup = cx.new(|cx| {
                    TextareaState::new(window, cx)
                        .rows(2)
                        .default_value(local.startup_command)
                });
                draft.shell = shell;
                draft.cwd = cx.new(|cx| {
                    InputState::new(window, cx).default_value(cwd.to_string_lossy().into_owned())
                });
            }
        }
        window.focus(&draft.name.read(cx).focus_handle(cx), cx);
        if draft.kind == ConnectionKind::Local && draft.shell == Shell::Wsl {
            self.detect_distributions(cx);
        }
    }

    fn remove_profile(&mut self, id: &str, cx: &mut Context<Self>) {
        let mut next = self.config.clone();
        next.profiles.retain(|profile| profile.id != id);
        self.update_config(next, cx);
    }

    fn close_overlay(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.close_request.take().is_some() {
            if !self.modal_visible() {
                self.activate(self.active, window, cx);
            }
            cx.notify();
            return;
        }
        if let Some((id, ..)) = self.file_dialog.take()
            && let Some(s) = self.sessions.iter().find(|s| s.id == id)
        {
            s.terminal.update(cx, |t, cx| {
                t.pending_file = None;
                cx.notify();
            });
        }
        self.import_pending = None;
        self.retry_input = None;
        self.copy_hint = None;
        if self.connection.is_some() {
            self.operation_error = None;
        }
        self.connection = None;
        self.deleting = None;
        self.tab_edit = None;
        self.about_open = false;
        self.log_draft = None;
        if let Some(d) = &mut self.editor {
            d.clear_runs()
        }
        self.history = None;
        self.tools_dialog = None;
        self.preferences = None;
        self.quick_draft = None;
        self.menu = None;
        self.activate(self.active, window, cx);
        cx.notify();
    }

    fn submit_connection(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
        save: bool,
        connect: bool,
    ) {
        let Some(draft) = self.connection.as_ref() else {
            return;
        };
        let value = |input: &Entity<InputState>| input.read(cx).value().trim().to_owned();
        let target = match draft.kind {
            ConnectionKind::Serial | ConnectionKind::Debug => {
                let port = value(&draft.port);
                value(&draft.baud)
                    .parse::<u32>()
                    .ok()
                    .filter(|baud| {
                        (50..=4_000_000).contains(baud)
                            && !port.is_empty()
                            && port.chars().count() <= 256
                            && draft.serial.validate()
                    })
                    .map(|baud| Target::Serial {
                        port,
                        baud,
                        options: {
                            let mut o = draft.serial.clone();
                            if draft.kind != ConnectionKind::Debug {
                                o.assistant = None
                            } else {
                                o.assistant.get_or_insert_default().normalize()
                            }
                            o
                        },
                    })
            }
            ConnectionKind::Local => Some(Target::Local {
                shell: draft.shell,
                cwd: value(&draft.cwd).into(),
                local: pty::LocalOptions {
                    distribution: draft.distribution.clone(),
                    history_enabled: draft.history,
                    args: draft
                        .args
                        .read(cx)
                        .value()
                        .lines()
                        .filter(|s| !s.is_empty())
                        .map(str::to_owned)
                        .collect(),
                    environment: match pty::LocalOptions::parse_env(
                        &draft.environment.read(cx).value(),
                    ) {
                        Ok(env) => env,
                        Err(e) => {
                            self.operation_error = Some(e);
                            cx.notify();
                            return;
                        }
                    },
                    startup_command: draft.startup.read(cx).value().to_string(),
                },
            }),
            ConnectionKind::Ssh => {
                let host = value(&draft.host);
                let username = value(&draft.username);
                let timeout = value(&draft.timeout).parse::<u32>().unwrap_or(0);
                let interval = value(&draft.interval).parse::<u32>().unwrap_or(0);
                let key = if draft.by_key {
                    value(&draft.key)
                } else {
                    String::new()
                };
                if !(3..=120).contains(&timeout)
                    || !(5..=300).contains(&interval)
                    || (draft.by_key && !std::path::Path::new(&key).is_file())
                {
                    self.operation_error = Some("请检查超时、KeepAlive 间隔或私钥路径".into());
                    cx.notify();
                    return;
                }
                let existing = self
                    .config
                    .profiles
                    .iter()
                    .find(|p| Some(&p.id) == draft.profile_id.as_ref())
                    .and_then(|p| match &p.target {
                        Target::Ssh {
                            host: h,
                            port,
                            username: u,
                            key: k,
                            ssh,
                        } if h == &host
                            && u == &username
                            && port.to_string() == value(&draft.ssh_port)
                            && k == std::path::Path::new(&key) =>
                        {
                            ssh.credential_id.clone()
                        }
                        _ => None,
                    });
                let secret = draft.password.read(cx).value().to_string();
                value(&draft.ssh_port)
                    .parse::<u16>()
                    .ok()
                    .filter(|port| {
                        *port > 0
                            && !host.is_empty()
                            && !username.is_empty()
                            && host.len() <= 253
                            && username.len() <= 100
                            && !host.contains(['@', ' '])
                            && !username.contains(char::is_whitespace)
                    })
                    .map(|port| Target::Ssh {
                        host,
                        port,
                        username,
                        key: key.into(),
                        ssh: pty::SshOptions {
                            timeout,
                            keep_alive: draft.keep_alive,
                            keep_alive_interval: interval,
                            encoding: draft.serial.encoding,
                            credential_id: if draft.remember && secret.is_empty() {
                                existing
                            } else {
                                None
                            },
                            secret: pty::Secret(secret),
                        },
                    })
            }
        };
        let Some(mut target) = target else {
            self.operation_error = Some("请填写有效的连接参数".into());
            cx.notify();
            return;
        };
        if let Target::Local { local, cwd, .. } = &target
            && (local.args.len() > 40
                || local.args.iter().any(|a| a.chars().count() > 2048)
                || local.environment.len() > 100
                || local.startup_command.chars().count() > 65536
                || cwd.as_os_str().len() > 4096)
        {
            self.operation_error = Some("本地终端参数超出长度或数量限制".into());
            cx.notify();
            return;
        }
        let name = value(&draft.name);
        let group = value(&draft.group);
        if name.chars().count() > 100 || group.chars().count() > 60 {
            self.operation_error = Some(crate::locale::tr("请填写有效的连接参数").into());
            cx.notify();
            return;
        }
        let name = if name.is_empty() {
            target.label().to_owned()
        } else {
            name
        };
        let live = draft.live;
        if let Some(id) = live
            && !self.can_change_port(id, cx)
        {
            self.operation_error = Some(crate::locale::tr("请先断开串口").into());
            cx.notify();
            return;
        }
        let mut saved_profile = draft.profile_id.clone();
        if save {
            let id = draft
                .profile_id
                .clone()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            saved_profile = Some(id.clone());
            let mut next = self.config.clone();
            let mut created = None;
            if next.profiles.len() >= 500 && draft.profile_id.is_none() {
                self.operation_error = Some("会话配置已达上限".into());
                cx.notify();
                return;
            }
            if let Target::Ssh { ssh, .. } = &mut target
                && draft.remember
                && !ssh.secret.0.is_empty()
            {
                match crate::credential::put(&ssh.secret.0, true) {
                    Ok(id) => {
                        created = Some(id.clone());
                        ssh.credential_id = Some(id);
                        ssh.secret = Default::default();
                    }
                    Err(e) => {
                        self.operation_error = Some(e.to_string());
                        cx.notify();
                        return;
                    }
                }
            }
            let mut stored = target.clone();
            if let Target::Ssh { ssh, .. } = &mut stored {
                ssh.secret = Default::default();
            }
            if let Some(profile) = next.profiles.iter_mut().find(|profile| profile.id == id) {
                profile.name = name.clone();
                profile.group = group;
                profile.target = stored;
            } else {
                if next.profiles.len() >= 500 {
                    self.operation_error = Some("会话配置已达上限".into());
                    cx.notify();
                    return;
                }
                next.profiles.push(Profile {
                    id,
                    name: name.clone(),
                    group,
                    target: stored,
                });
            }
            if !self.update_config(next, cx) {
                if let Some(id) = created {
                    crate::credential::remove(&id);
                }
                return;
            }
        }
        self.connection = None;
        self.menu = None;
        if let Some(id) = live {
            self.apply_port_settings(id, target, saved_profile, name, window, cx);
            if connect {
                self.toggle_connection(window, cx)
            }
            return;
        }
        if !connect {
            self.close_overlay(window, cx);
            return;
        }
        self.open_target(target, name, saved_profile, window, cx);
    }
    fn open_target(
        &mut self,
        target: Target,
        name: String,
        profile_id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Target::Local { cwd, .. } = &target
            && !cwd.as_os_str().is_empty()
        {
            let path = cwd.to_string_lossy().into_owned();
            self.change_settings(cx, |s| {
                s.recent_local_directories.retain(|p| p != &path);
                s.recent_local_directories.insert(0, path);
                s.recent_local_directories.truncate(20);
            });
        }
        let id = self.next_id;
        let name = connection_title(
            &name,
            profile_id.as_deref(),
            self.sessions
                .iter()
                .map(|s| (s.name.as_str(), s.profile_id.as_deref())),
        );
        self.add_session(None, Some(target), name, profile_id, window, cx);
        if self.active == id {
            if self.split.is_none() {
                self.save_layout(cx);
            }
            self.toggle_connection(window, cx);
        }
    }

    fn update_config(&mut self, next: Config, cx: &mut Context<Self>) -> bool {
        if !self.config_writable {
            self.operation_error = Some("配置不可写，请检查数据目录中的配置文件".into());
            cx.notify();
            return false;
        }
        if let Err(error) = next.save(&data_directory()) {
            self.operation_error = Some(error.to_string());
            cx.notify();
            return false;
        }
        self.menu_visible = next.settings.menu_bar_visible;
        if self.config.settings.command_window_height != next.settings.command_window_height {
            self.set_command_rows(next.settings.command_window_height, cx);
        }
        crate::locale::set(next.settings.ui_language);
        let logs_changed = self.config.settings.logging_enabled != next.settings.logging_enabled
            || self.config.settings.log_directory != next.settings.log_directory
            || self.config.settings.log_daily_rotation != next.settings.log_daily_rotation
            || self.config.settings.log_print_empty_lines != next.settings.log_print_empty_lines;
        if self.config.settings.keyword_rules != next.settings.keyword_rules
            || self.config.settings.terminal_theme != next.settings.terminal_theme
            || self.config.settings.theme_overrides != next.settings.theme_overrides
            || self.config.settings.custom_themes != next.settings.custom_themes
            || self.config.settings.copy_on_select != next.settings.copy_on_select
            || self.config.settings.font_family != next.settings.font_family
            || self.config.settings.font_size != next.settings.font_size
            || self.config.settings.scrollback_lines != next.settings.scrollback_lines
        {
            for session in &self.sessions {
                session.terminal.update(cx, |terminal, cx| {
                    terminal.configure(&next.settings, cx);
                });
            }
        }
        for previous in &self.config.profiles {
            if let Target::Ssh{ssh,..}=&previous.target && let Some(id)=&ssh.credential_id &&
                !next.profiles.iter().any(|p|matches!(&p.target,Target::Ssh{ssh,..} if ssh.credential_id.as_ref()==Some(id))){
                    crate::credential::remove(id);
            }
        }
        self.config = next;
        self.operation_error = None;
        if logs_changed {
            for session in &mut self.sessions {
                Self::reset_logger(session, &self.config.settings, &mut self.operation_error);
            }
        }
        cx.notify();
        true
    }

    fn refresh_ports(&mut self) {
        match serial::available_ports() {
            Ok(ports) => {
                self.ports = ports;
                self.scan_error = None;
            }
            Err(error) => self.scan_error = Some(error.to_string()),
        }
    }

    fn apply(&mut self, id: usize, event: Event, cx: &mut Context<Self>) {
        if let Some(session) = self.sessions.iter_mut().find(|session| session.id == id) {
            if matches!(&event, Event::Disconnected | Event::Failed(_))
                && self.file_dialog.as_ref().is_some_and(|f| f.0 == id)
            {
                self.file_dialog = None;
            }
            if let Some(d) = &mut session.desk
                && matches!(event, Event::Disconnected | Event::Failed(_))
            {
                d.disconnected(matches!(event, Event::Failed(_)));
            }
            let prior = &session.status;
            let notice = match &event {
                Event::Connected if session.has_connected && *prior != Status::Connected => {
                    Some((32, "已重新建立连接。"))
                }
                Event::Disconnected | Event::Failed(_)
                    if matches!(prior, Status::Connected | Status::Disconnecting) =>
                {
                    Some((
                        31,
                        if matches!(session.target, Some(Target::Local { .. })) {
                            "本地命令行已退出，按回车键重新启动。"
                        } else {
                            "当前会话已经断开，按回车键重新连接。"
                        },
                    ))
                }
                Event::Failed(_)
                    if matches!(
                        session.target,
                        Some(Target::Ssh { .. } | Target::Serial { .. })
                    ) =>
                {
                    None
                }
                Event::Failed(_) => Some((31, "连接失败，按回车键重新连接。")),
                _ => None,
            };
            match event {
                Event::Local(dir, entry) => {
                    session.current_dir = Some(dir);
                    if self.config.settings.local_history_enabled
                        && let Some(entry) = entry
                        && let Err(e) = crate::integration::record(
                            &data_directory(),
                            entry,
                            self.config.settings.local_history_limit,
                        )
                    {
                        self.operation_error = Some(e.to_string());
                    }
                    cx.notify();
                    return;
                }
                Event::CursorPosition(reply) => {
                    let _ = reply.try_send(session.terminal.read(cx).cursor_position());
                    return;
                }
                Event::Offer(offer) => {
                    if session.terminal.read(cx).busy() {
                        return;
                    }
                    session.terminal.update(cx, |t, cx| {
                        t.z_cancel = Some(offer.cancel.clone());
                        cx.notify()
                    });
                    let folder =
                        std::path::PathBuf::from(&self.config.settings.zmodem_download_directory);
                    if !offer.upload && folder.is_absolute() && folder.is_dir() {
                        let _ = offer.response.try_send(vec![folder]);
                        return;
                    }
                    let picker = cx.prompt_for_paths(gpui_kit::PathPromptOptions {
                        files: offer.upload,
                        directories: !offer.upload,
                        multiple: offer.upload,
                        prompt: Some(if offer.upload {
                            "ZMODEM 上传".into()
                        } else {
                            "ZMODEM 下载目录".into()
                        }),
                    });
                    cx.spawn(async move |_, _| {
                        let paths = picker
                            .await
                            .ok()
                            .and_then(|r| r.ok())
                            .flatten()
                            .unwrap_or_default();
                        let _ = offer.response.try_send(paths);
                    })
                    .detach();
                    return;
                }
                Event::Transfer(mut p) => {
                    if let Some(stats) = &mut p.serial {
                        stats.port = match &session.target {
                            Some(Target::Serial { port, .. }) => port.clone(),
                            _ if session.name.is_empty() => format!("SIM{}", session.id),
                            _ => session.name.clone(),
                        };
                    }
                    session.terminal.update(cx, |t, cx| t.progress(p, cx));
                    return;
                }
                Event::Wire(tx, bytes, at, now) => {
                    let pump = tx.is_some() && session.can_debug_send(cx);
                    if let Some(d) = &mut session.desk {
                        d.wire(tx, &bytes, at, now);
                        if pump {
                            d.pump(&session.commands);
                        }
                    }
                    return;
                }
                Event::Read(bytes) => {
                    if !bytes.is_empty() && matches!(session.target, Some(Target::Serial { .. })) {
                        session.control.last_received = Some(chrono::Utc::now().timestamp_millis());
                    }
                    // SSH trust and password prompts need keyboard input before the session is available to automation.
                    if session.status == Status::Connecting
                        && matches!(session.target, Some(Target::Ssh { .. }))
                    {
                        session.terminal.update(cx, |t, _| t.connected(true));
                    }

                    if !session.unread
                        && !bytes.is_empty()
                        && !session_visible(self.active, self.split.as_ref(), id)
                    {
                        session.unread = true;
                        cx.notify();
                    }
                    if self.server.is_some() {
                        session.control.output.append(&bytes, 2 * 1024 * 1024)
                    }
                    if let Some(job) = &session.job
                        && job.input.try_send(bytes.clone()).is_err()
                    {
                        let _ = job.stop.try_send(());
                        self.operation_error = Some("脚本输出读取过慢，已停止".into());
                    }
                    if let Some(logger) = &session.logger
                        && let Err(error) = logger.push(&bytes)
                    {
                        self.operation_error = Some(error);
                        cx.notify();
                    }
                    if let Some(sim) = session.simulated.as_mut() {
                        sim.observe(&bytes);
                    }
                    if session.desk.as_ref().is_some_and(|d| d.visible) {
                        return;
                    }
                    if session.paused {
                        if session.pending.append(&bytes) {
                            self.operation_error = Some(
                                "暂停期间输出超过 8 MB，较早的屏幕内容已丢弃，文本日志不受影响。"
                                    .into(),
                            );
                            cx.notify();
                        }
                    } else {
                        Self::display_bytes(session, bytes, cx);
                    }
                    return;
                }
                Event::Echo(bytes) => {
                    Self::display_bytes(session, bytes, cx);
                    return;
                }
                Event::Notice(message) => {
                    self.operation_error = Some(message);
                    cx.notify();
                    return;
                }
                Event::Connected => {
                    session.has_connected = true;
                    session.status = Status::Connected
                }
                Event::Disconnected => session.status = Status::Idle,
                Event::Failed(error) => {
                    let message = if matches!(session.target, Some(Target::Ssh { .. })) {
                        let lower = error.to_lowercase();
                        if lower.contains("authentication failed") {
                            crate::locale::tr("SSH 认证失败，请检查用户名、密码或私钥").to_owned()
                        } else if lower.contains("10061") || lower.contains("refused") {
                            crate::locale::tr("目标拒绝连接，请检查地址、端口和 SSH 服务")
                                .to_owned()
                        } else if lower.contains("timeout") || lower.contains("10060") {
                            crate::locale::tr("连接超时，请检查地址、端口和网络").to_owned()
                        } else {
                            error
                        }
                    } else {
                        error
                    };
                    session.status = Status::Failed(message)
                }
            }
            let pending = session.control.reconnect.take();
            session.control.reset();
            session.control.last_received = None;
            if let Some(reply) = pending {
                let response = match &session.status {
                    Status::Connected => session.serial_status(),
                    Status::Failed(e) => Err(format!("RECONNECT_FAILED: {e}")),
                    _ => Err("RECONNECT_FAILED: 连接已取消".into()),
                };
                let _ = reply.try_send(response);
            }
            session.job = None;
            Self::resume_display(session, cx);
            session.serial_line_start = true;
            Self::reset_logger(session, &self.config.settings, &mut self.operation_error);
            session.terminal.update(cx, |terminal, cx| {
                terminal.connected(session.status == Status::Connected);
                if session.target.is_none()
                    && id == 1
                    && session.status == Status::Connected
                    && std::env::var_os("SHELLXU_GPUI_BACKGROUND_TEST").is_some()
                    && let Some(path) = std::env::var_os("SHELLXU_SIMULATED_DROP")
                {
                    terminal.offer_file(&[path.into()], cx);
                }
                if let Status::Failed(error) = &session.status
                    && !matches!(
                        session.target,
                        Some(Target::Ssh { .. } | Target::Serial { .. })
                    )
                {
                    terminal.connection_notice(31, error);
                }
                if let Some((color, text)) = notice {
                    terminal.connection_notice(color, crate::locale::tr(text));
                }
                cx.notify();
            });
            cx.notify();
        }
    }

    fn reset_logger(
        session: &mut Session,
        settings: &crate::config::Settings,
        error: &mut Option<String>,
    ) {
        session.logger = None;
        if settings.logging_enabled
            && session.status == Status::Connected
            && session.simulated.is_none()
        {
            match Logger::start(&session.name, settings) {
                Ok(logger) => session.logger = Some(logger),
                Err(problem) => *error = Some(problem.to_string()),
            }
        }
    }

    fn toggle_connection(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(session) = self
            .sessions
            .iter_mut()
            .find(|session| session.id == self.active)
        else {
            return;
        };
        if session.simulated.is_some() {
            return;
        }
        let request = match session.status {
            Status::Connecting | Status::Disconnecting => return,
            Status::Connected => Command::Disconnect,
            Status::Idle | Status::Failed(_) => match session.target.as_ref() {
                Some(Target::Serial {
                    port,
                    baud,
                    options,
                }) => Command::Connect(Port {
                    name: port.clone(),
                    baud: *baud,
                    options: options.clone(),
                }),
                Some(_) => Command::Start,
                None => return,
            },
        };
        let mut request = request;
        if let Command::Connect(p) = &mut request {
            p.options.assistant = session
                .desk
                .as_ref()
                .filter(|d| d.visible)
                .map(|d| d.cfg.clone());
        }
        let next = if matches!(request, Command::Disconnect) {
            Status::Disconnecting
        } else {
            Status::Connecting
        };
        if session.commands.try_send(request).is_err() {
            self.operation_error = Some("无法向会话发送请求".into());
            cx.notify();
            return;
        }
        if let Some(d) = &mut session.desk {
            d.stop();
        }
        session.control.reset();
        session.job = None;
        session.status = next;
        self.menu = None;
        self.operation_error = None;
        session.terminal.update(cx, |terminal, cx| {
            terminal.connected(false);
            cx.notify();
        });
        let focus = if let Some(d) = session.desk.as_ref().filter(|d| d.visible) {
            d.input.read(cx).focus_handle(cx)
        } else {
            session.terminal.read(cx).focus_handle()
        };
        window.focus(&focus, cx);
        cx.notify();
    }

    fn resume_display(session: &mut Session, cx: &mut Context<Self>) {
        session.paused = false;
        let pending = std::mem::take(&mut session.pending);
        if !pending.bytes.is_empty() {
            Self::display_bytes(session, pending.bytes.into(), cx);
        }
    }

    fn display_bytes(session: &mut Session, bytes: Vec<u8>, cx: &mut Context<Self>) {
        let bytes = match session.target.as_ref() {
            Some(Target::Serial { options, .. }) => serial::show_timestamps(
                bytes,
                options.timestamp,
                &mut session.serial_line_start,
                chrono::Local::now(),
            ),
            _ => bytes,
        };
        session.terminal.update(cx, |terminal, cx| {
            terminal.update_bytes(&bytes);
            cx.notify();
        });
    }

    fn serial_break(&mut self, cx: &mut Context<Self>) {
        if let Some(session) = self.sessions.iter().find(|session| {
            session.id == self.active
                && session.status == Status::Connected
                && matches!(session.target, Some(Target::Serial { .. }))
        }) && !session.terminal.read(cx).busy()
            && session.commands.try_send(Command::Break).is_err()
        {
            self.operation_error = Some(crate::locale::tr("无法向会话发送请求").into());
            cx.notify();
        }
    }

    fn checkbox_mark(on: bool) -> gpui_kit::Div {
        let panel = crate::themes::color(0x34352d);
        let light = crate::themes::ratio(panel, 0) > crate::themes::ratio(panel, 0xffffff);
        let fill = if on {
            0x5bd7b8
        } else if light {
            0xffffff
        } else {
            0x3b3b3b
        };
        let edge = if on && crate::themes::ratio(fill, panel) >= 3. {
            fill
        } else if light {
            0x353535
        } else {
            0x919191
        };
        div()
            .size(px(15.))
            .flex_none()
            .rounded(px(2.))
            .border_1()
            .border_color(gpui_kit::rgb(edge))
            .bg(gpui_kit::rgb(fill))
            .flex()
            .items_center()
            .justify_center()
            .children(on.then(|| crate::icons::icon("BoxTick", 13., 0x16382f)))
    }

    fn checkbox_label(label: &'static str, on: bool) -> gpui_kit::Div {
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .text_size(px(11.))
            .text_color(crate::themes::rgb(0xc7c9bb))
            .child(Self::checkbox_mark(on))
            .child(crate::locale::tr(label))
    }

    fn select_arrow() -> gpui_kit::Div {
        div()
            .flex_none()
            .w(px(16.))
            .flex()
            .justify_center()
            .items_center()
            .child(crate::icons::icon("ChevronDown", 16., 0xc7c9bb))
    }

    fn dialog_close(id: &'static str) -> gpui_kit::Stateful<gpui_kit::Div> {
        div()
            .id(id)
            .size(px(28.))
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .cursor_pointer()
            .hover(|s| s.bg(crate::themes::rgb(0x424439)))
            .child(crate::icons::icon("X", 18., 0xc7c9bb))
    }

    fn button(
        id: &'static str,
        label: impl Into<SharedString>,
    ) -> gpui_kit::Stateful<gpui_kit::Div> {
        div()
            .id(id)
            .px_3()
            .py_1()
            .rounded(px(4.))
            .bg(crate::themes::rgb(0x34352d))
            .border_1()
            .border_color(crate::themes::rgb(0x55564b))
            .hover(|s| s.bg(crate::themes::rgb(0x424439)))
            .cursor_pointer()
            .child(label.into())
    }
}

pub(crate) fn data_directory() -> std::path::PathBuf {
    std::env::var_os("SHELLXU_GPUI_DATA_DIR")
        .map(Into::into)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(|dir| dir.join("ShellXuData")))
                .unwrap_or_else(|| std::path::PathBuf::from("ShellXuData"))
        })
}
