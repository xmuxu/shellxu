use super::*;
use crate::{
    debug_wire::{self as wire, History, Preset, Recorder, Row, Settings},
    locale::tr,
    serial::Encoding,
    themes::{color, readable, rgb},
};
use gpui_kit::component::Sizable;
use gpui_kit::{
    ClickEvent, Div, ListAlignment, ListState, StatefulInteractiveElement,
    component::input::{Input, Textarea},
    prelude::FluentBuilder,
};
use gpui_kit::{FollowMode, IntoElement};
use std::{
    fs::File,
    io::{BufReader, Read},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

const BG: u32 = 0x272822;
const PANEL: u32 = 0x22231e;
const LINE: u32 = 0x55564b;
const SURFACE: u32 = 0x34352d;
const FG: u32 = 0xfdfff1;
const MUTED: u32 = 0xc7c9bb;
const RX: u32 = 0x68ddbd;
const TX: u32 = 0xeaca79;
fn ink(c: u32, b: u32) -> gpui_kit::Rgba {
    gpui_kit::rgb(readable(color(c), color(b)))
}

struct Plan {
    cancel: Arc<AtomicBool>,
    frames: Vec<Preset>,
    file: Option<BufReader<File>>,
    size: u64,
    sent: u64,
    index: usize,
    offset: usize,
    chunk: usize,
    interval: Option<Duration>,
    next: Instant,
    waiting: bool,
}
impl Drop for Plan {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release)
    }
}
impl Plan {
    fn new(frames: Vec<Preset>, interval: Option<Duration>) -> Self {
        Self {
            cancel: Arc::new(AtomicBool::new(false)),
            frames,
            file: None,
            size: 0,
            sent: 0,
            index: 0,
            offset: 0,
            chunk: 1024,
            interval,
            next: Instant::now(),
            waiting: false,
        }
    }
    // Bound each write to about 100 ms on slow ports, allowing cancellation and RX between chunks.
    fn at_baud(mut self, baud: u32) -> Self {
        self.chunk = (baud as usize / 120).clamp(1, 1024);
        self
    }
    fn push(&mut self, tx: &Sender<Command>) -> Result<bool, String> {
        if self.waiting
            || self.offset == 0 && self.index < self.frames.len() && Instant::now() < self.next
        {
            return Ok(true);
        }
        let bytes = if let Some(f) = &mut self.file {
            if self.sent >= self.size {
                return Ok(false);
            }
            let mut b = vec![0; (self.size - self.sent).min(self.chunk as u64) as usize];
            let n = f.read(&mut b).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof).to_string());
            }
            b.truncate(n);
            b
        } else {
            let Some(frame) = self.frames.get(self.index) else {
                return Ok(false);
            };
            if self.offset == 0 {
                self.next = Instant::now() + self.interval.unwrap_or_default()
            }
            let end = (self.offset + self.chunk).min(frame.data.len());
            let chunk = frame.data[self.offset..end].to_vec();
            self.offset = end;
            if end == frame.data.len() {
                self.offset = 0;
                self.index += 1;
                if self.interval.is_some() && self.index == self.frames.len() {
                    self.index = 0
                }
            }
            chunk
        };
        tx.try_send(Command::Packet(bytes, self.cancel.clone()))
            .map_err(|_| tr("发送队列不可用").to_owned())?;
        self.waiting = true;
        Ok(true)
    }
}

struct EditDraft {
    index: usize,
    format: wire::PacketFormat,
    input: String,
    name: String,
}
pub(super) struct Desk {
    preset_menu: Option<usize>,
    editing: Option<EditDraft>,
    pub visible: bool,
    pub cfg: Settings,
    h: History,
    scroll: ListState,
    send_anchors: [HintAnchor; 2],
    settings_hint: Option<Instant>,
    dropdown: Option<&'static str>,
    filter: usize,
    paused: bool,
    history_view: Option<VecDeque<Row>>,
    pub input: Entity<TextareaState>,
    interval: Entity<InputState>,
    name: Entity<InputState>,
    search: Entity<InputState>,
    frame_value: Entity<InputState>,
    query: wire::Search,
    plan: Option<Plan>,
    rec: Option<Recorder>,
    finish: Option<flume::Receiver<std::io::Result<()>>>,
    msg: String,
    errors: u64,
    rate: [u64; 2],
    prev: [u64; 2],
    since: Instant,
    show_opts: bool,
    preset_page: usize,
    _clock: Task<()>,
}
use std::collections::VecDeque;
impl Drop for Desk {
    fn drop(&mut self) {
        self.stop();
        self.finish_record();
        if let Some(done) = self.finish.take() {
            let _ = done.recv_timeout(Duration::from_secs(2));
        }
    }
}
impl Desk {
    pub(super) fn new(
        id: usize,
        mut cfg: Settings,
        w: &mut Window,
        cx: &mut Context<Workspace>,
    ) -> Self {
        cfg.normalize();
        let input = cx.new(|cx| TextareaState::new(w, cx).rows(3));
        cx.subscribe(&input, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();
        let interval = cx.new(|cx| InputState::new(w, cx).default_value(cfg.interval.to_string()));
        let name = cx.new(|cx| InputState::new(w, cx).placeholder(tr("指令名称")));
        let search = cx.new(|cx| InputState::new(w, cx).placeholder(tr("搜索文本或 HEX")));
        cx.subscribe(&search, move |v, field, event: &InputEvent, cx| {
            if matches!(event, InputEvent::PressEnter { .. })
                && let Some(d) = v
                    .sessions
                    .iter_mut()
                    .find(|s| s.id == id)
                    .and_then(|s| s.desk.as_mut())
            {
                d.query = wire::Search::new(&field.read(cx).value());
                cx.notify();
            }
        })
        .detach();
        let frame_value = cx.new(|cx| {
            InputState::new(w, cx).default_value(if cfg.framing == 2 {
                cfg.width.to_string()
            } else {
                cfg.gap.to_string()
            })
        });
        let clock = cx.spawn(async move |v: WeakEntity<Workspace>, cx: &mut AsyncApp| {
            loop {
                let Ok(ms) = v.update(cx, |v, cx| {
                    let Some(s) = v.sessions.iter_mut().find(|s| s.id == id) else {
                        return 0;
                    };
                    let can = s.can_debug_send(cx);
                    let Some(d) = &mut s.desk else { return 0 };
                    if !can && d.plan.is_some() {
                        d.stop()
                    }
                    let mut redraw = d.pump(&s.commands);
                    if d.scroll.is_following_tail() && !d.paused && d.history_view.take().is_some()
                    {
                        d.scroll.reset(0);
                        redraw = true;
                    }
                    if d.settings_hint
                        .is_some_and(|t| t <= Instant::now() || s.status != Status::Connected)
                    {
                        d.settings_hint = None;
                        redraw = true
                    }
                    if d.rec.as_ref().is_some_and(|r| r.done.len() > 0) {
                        d.finish_record()
                    }
                    if let Some(r) = &d.finish
                        && let Ok(result) = r.try_recv()
                    {
                        d.finish = None;
                        d.msg = match result {
                            Ok(()) => tr("原始数据已保存").into(),
                            Err(e) => e.to_string(),
                        };
                        redraw = true
                    }
                    if d.since.elapsed().as_secs_f64() >= 1. {
                        let rate = std::array::from_fn(|i| {
                            ((d.h.count[i] - d.prev[i]) as f64 / d.since.elapsed().as_secs_f64())
                                as u64
                        });
                        redraw |= rate != d.rate;
                        d.rate = rate;
                        d.prev = d.h.count;
                        d.since = Instant::now();
                    }
                    if d.visible
                        && session_visible(v.active, v.split.as_ref(), id)
                        && (redraw || d.h.dirty && d.history_view.is_none())
                    {
                        d.h.dirty = false;
                        v.pending_paint.get_or_insert_with(Instant::now);
                        cx.notify()
                    }
                    if let Some(p) = &d.plan {
                        if p.waiting {
                            return 10;
                        }
                        return p
                            .next
                            .saturating_duration_since(Instant::now())
                            .as_millis()
                            .clamp(1, 40) as u64;
                    }
                    if d.visible { 40 } else { 400 }
                }) else {
                    break;
                };
                if ms == 0 {
                    break;
                }
                cx.background_executor()
                    .timer(Duration::from_millis(ms))
                    .await;
            }
        });
        Self {
            visible: true,
            cfg,
            h: Default::default(),
            scroll: {
                let list = ListState::new(0, ListAlignment::Top, px(240.));
                list.set_follow_mode(FollowMode::Tail);
                list
            },
            send_anchors: Default::default(),
            settings_hint: None,
            dropdown: None,
            filter: 0,
            paused: false,
            history_view: None,
            input,
            interval,
            name,
            search,
            frame_value,
            query: Default::default(),
            plan: None,
            rec: None,
            finish: None,
            msg: String::new(),
            errors: 0,
            rate: [0; 2],
            prev: [0; 2],
            since: Instant::now(),
            show_opts: false,
            preset_page: 0,
            preset_menu: None,
            editing: None,
            _clock: clock,
        }
    }
    pub(super) fn pump(&mut self, tx: &Sender<Command>) -> bool {
        let Some(p) = &mut self.plan else {
            return false;
        };
        match p.push(tx) {
            Ok(true) => return false,
            Ok(false) => self.msg = tr("发送完成").into(),
            Err(e) => {
                self.msg = e;
                self.errors += 1
            }
        }
        self.stop();
        true
    }
    pub fn busy(&self) -> bool {
        self.plan.is_some()
    }
    pub fn stop(&mut self) {
        self.plan = None;
    }
    pub fn disconnected(&mut self, failed: bool) {
        self.stop();
        self.finish_record();
        self.h.boundary();
        self.errors += failed as u64;
    }
    fn finish_record(&mut self) {
        if let Some(rec) = self.rec.take() {
            self.finish = Some(rec.done)
        }
    }
    pub fn wire(&mut self, token: Option<Arc<AtomicBool>>, data: &[u8], at: i64, now: Instant) {
        let tx = token.is_some();
        if let Some(token) = token
            && let Some(plan) = &mut self.plan
            && Arc::ptr_eq(&token, &plan.cancel)
        {
            plan.waiting = false;
            plan.sent += data.len() as u64
        } else if !tx
            && let Some(r) = &self.rec
            && r.tx.try_send(data.to_vec()).is_err()
        {
            self.rec = None;
            self.errors += 1;
            self.msg = tr("写入滞后，已停止录制").into()
        }
        // Pin a bounded view before the live ring evicts or extends a row.
        if !self.scroll.is_following_tail()
            && self.history_view.is_none()
            && !self.h.rows.is_empty()
        {
            self.history_view = Some(self.h.rows.clone());
        }
        self.h.append(tx, data, at, now, &self.cfg)
    }
    fn interval(&self, cx: &Context<Workspace>) -> Option<u64> {
        self.interval
            .read(cx)
            .value()
            .trim()
            .parse()
            .ok()
            .filter(|n| (10..=3600000).contains(n))
    }
    fn rows(&self) -> &VecDeque<Row> {
        self.history_view.as_ref().unwrap_or(&self.h.rows)
    }
    fn finish_edit(&mut self, w: &mut Window, cx: &mut Context<Workspace>) {
        if let Some(old) = self.editing.take() {
            old.format.apply(&mut self.cfg);
            self.name.update(cx, |s, cx| s.set_value(old.name, w, cx));
            self.input.update(cx, |s, cx| s.set_value(old.input, w, cx));
        }
    }
    fn load(&mut self, b: &[u8], w: &mut Window, cx: &mut Context<Workspace>) {
        self.cfg.hex = true;
        self.cfg.ending = 0;
        self.cfg.crc = false;
        self.input
            .update(cx, |s, cx| s.set_value(wire::hex(b), w, cx));
    }
}
impl Session {
    pub(super) fn debug_busy(&self) -> bool {
        self.desk.as_ref().is_some_and(Desk::busy)
    }
    pub(super) fn can_debug_send(&self, cx: &Context<Workspace>) -> bool {
        self.status == Status::Connected
            && self.control.lease.is_none()
            && self.job.is_none()
            && !self.terminal.read(cx).busy()
    }
    fn encoding(&self) -> Encoding {
        match &self.target {
            Some(Target::Serial { options, .. }) => options.encoding,
            _ => Encoding::Utf8,
        }
    }
}
impl Workspace {
    pub(super) fn debug_visible(&self, id: usize) -> bool {
        self.sessions
            .iter()
            .any(|s| s.id == id && s.desk.as_ref().is_some_and(|d| d.visible))
    }
    pub(super) fn can_change_port(&self, id: usize, cx: &Context<Self>) -> bool {
        self.sessions.iter().any(|s| {
            s.id == id
                && matches!(s.status, Status::Idle | Status::Failed(_))
                && !s.terminal.read(cx).busy()
                && s.control.lease.is_none()
                && s.job.is_none()
        })
    }
    pub(super) fn apply_port_settings(
        &mut self,
        id: usize,
        target: Target,
        profile: Option<String>,
        name: String,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if let Some(s) = self.sessions.iter_mut().find(|s| s.id == id)
            && let Target::Serial { options, .. } = &target
        {
            let mut desk = Desk::new(id, options.assistant.clone().unwrap_or_default(), w, cx);
            if let Some(mut old) = s.desk.take() {
                desk.h = std::mem::take(&mut old.h);
                desk.input = old.input.clone();
            }
            s.desk = Some(desk);
            s.name = name;
            s.profile_id = profile;
            s.target = Some(target);
            self.active = id;
        }
        cx.notify()
    }
    fn persist_debug(&mut self, id: usize, cx: &mut Context<Self>) {
        let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) else {
            return;
        };
        let Some(d) = &s.desk else { return };
        if d.editing.is_some() {
            return;
        }
        if let Some(Target::Serial { options, .. }) = &mut s.target {
            options.assistant = Some(d.cfg.clone())
        }
        let mut next = self.config.clone();
        if let Some(p) = next
            .profiles
            .iter_mut()
            .find(|p| Some(&p.id) == s.profile_id.as_ref())
            && let Target::Serial { options, .. } = &mut p.target
        {
            options.assistant = Some(d.cfg.clone());
            self.update_config(next, cx);
        }
    }
    pub(super) fn debug_action(
        &mut self,
        id: usize,
        key: &str,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) else {
            return;
        };
        let Some(Target::Serial { options, .. }) = &s.target else {
            return;
        };
        let enc = options.encoding;
        let baud = match s.target.as_ref() {
            Some(Target::Serial { baud, .. }) => *baud,
            _ => return,
        };
        if key == "view" {
            if s.control.lease.is_some() || s.terminal.read(cx).busy() || s.job.is_some() {
                self.show_toast(tr("会话正在使用中"), 2, cx);
                return;
            }
            let visible = !s.desk.as_ref().is_some_and(|d| d.visible);
            if s.commands.try_send(Command::Monitor(visible)).is_err() {
                return;
            }
            let d = s.desk.get_or_insert_with(|| {
                Desk::new(id, options.assistant.clone().unwrap_or_default(), w, cx)
            });
            d.visible = visible;
            d.stop();
            d.finish_record();
            d.h.boundary();
            if !visible {
                w.focus(&s.terminal.read(cx).focus_handle(), cx)
            } else {
                w.focus(&d.input.read(cx).focus_handle(cx), cx)
            }
            cx.notify();
            return;
        }
        if key == "connect" {
            self.active = id;
            self.toggle_connection(w, cx);
            return;
        }
        if key == "settings" {
            let profile = Profile {
                id: s.profile_id.clone().unwrap_or_default(),
                name: s.name.clone(),
                target: s.target.clone().unwrap(),
                group: self
                    .config
                    .profiles
                    .iter()
                    .find(|p| Some(&p.id) == s.profile_id.as_ref())
                    .map(|p| p.group.clone())
                    .unwrap_or_default(),
            };
            let saved = s.profile_id.clone();
            if !self.can_change_port(id, cx) {
                if let Some(d) = self
                    .sessions
                    .iter_mut()
                    .find(|s| s.id == id)
                    .and_then(|s| s.desk.as_mut())
                {
                    d.settings_hint = Some(Instant::now() + Duration::from_secs(4));
                    cx.notify()
                }
                return;
            }
            self.edit_profile(profile, w, cx);
            if let Some(d) = &mut self.connection {
                d.live = Some(id);
                d.debug_only = true;
                d.profile_id = saved;
                d.kind = ConnectionKind::Debug;
                d.serial.assistant = self
                    .sessions
                    .iter()
                    .find(|s| s.id == id)
                    .and_then(|s| s.desk.as_ref())
                    .map(|d| d.cfg.clone())
            }
            return;
        }
        let can = s.can_debug_send(cx);
        let Some(d) = s.desk.as_mut() else { return };
        d.msg.clear();
        d.preset_menu = None;
        cx.notify();
        let mut save = false;
        if d.editing.is_some() && matches!(key, "send" | "cycle" | "repeat" | "file") {
            return;
        }
        match key {
            "cancel-edit" => {
                d.finish_edit(w, cx);
                save = true
            }
            "text" | "hex" | "both" => {
                d.cfg.view = if key == "text" {
                    0
                } else if key == "hex" {
                    1
                } else {
                    2
                };
                save = true
            }
            "filter" | "ending" => {
                d.dropdown = match key {
                    "filter" => Some("filter"),
                    _ => Some("ending"),
                };
            }
            "all" | "rx" | "tx" => {
                d.filter = match key {
                    "rx" => 1,
                    "tx" => 2,
                    _ => 0,
                };
                d.dropdown = None;
            }
            "stamp" => {
                d.cfg.stamp = !d.cfg.stamp;
                save = true
            }
            "follow" => d.scroll.set_follow_mode(if d.scroll.is_following_tail() {
                FollowMode::Normal
            } else {
                FollowMode::Tail
            }),
            "pause" => {
                d.paused = !d.paused;
                if d.paused {
                    d.history_view.get_or_insert_with(|| d.h.rows.clone());
                } else {
                    d.history_view = None;
                    d.scroll.reset(0);
                    d.scroll.set_follow_mode(FollowMode::Tail);
                }
            }
            "clear" => {
                d.paused = false;
                d.history_view = None;
                d.scroll.reset(0);
                d.scroll.set_follow_mode(FollowMode::Tail);
                d.h.clear()
            }
            "zero" => {
                d.h.count = [0; 2];
                d.prev = [0; 2];
                d.since = Instant::now();
                d.errors = 0;
                d.rate = [0; 2]
            }
            "mode" | "ascii" => {
                let hex = key == "mode";
                if d.cfg.hex != hex {
                    let val = d.input.read(cx).value().to_string();
                    if !val.is_empty() {
                        let raw = Settings {
                            hex: d.cfg.hex,
                            ending: 0,
                            ..Default::default()
                        };
                        let Ok(data) = wire::packet(&val, &raw, enc) else {
                            d.msg = tr("请先检查发送内容").into();
                            return;
                        };
                        let val = if hex {
                            wire::hex(&data)
                        } else {
                            let txt = wire::text(&data, enc);
                            if wire::packet(
                                &txt,
                                &Settings {
                                    hex: false,
                                    ending: 0,
                                    ..Default::default()
                                },
                                enc,
                            )
                            .ok()
                                != Some(data)
                            {
                                d.msg = tr("无法无损转换为文本").into();
                                return;
                            }
                            txt
                        };
                        d.input.update(cx, |s, cx| s.set_value(val, w, cx));
                    }
                    d.cfg.hex = hex;
                    save = true
                }
            }
            "none" | "cr" | "lf" | "crlf" => {
                d.dropdown = None;
                d.cfg.ending = match key {
                    "cr" => 1,
                    "lf" => 2,
                    "crlf" => 3,
                    _ => 0,
                };
                save = true
            }
            "crc" => {
                d.cfg.crc = !d.cfg.crc;
                save = true
            }
            "stop" => {
                d.stop();
                d.msg = tr("已停止").into()
            }
            "opts" => d.show_opts = !d.show_opts,
            "find" => {
                d.show_opts = true;
                w.focus(&d.search.read(cx).focus_handle(cx), cx)
            }
            "search" => d.query = wire::Search::new(&d.search.read(cx).value()),
            "frame" => {
                d.cfg.framing = (d.cfg.framing + 1) % 3;
                d.h.boundary();
                let n = if d.cfg.framing == 2 {
                    d.cfg.width as u64
                } else {
                    d.cfg.gap
                };
                d.frame_value
                    .update(cx, |s, cx| s.set_value(n.to_string(), w, cx));
                save = true
            }
            "apply" => {
                let Ok(n) = d.frame_value.read(cx).value().parse::<usize>() else {
                    d.msg = tr("参数无效").into();
                    return;
                };
                if d.cfg.framing == 2 {
                    d.cfg.width = n.clamp(1, 4096)
                } else {
                    d.cfg.gap = n.clamp(1, 60000) as u64
                }
                d.h.boundary();
                save = true
            }
            "send" | "repeat" | "cycle" | "add" => {
                if d.busy() {
                    return;
                }
                if key != "add" && !can {
                    d.msg = tr("会话未连接或正在使用中").into();
                    return;
                }
                let Some(delay) = (if matches!(key, "repeat" | "cycle") {
                    d.interval(cx)
                } else {
                    Some(d.cfg.interval)
                }) else {
                    d.msg = tr("间隔范围 10–3600000 ms").into();
                    return;
                };
                let frames = if key == "cycle" {
                    if d.cfg.presets.is_empty() {
                        d.msg = tr("请先保存指令").into();
                        return;
                    }
                    d.cfg.presets.clone()
                } else {
                    let data = match wire::packet(&d.input.read(cx).value(), &d.cfg, enc) {
                        Ok(b) => b,
                        Err(e) => {
                            d.msg = tr(e).into();
                            return;
                        }
                    };
                    let mut name = d.name.read(cx).value().trim().to_string();
                    if name.is_empty() {
                        name = format!("{} {}", tr("指令"), d.cfg.presets.len() + 1)
                    }
                    vec![Preset {
                        name,
                        data,
                        format: Some(wire::PacketFormat::from_settings(&d.cfg)),
                    }]
                };
                if key == "add" {
                    if d.editing.is_none() && d.cfg.presets.len() >= 64
                        || frames[0].name.len() > 160
                    {
                        d.msg = tr("指令数量或名称超限").into();
                        return;
                    }
                    if let Some(edit) = &d.editing {
                        d.cfg.presets[edit.index] = frames.into_iter().next().unwrap();
                        d.finish_edit(w, cx);
                    } else {
                        d.cfg.presets.extend(frames);
                        d.preset_page = (d.cfg.presets.len() - 1) / 3;
                        d.name.update(cx, |s, cx| s.set_value("", w, cx));
                    }
                    save = true;
                } else {
                    d.plan = Some(
                        Plan::new(
                            frames,
                            (key != "send").then_some(Duration::from_millis(delay)),
                        )
                        .at_baud(baud),
                    );
                    d.pump(&s.commands);
                    if d.cfg.interval != delay {
                        d.cfg.interval = delay;
                        save = true
                    }
                }
            }
            "savebin" if d.rec.is_some() => d.finish_record(),
            "savebin" | "export" | "file" => {
                self.debug_path(id, key.to_owned(), w, cx);
                return;
            }
            "page" => {
                d.preset_page = if (d.preset_page + 1) * 3 >= d.cfg.presets.len() {
                    0
                } else {
                    d.preset_page + 1
                }
            }
            _ => {
                if let Some(i) = key.get(1..).and_then(|s| s.parse::<usize>().ok())
                    && let Some(p) = d.cfg.presets.get(i).cloned()
                {
                    if d.editing.is_some() || d.busy() {
                        return;
                    }
                    if key.starts_with('e') {
                        d.editing = Some(EditDraft {
                            index: i,
                            format: wire::PacketFormat::from_settings(&d.cfg),
                            input: d.input.read(cx).value().to_string(),
                            name: d.name.read(cx).value().to_string(),
                        });
                        let (val, format) = p.editor(enc);
                        format.apply(&mut d.cfg);
                        d.input.update(cx, |s, cx| s.set_value(val, w, cx));
                        d.name.update(cx, |s, cx| s.set_value(p.name, w, cx));
                        w.focus(&d.input.read(cx).focus_handle(cx), cx)
                    } else if key.starts_with('-') {
                        d.cfg.presets.remove(i);
                        d.preset_page =
                            d.preset_page.min(d.cfg.presets.len().saturating_sub(1) / 3);
                        save = true
                    } else {
                        if !can {
                            d.msg = tr("会话未连接或正在使用中").into();
                            return;
                        }
                        d.plan = Some(Plan::new(vec![p], None).at_baud(baud));
                        d.pump(&s.commands);
                    }
                }
            }
        }
        if save {
            self.persist_debug(id, cx)
        }
    }
    fn debug_path(&mut self, id: usize, action: String, w: &mut Window, cx: &mut Context<Self>) {
        if action == "file" {
            let picker = cx.prompt_for_paths(gpui_kit::PathPromptOptions {
                files: true,
                directories: false,
                multiple: false,
                prompt: None,
            });
            cx.spawn_in(w, async move |weak, cx| {
                if let Ok(Ok(Some(files))) = picker.await
                    && let Some(path) = files.into_iter().next()
                {
                    let _ = cx.update(|_, cx| {
                        weak.update(cx, |v, cx| v.debug_file(id, &action, path, cx))
                    });
                }
            })
            .detach()
        } else {
            let snapshot = if action == "export" {
                let Some(s) = self.sessions.iter().find(|s| s.id == id) else {
                    return;
                };
                let Some(d) = s.desk.as_ref() else { return };
                let enc = s.encoding();
                Some(RecordExport {
                    rows: d
                        .rows()
                        .iter()
                        .filter(|r| matches_view(r, d.filter, &d.query, enc))
                        .cloned()
                        .collect(),
                    view: d.cfg.view,
                    stamp: d.cfg.stamp,
                    enc,
                })
            } else {
                None
            };
            let picker = cx.prompt_for_new_path(
                &data_directory(),
                Some(if action == "savebin" {
                    "rx.bin"
                } else {
                    "serial.txt"
                }),
            );
            cx.spawn_in(w, async move |weak, cx| {
                if let Ok(Ok(Some(path))) = picker.await {
                    let _ = cx.update(|_, cx| {
                        weak.update(cx, |v, cx| {
                            if let Some(snapshot) = snapshot {
                                v.export_snapshot(path, snapshot, cx)
                            } else {
                                v.debug_file(id, &action, path, cx)
                            }
                        })
                    });
                }
            })
            .detach()
        }
    }
    fn export_snapshot(&mut self, path: PathBuf, snapshot: RecordExport, cx: &mut Context<Self>) {
        let task = cx.background_executor().spawn(async move {
            use std::io::Write;
            let mut out = std::io::BufWriter::new(File::create(path)?);
            snapshot.write(&mut out)?;
            out.flush()
        });
        cx.spawn(async move |v, cx| {
            let result = task.await;
            let _ = v.update(cx, |v, cx| {
                v.show_toast(
                    tr(if result.is_ok() {
                        "记录已导出"
                    } else {
                        "导出失败"
                    }),
                    2,
                    cx,
                )
            });
        })
        .detach();
    }
    fn debug_file(&mut self, id: usize, key: &str, path: PathBuf, cx: &mut Context<Self>) {
        let Some(s) = self.sessions.iter_mut().find(|s| s.id == id) else {
            return;
        };
        let can = s.can_debug_send(cx);
        let Some(d) = s.desk.as_mut().filter(|d| d.visible) else {
            return;
        };
        cx.notify();
        if !can || d.busy() {
            d.msg = tr("会话未连接或正在使用中").into();
            return;
        }
        if key == "savebin" {
            if d.rec.is_some() || d.finish.is_some() {
                return;
            }
            match Recorder::start(path) {
                Ok(r) => {
                    d.rec = Some(r);
                    d.msg = tr("正在录制接收字节").into()
                }
                Err(e) => d.msg = e.to_string(),
            }
        } else {
            match File::open(&path).and_then(|f| Ok((f.metadata()?.len(), f))) {
                Ok((size, f)) => {
                    let Some(Target::Serial { baud, .. }) = &s.target else {
                        return;
                    };
                    let mut p = Plan::new(vec![], None).at_baud(*baud);
                    p.file = Some(BufReader::new(f));
                    p.size = size;
                    d.plan = Some(p);
                    d.pump(&s.commands);
                }
                Err(e) => d.msg = e.to_string(),
            }
        }
    }
    pub(super) fn debug_panel(&self, id: usize, cx: &Context<Self>) -> Div {
        let s = self.sessions.iter().find(|s| s.id == id).unwrap();
        let d = s.desk.as_ref().unwrap();
        let Some(Target::Serial {
            port,
            baud,
            options,
        }) = &s.target
        else {
            return div();
        };
        let cfg = &d.cfg;
        let enc = s.encoding();
        let connected = s.status == Status::Connected;
        let packet = wire::packet(&d.input.read(cx).value(), cfg, enc);
        // A single write waits briefly for its acknowledgement. Keep the toolbar
        // stable while still rejecting overlapping writes in debug_action.
        let ongoing = d.plan.as_ref().is_some_and(|p| {
            p.interval.is_some()
                || p.file.is_some()
                || p.frames.first().is_some_and(|f| f.data.len() > p.chunk)
        });
        let can = s.can_debug_send(cx) && !ongoing && d.editing.is_none();
        let btn = |key: &str, label: String, selected: bool, enabled: bool| {
            let key = key.to_owned();
            let bg = if selected {
                crate::themes::selected_tab(color(PANEL), color(0x5bd6b7))
            } else {
                color(PANEL)
            };
            div()
                .id(SharedString::from(format!("dbg-{id}-{key}")))
                .flex_none()
                .whitespace_nowrap()
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(5.))
                .border_1()
                .px(px(9.))
                .h(px(28.))
                .text_size(px(12.))
                .bg(gpui_kit::rgb(bg))
                .border_color(rgb(if selected { RX } else { LINE }))
                .text_color(gpui_kit::rgb(readable(
                    color(if selected { RX } else { FG }),
                    bg,
                )))
                .child(label)
                .when_some(debug_hint(&key), |b, hint| {
                    let anchor = d.send_anchors[usize::from(key == "cycle")].clone();
                    let target = anchor.clone();
                    b.relative()
                        .child(
                            gpui_kit::canvas(
                                move |bounds, _, _| {
                                    target.set(gpui_kit::point(
                                        bounds.center().x,
                                        bounds.top() - px(7.),
                                    ));
                                },
                                |_, _, _, _| {},
                            )
                            .absolute()
                            .inset_0(),
                        )
                        .tooltip(move |_, cx| cx.new(|_| SendHint(hint, anchor.clone())).into())
                        .tooltip_show_delay(Duration::from_millis(500))
                })
                .when(enabled, |b| {
                    b.cursor_pointer()
                        .hover(|el| el.border_color(rgb(RX)))
                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                            v.debug_action(id, &key, w, cx)
                        }))
                })
                .when(!enabled, |b| b.opacity(0.52))
        };
        let b = |k: &str, t: &'static str, on: bool| btn(k, tr(t).into(), on, true);
        let bar = || {
            div()
                .w_full()
                .flex_none()
                .flex()
                .flex_wrap()
                .items_center()
                .px(px(12.))
                .py(px(7.))
                .gap(px(7.))
                .border_b_1()
                .border_color(rgb(LINE))
                .bg(rgb(SURFACE))
                .text_color(ink(FG, SURFACE))
                .text_size(px(12.))
        };
        let flex = || div().flex_1();
        let field = |input: &Entity<InputState>, width: f32| {
            div()
                .w(px(width))
                .h(px(28.))
                .flex()
                .items_center()
                .flex_none()
                .bg(rgb(0x1f201b))
                .border_1()
                .border_color(rgb(LINE))
                .rounded(px(5.))
                .child(Input::new(input).small().appearance(false).bordered(false))
        };
        let title = if connected { "已连接" } else { "已断开" };
        let header = bar()
            .child(
                div()
                    .text_color(ink(if connected { RX } else { 0xff6688 }, SURFACE))
                    .child(format!("● {}", tr(title))),
            )
            .child(format!(
                "{port}   {baud}   {}{}{}  ·  {}",
                options.data_bits,
                ["N", "E", "O", "M", "S"][options.parity as usize],
                options.stop_bits,
                if options.flow_control == serial::Flow::None {
                    tr("无流控")
                } else {
                    tr(serial::Field::Flow.selected(options))
                }
            ))
            .child(b("settings", "串口设置", false))
            .child(b("connect", if connected { "断开" } else { "连接" }, false))
            .children(d.settings_hint.is_some().then(|| {
                div()
                    .text_color(ink(TX, SURFACE))
                    .font_weight(gpui_kit::FontWeight::BOLD)
                    .child(tr("请先点击「断开」，再打开串口设置"))
            }))
            .child(flex())
            .child(btn(
                "savebin",
                tr(if d.rec.is_some() {
                    "停止录制"
                } else {
                    "录制 BIN"
                })
                .into(),
                d.rec.is_some(),
                d.rec.is_some() || connected && d.finish.is_none(),
            ))
            .child(b("export", "导出记录", false))
            .child(b("view", "切换到终端", false));
        let dropdown = |key: &'static str,
                        items: &'static [(&'static str, &'static str)],
                        index: usize| {
            let open = d.dropdown == Some(key);
            div()
                .relative()
                .flex_none()
                .w(px(if key == "filter" { 108. } else { 124. }))
                .child(
                    div()
                        .id((key, id))
                        .h(px(28.))
                        .w_full()
                        .flex()
                        .items_center()
                        .justify_between()
                        .px_2()
                        .rounded(px(5.))
                        .border_1()
                        .border_color(rgb(if open { RX } else { LINE }))
                        .bg(rgb(PANEL))
                        .text_color(ink(FG, PANEL))
                        .cursor_pointer()
                        .hover(|s| s.border_color(rgb(RX)))
                        .child(tr(items[index].1))
                        .child(Self::select_arrow())
                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                            if !open {
                                v.debug_action(id, key, w, cx)
                            }
                        })),
                )
                .children(open.then(|| {
                    gpui_kit::deferred(
                        div()
                            .absolute()
                            .top(px(30.))
                            .w_full()
                            .occlude()
                            .shadow_lg()
                            .rounded(px(5.))
                            .border_1()
                            .border_color(rgb(LINE))
                            .bg(rgb(SURFACE))
                            .text_color(ink(FG, SURFACE))
                            .text_size(px(12.))
                            .on_mouse_down_out(cx.listener(
                                move |v, _: &gpui_kit::MouseDownEvent, _, cx| {
                                    if let Some(d) = v
                                        .sessions
                                        .iter_mut()
                                        .find(|s| s.id == id)
                                        .and_then(|s| s.desk.as_mut())
                                        && d.dropdown == Some(key)
                                    {
                                        d.dropdown = None;
                                        cx.notify()
                                    }
                                },
                            ))
                            .children(items.iter().enumerate().map(|(i, &(action, label))| {
                                div()
                                    .id((action, id))
                                    .h(px(28.))
                                    .px_2()
                                    .flex()
                                    .items_center()
                                    .justify_between()
                                    .cursor_pointer()
                                    .when(index == i, |s| {
                                        s.bg(rgb(PANEL)).text_color(ink(RX, PANEL))
                                    })
                                    .hover(|s| s.bg(rgb(BG)).text_color(ink(FG, BG)))
                                    .child(tr(label))
                                    .children(
                                        (index == i).then(|| crate::icons::icon("Check", 13., RX)),
                                    )
                                    .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                        v.debug_action(id, action, w, cx)
                                    }))
                            })),
                    )
                    .with_priority(2)
                }))
        };
        let filters = bar()
            .bg(rgb(PANEL))
            .text_color(ink(FG, PANEL))
            .child(tr("收发记录"))
            .child(b("text", "文本", cfg.view == 0))
            .child(b("hex", "HEX", cfg.view == 1))
            .child(b("both", "HEX + ASCII", cfg.view == 2))
            .child(dropdown(
                "filter",
                &[
                    ("all", "全部方向"),
                    ("rx", "仅接收 RX"),
                    ("tx", "仅发送 TX"),
                ],
                d.filter,
            ))
            .children(
                [
                    ("stamp", "时间戳", cfg.stamp),
                    ("follow", "自动滚动", d.scroll.is_following_tail()),
                ]
                .into_iter()
                .map(|(key, label, on)| {
                    Self::checkbox_label(label, on)
                        .id((key, id))
                        .cursor_pointer()
                        .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                            v.debug_action(id, key, w, cx)
                        }))
                }),
            )
            .child(flex())
            .child(b("opts", "搜索与分行", d.show_opts))
            .child(b(
                "pause",
                if d.paused {
                    "继续显示"
                } else {
                    "暂停显示"
                },
                d.paused,
            ))
            .child(b("clear", "清空显示", false));
        let columns = |st: bool, both: bool| {
            div()
                .flex()
                .flex_none()
                .h(px(30.))
                .bg(rgb(SURFACE))
                .text_size(px(12.))
                .text_color(ink(MUTED, SURFACE))
                .items_center()
                .px(px(14.))
                .gap_2()
                .children(st.then(|| div().w(px(124.)).child(tr("时间"))))
                .child(div().w(px(62.)).child(tr("方向")))
                .child(div().flex_1().child(tr(if cfg.view == 0 {
                    "文本"
                } else {
                    "十六进制数据"
                })))
                .children(both.then(|| div().w(px(170.)).child("ASCII")))
                .child(div().w(px(65.)).text_right().child(tr("字节数")))
        };
        let rows = d.rows();
        let filtered = if d.filter == 0 && d.query.is_empty() {
            None
        } else {
            Some(
                rows.iter()
                    .enumerate()
                    .filter(|(_, r)| matches_view(r, d.filter, &d.query, enc))
                    .map(|(i, _)| i)
                    .collect::<Vec<_>>(),
            )
        };
        let n = filtered.as_ref().map_or(rows.len(), Vec::len);
        let count = d.scroll.item_count();
        if count != n {
            d.scroll
                .splice(count.min(n)..count, n.saturating_sub(count));
        }

        let weak = cx.entity().downgrade();
        let list = gpui_kit::list(d.scroll.clone(), move |i, _, app| {
            weak.update(app, |v, cx| {
                let Some(d) = v
                    .sessions
                    .iter()
                    .find(|s| s.id == id)
                    .and_then(|s| s.desk.as_ref())
                else {
                    return None;
                };
                let index = filtered.as_ref().map_or(i, |a| a[i]);
                let row = d.rows().get(index)?;
                let txt = wire::display_text(&row.data, enc);
                let body = if d.cfg.view == 0 {
                    txt.clone()
                } else {
                    wire::hex(&row.data)
                };
                let ascii = ascii_column(row);
                let data = row.data.clone();
                let tx = row.tx;
                let item = div()
                    .id(("entry", i))
                    .flex()
                    .items_start()
                    .w_full()
                    .px(px(14.))
                    .gap_2()
                    .min_h(px(32.))
                    .py(px(5.))
                    .line_height(px(21.))
                    .border_b_1()
                    .border_color(gpui_kit::rgba(0x88888824))
                    .hover(|s| s.bg(rgb(SURFACE)))
                    .text_size(px(14.))
                    .cursor_pointer()
                    .children(d.cfg.stamp.then(|| {
                        div()
                            .w(px(124.))
                            .text_size(px(12.))
                            .text_color(ink(MUTED, BG))
                            .child(time(row.at))
                    }))
                    .child(
                        div()
                            .w(px(62.))
                            .text_color(ink(if tx { TX } else { RX }, BG))
                            .child(if tx { "↑ TX" } else { "↓ RX" }),
                    )
                    .child(div().flex_1().min_w(px(0.)).whitespace_normal().child(body))
                    .children((d.cfg.view == 2).then(|| {
                        div()
                            .w(px(170.))
                            .whitespace_normal()
                            .text_color(ink(MUTED, BG))
                            .child(ascii)
                    }))
                    .child(
                        div()
                            .w(px(65.))
                            .text_right()
                            .child(row.data.len().to_string()),
                    )
                    .on_click(cx.listener(move |v, e: &ClickEvent, w, cx| {
                        if e.click_count() == 2 {
                            if let Some(d) = v
                                .sessions
                                .iter_mut()
                                .find(|s| s.id == id)
                                .and_then(|s| s.desk.as_mut())
                            {
                                d.load(&data, w, cx);
                                cx.notify()
                            }
                        } else {
                            cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(
                                if e.modifiers().shift {
                                    txt.clone()
                                } else {
                                    wire::hex(&data)
                                },
                            ));
                        }
                    }));
                Some(item.into_any_element())
            })
            .ok()
            .flatten()
            .unwrap_or_else(|| div().into_any_element())
        })
        .size_full();
        let list = div()
            .relative()
            .overflow_hidden()
            .child(list)
            .child(
                gpui_kit::base::Scrollbar::vertical(&d.scroll)
                    .id(("debug-scroll", id))
                    .mode(gpui_kit::base::ScrollbarMode::Always)
                    .styles(|s| {
                        s.track(|t| t.width(px(12.)))
                            .thumb(|t| t.width(px(8.)).bg(ink(MUTED, BG)).min_length(px(32.)))
                    }),
            )
            .flex_1()
            .min_h(px(0.))
            .w_full()
            .on_scroll(cx.listener(move |v, e: &gpui_kit::ScrollEvent, _, cx| {
                if e.delta.pixel_delta(px(20.)).y != px(0.)
                    && let Some(d) = v
                        .sessions
                        .iter_mut()
                        .find(|s| s.id == id)
                        .and_then(|s| s.desk.as_mut())
                {
                    d.scroll.scroll_by(-e.delta.pixel_delta(px(40.)).y);
                    cx.notify()
                }
            }));
        let note = if let Some(p) = &d.plan {
            if p.file.is_some() {
                format!("{} / {} B", p.sent, p.size)
            } else {
                format!("{} · {} B", tr("发送中"), p.sent)
            }
        } else if !d.msg.is_empty() {
            d.msg.clone()
        } else if d.paused {
            tr("暂停显示，仍在接收").into()
        } else if d.h.lost > 0 {
            format!("{} {}", tr("已淘汰记录"), d.h.lost)
        } else {
            format!(
                "{} · {}",
                tr(["按空闲间隔分行", "按 LF 分行", "固定字节分行"][cfg.framing]),
                if cfg.framing == 0 {
                    format!("{} ms", cfg.gap)
                } else if cfg.framing == 2 {
                    format!("{} B", cfg.width)
                } else {
                    "LF".into()
                }
            )
        };
        let stats = bar()
            .child(
                div()
                    .text_color(ink(RX, SURFACE))
                    .child(format!("↓ RX {} B · {} B/s", d.h.count[0], d.rate[0])),
            )
            .child(
                div()
                    .text_color(ink(TX, SURFACE))
                    .child(format!("↑ TX {} B · {} B/s", d.h.count[1], d.rate[1])),
            )
            .child(format!(
                "{} {} · {} {}",
                tr("记录"),
                n,
                tr("错误"),
                d.errors
            ))
            .child(b("zero", "计数清零", false))
            .child(
                div()
                    .flex_1()
                    .min_w(px(60.))
                    .truncate()
                    .text_right()
                    .child(note),
            )
            .children(ongoing.then(|| b("stop", "停止", true)));
        let sendbar = bar()
            .child(tr("发送区"))
            .child(b("ascii", "文本", !cfg.hex))
            .child(b("mode", "HEX", cfg.hex))
            .child(dropdown(
                "ending",
                &[
                    ("none", "不追加换行"),
                    ("cr", "CR"),
                    ("lf", "LF"),
                    ("crlf", "CRLF"),
                ],
                cfg.ending,
            ))
            .child(b("crc", "CRC16 Modbus", cfg.crc))
            .child(match &packet {
                Ok(bytes) => format!("{} B", bytes.len()),
                Err(e) => tr(e).to_owned(),
            })
            .child(flex())
            .child(field(&d.interval, 80.))
            .child("ms")
            .child(btn(
                "repeat",
                tr("定时发送").into(),
                false,
                can && packet.is_ok(),
            ))
            .child(btn(
                "cycle",
                tr("循环队列").into(),
                false,
                can && !cfg.presets.is_empty(),
            ))
            .child(btn("file", tr("发送文件").into(), false, can));
        let editor = bar()
            .child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .h(px(70.))
                    .text_size(px(16.))
                    .rounded(px(5.))
                    .border_1()
                    .border_color(rgb(LINE))
                    .bg(rgb(0x1f201b))
                    .child(Textarea::new(&d.input).appearance(false).bordered(false)),
            )
            .child(
                btn("send", tr("发送").to_string(), true, can && packet.is_ok())
                    .h(px(70.))
                    .w(px(114.))
                    .flex_col()
                    .child(div().text_size(px(11.)).child("Ctrl + Enter"))
                    .bg(rgb(RX))
                    .text_color(ink(0x20211c, RX)),
            );
        let presets = bar()
            .py(px(3.))
            .child(tr("快捷发送"))
            .children(
                cfg.presets
                    .iter()
                    .enumerate()
                    .skip(3 * d.preset_page)
                    .take(3)
                    .map(|(i, p)| {
                        let editing = d.editing.as_ref().is_some_and(|e| e.index == i);
                        div()
                            .relative()
                            .flex_none()
                            .child(
                                btn(
                                    &format!("p{i}"),
                                    p.name.chars().take(18).collect(),
                                    editing,
                                    can,
                                )
                                .on_mouse_down(
                                    gpui_kit::MouseButton::Right,
                                    cx.listener(move |v, _: &gpui_kit::MouseDownEvent, _, cx| {
                                        if let Some(d) = v
                                            .sessions
                                            .iter_mut()
                                            .find(|s| s.id == id)
                                            .and_then(|s| s.desk.as_mut())
                                            && !d.busy()
                                            && d.editing.is_none()
                                        {
                                            d.preset_menu = Some(i);
                                            cx.stop_propagation();
                                            cx.notify()
                                        }
                                    }),
                                ),
                            )
                            .children((d.preset_menu == Some(i)).then(|| {
                                gpui_kit::deferred(
                                    div()
                                        .absolute()
                                        .bottom(px(32.))
                                        .left(px(0.))
                                        .w(px(136.))
                                        .occlude()
                                        .shadow_lg()
                                        .rounded(px(6.))
                                        .p_1()
                                        .border_1()
                                        .border_color(rgb(LINE))
                                        .bg(rgb(SURFACE))
                                        .text_size(px(13.))
                                        .on_mouse_down_out(cx.listener(
                                            move |v, _: &gpui_kit::MouseDownEvent, _, cx| {
                                                if let Some(d) = v
                                                    .sessions
                                                    .iter_mut()
                                                    .find(|s| s.id == id)
                                                    .and_then(|s| s.desk.as_mut())
                                                    && d.preset_menu == Some(i)
                                                {
                                                    d.preset_menu = None;
                                                    cx.notify()
                                                }
                                            },
                                        ))
                                        .children(
                                            [("e", "修改内容"), ("-", "删除")].into_iter().map(
                                                |(key, label)| {
                                                    div()
                                                        .id((key, i))
                                                        .h(px(30.))
                                                        .flex()
                                                        .items_center()
                                                        .rounded(px(4.))
                                                        .px_2()
                                                        .text_color(ink(
                                                            if key == "-" { 0xff6688 } else { FG },
                                                            SURFACE,
                                                        ))
                                                        .cursor_pointer()
                                                        .hover(|s| {
                                                            s.bg(rgb(PANEL))
                                                                .text_color(ink(FG, PANEL))
                                                        })
                                                        .child(tr(label))
                                                        .on_click(cx.listener(
                                                            move |v, _: &ClickEvent, w, cx| {
                                                                v.debug_action(
                                                                    id,
                                                                    &format!("{key}{i}"),
                                                                    w,
                                                                    cx,
                                                                )
                                                            },
                                                        ))
                                                },
                                            ),
                                        ),
                                )
                                .with_priority(2)
                            }))
                    }),
            )
            .children((cfg.presets.len() > 3).then(|| b("page", "下一页", false)))
            .child(flex())
            .child(field(&d.name, 130.))
            .children(d.editing.is_some().then(|| b("cancel-edit", "取消", false)))
            .child(btn(
                "add",
                tr(if d.editing.is_some() {
                    "保存修改"
                } else {
                    "＋ 保存当前内容"
                })
                .into(),
                false,
                packet.is_ok() && !ongoing,
            ));
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(BG))
            .text_color(ink(FG, BG))
            .overflow_hidden()
            .child(header)
            .child(filters)
            .children(d.show_opts.then(|| {
                bar()
                    .child(field(&d.search, 200.))
                    .child(b("search", "查找", false))
                    .child(b(
                        "frame",
                        ["按空闲间隔分行", "按 LF 分行", "固定字节分行"][cfg.framing],
                        false,
                    ))
                    .when(cfg.framing != 1, |el| {
                        el.child(field(&d.frame_value, 78.))
                            .child(if cfg.framing == 0 { "ms" } else { "B" })
                            .child(b("apply", "应用", false))
                    })
                    .child(tr("单击复制 HEX，Shift 单击复制文本，双击回填"))
            }))
            .child(columns(cfg.stamp, cfg.view == 2))
            .child(list)
            .child(stats)
            .child(sendbar)
            .child(editor)
            .child(presets)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn queue_ignores_old_preset_delays() {
        let mut cfg:Settings=serde_json::from_str(r#"{"presets":[{"name":"a","data":[1],"delay":1000},{"name":"b","data":[2],"delay":2000}]}"#).unwrap();
        cfg.normalize();
        assert!(
            !serde_json::to_string(&cfg.presets)
                .unwrap()
                .contains("delay")
        );
        let interval = Duration::from_millis(750);
        let mut p = Plan::new(cfg.presets, Some(interval));
        let (tx, rx) = flume::bounded(1);
        for expected in [1, 2, 1] {
            let start = Instant::now();
            p.next = start;
            assert!(p.push(&tx).unwrap());
            assert!(p.next >= start + interval && p.next <= Instant::now() + interval);
            let Command::Packet(data, _) = rx.try_recv().unwrap() else {
                panic!()
            };
            assert_eq!(data, [expected]);
            p.waiting = false;
        }
        assert_eq!(debug_hint("export"), None);
    }
    #[test]
    fn export_respects_view_and_filter() {
        let mut h = History::default();
        h.append(false, b"ls\r\nabc", 0, Instant::now(), &Settings::default());
        let r = &h.rows[0];
        let enc = Encoding::Utf8;
        assert!(matches_view(r, 1, &wire::Search::new("ls"), enc));
        assert!(!matches_view(r, 2, &wire::Search::default(), enc));
        assert!(!matches_view(r, 0, &wire::Search::new("xyz"), enc));
        let mut e = RecordExport {
            rows: vec![r.clone()],
            view: 0,
            stamp: false,
            enc,
        };
        for view in 0..3 {
            e.view = view;
            e.stamp = view == 2;
            let mut bytes = vec![];
            e.write(&mut bytes).unwrap();
            let s = String::from_utf8(bytes).unwrap();
            assert_eq!(s.starts_with("↓ RX"), view != 2);
            assert_eq!(s.contains("ls\nabc"), view == 0);
            assert_eq!(s.contains("6C 73 0D 0A"), view != 0);
            assert_eq!(s.contains("ls..abc"), view == 2);
        }
    }
    #[test]
    fn loop_preserves_order_and_cancels_queued_writes() {
        let (tx, rx) = flume::bounded(1);
        let mut p = Plan::new(
            [1, 2]
                .map(|x| Preset {
                    name: x.to_string(),
                    data: vec![x],
                    format: None,
                })
                .to_vec(),
            Some(Duration::from_millis(500)),
        );
        for x in [1, 2, 1] {
            p.next = Instant::now();
            assert!(p.push(&tx).unwrap());
            let Command::Packet(data, token) = rx.recv().unwrap() else {
                panic!()
            };
            assert_eq!(data, [x]);
            assert!(!token.load(Ordering::Acquire));
            p.waiting = false;
            assert!(p.push(&tx).unwrap());
            assert!(rx.is_empty());
        }
        let token = p.cancel.clone();
        drop(p);
        assert!(token.load(Ordering::Acquire));
    }
    #[test]
    #[ignore = "requires SHELLXU_TEST_LINUX_PORT with an idle Linux shell and python3"]
    fn linux_serial_binary_round_trip() {
        let port = std::env::var("SHELLXU_TEST_LINUX_PORT").unwrap();
        let (tx, rx) = serial::spawn().unwrap();
        tx.send(Command::Connect(serial::Port {
            name: port,
            baud: 1500000,
            options: serial::Options {
                assistant: Some(Settings::default()),
                ..Default::default()
            },
        }))
        .unwrap();
        assert!(matches!(
            rx.recv_timeout(Duration::from_secs(5)),
            Ok(Event::Connected)
        ));
        // The READY marker is never present in the echoed command. Send nothing binary until tty.setraw succeeds.
        let script = r#"import os,termios,tty,time,select
saved=termios.tcgetattr(0)
try:
 tty.setraw(0)
 os.write(1,b'SX_READY')
 end=time.monotonic()+5
 buf=b''
 while len(buf)<4096 and time.monotonic()<end:
  if select.select([0],[],[],0.2)[0]: buf+=os.read(0,4096-len(buf))
 os.write(1,b'SX_DATA'+buf+b'SX_END')
finally:
 termios.tcsetattr(0,termios.TCSADRAIN,saved)"#;
        let cmd = format!(
            "python3 -c 'exec(bytes.fromhex(\"{}\"))'\r",
            wire::hex(script.as_bytes()).replace(' ', "")
        );
        let token = Arc::new(AtomicBool::new(false));
        tx.send(Command::Packet(cmd.into_bytes(), token)).unwrap();
        let mut raw = Vec::new();
        let until = Instant::now() + Duration::from_secs(5);
        while !raw.windows(8).any(|b| b == b"SX_READY") {
            if let Event::Wire(None, data, ..) = rx
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .expect("device did not confirm raw mode")
            {
                raw.extend(data)
            }
        }
        let bytes = (0..=255u8).cycle().take(4096).collect::<Vec<_>>();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("rx.bin");
        let rec = Recorder::start(path.clone()).unwrap();
        let mut plan = Plan::new(vec![], None);
        let source = dir.path().join("tx.bin");
        std::fs::write(&source, &bytes).unwrap();
        plan.file = Some(BufReader::new(File::open(source).unwrap()));
        plan.size = 4096;
        plan.push(&tx).unwrap();
        raw.clear();
        let until = Instant::now() + Duration::from_secs(8);
        while !raw.windows(6).any(|b| b == b"SX_END") {
            match rx
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .unwrap()
            {
                Event::Wire(None, data, ..) => {
                    raw.extend_from_slice(&data);
                    rec.tx.send(data).unwrap();
                }
                Event::Wire(Some(t), data, ..) if Arc::ptr_eq(&t, &plan.cancel) => {
                    plan.sent += data.len() as u64;
                    plan.waiting = false;
                    plan.push(&tx).unwrap();
                }
                Event::Failed(e) => panic!("{e}"),
                _ => {}
            }
        }
        drop(rec.tx);
        rec.done.recv().unwrap().unwrap();
        assert_eq!(plan.sent, 4096);
        assert_eq!(std::fs::read(path).unwrap(), raw);
        let at = raw.windows(7).position(|b| b == b"SX_DATA").unwrap() + 7;
        assert!(raw[at..].starts_with(&bytes));
        tx.send(Command::Disconnect).unwrap();
    }
    #[test]
    fn packet_chunks_do_not_repeat_crc_or_ending() {
        let data = (0..=255u8).collect::<Vec<_>>();
        let mut p = Plan::new(
            vec![Preset {
                name: "test".into(),
                data: data.clone(),
                format: None,
            }],
            None,
        )
        .at_baud(9600);
        let (tx, rx) = flume::bounded(1);
        let mut result = vec![];
        while p.push(&tx).unwrap() {
            let Command::Packet(bytes, _) = rx.recv().unwrap() else {
                panic!()
            };
            assert!(bytes.len() <= 80);
            result.extend(bytes);
            p.waiting = false;
        }
        assert_eq!(result, data);
    }
    #[test]
    fn raw_file_preserves_binary_contents() {
        use std::io::{Seek, Write};
        let mut file = tempfile::tempfile().unwrap();
        let bytes = (0..=255u8).cycle().take(4099).collect::<Vec<_>>();
        file.write_all(&bytes).unwrap();
        file.rewind().unwrap();
        let mut plan = Plan::new(vec![], None);
        plan.file = Some(BufReader::new(file));
        plan.size = bytes.len() as u64;
        let (tx, rx) = flume::bounded(1);
        let mut actual = Vec::new();
        while plan.push(&tx).unwrap() {
            let Command::Packet(data, _) = rx.recv().unwrap() else {
                panic!()
            };
            actual.extend_from_slice(&data);
            plan.sent += data.len() as u64;
            plan.waiting = false;
        }
        assert_eq!(actual, bytes);
    }
}
type HintAnchor = std::rc::Rc<std::cell::Cell<gpui_kit::Point<gpui_kit::Pixels>>>;
struct SendHint(&'static str, HintAnchor);
impl gpui_kit::Render for SendHint {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        gpui_kit::anchored()
            .position(self.1.get())
            .anchor(gpui_kit::Anchor::BottomCenter)
            .snap_to_window()
            .child(
                div()
                    .rounded(px(6.))
                    .border_1()
                    .border_color(rgb(LINE))
                    .shadow_sm()
                    .bg(rgb(PANEL))
                    .text_color(ink(FG, PANEL))
                    .text_size(px(13.))
                    .line_height(px(20.))
                    .whitespace_nowrap()
                    .px(px(6.))
                    .py(px(6.))
                    .child(tr(self.0)),
            )
    }
}
fn debug_hint(key: &str) -> Option<&'static str> {
    match key {
        "repeat" => Some("按设定间隔重复发送当前内容"),
        "cycle" => Some("按设定间隔依次循环发送所有快捷指令"),
        _ => None,
    }
}
fn matches_view(r: &Row, filter: usize, q: &wire::Search, enc: Encoding) -> bool {
    (filter == 0 || r.tx == (filter == 2)) && (q.is_empty() || q.matches(r, enc))
}
fn ascii_column(row: &Row) -> String {
    row.data
        .iter()
        .map(|&b| {
            if (32..=126).contains(&b) {
                b as char
            } else {
                '.'
            }
        })
        .collect::<String>()
}
struct RecordExport {
    rows: Vec<Row>,
    view: usize,
    stamp: bool,
    enc: Encoding,
}
impl RecordExport {
    fn write(&self, mut out: impl std::io::Write) -> std::io::Result<()> {
        for r in &self.rows {
            if self.stamp {
                write!(out, "{}\t", time(r.at))?;
            }
            let body = if self.view == 0 {
                wire::display_text(&r.data, self.enc)
            } else {
                wire::hex(&r.data)
            };
            write!(out, "{}\t{}", if r.tx { "↑ TX" } else { "↓ RX" }, body)?;
            if self.view == 2 {
                write!(out, "\t{}", ascii_column(r))?;
            }
            writeln!(out, "\t{}", r.data.len())?;
        }
        Ok(())
    }
}
fn time(at: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at)
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%H:%M:%S%.3f")
                .to_string()
        })
        .unwrap_or_default()
}
