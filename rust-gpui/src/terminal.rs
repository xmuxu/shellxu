use alacritty_terminal::{
    Term,
    grid::{Dimensions, Scroll},
    index::{Boundary, Column, Direction, Line, Point as CellPoint, Side},
    selection::{Selection, SelectionType},
    term::{
        Config,
        search::{Match, RegexSearch},
    },
    vte::ansi::Processor,
};
use flume::Sender;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::{
    App, AppContext, Bounds, ClickEvent, ClipboardItem, Context, Edges, ElementInputHandler,
    Entity, EntityInputHandler, FocusHandle, Focusable, InteractiveElement, IntoElement,
    KeyDownEvent, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, Pixels,
    Point, PromptButton, PromptLevel, Render, ScrollDelta, ScrollEvent, StatefulInteractiveElement,
    Styled, UTF16Selection, Window, canvas, div, point, px, size,
};
use gpui_xterm::{GpuiEventProxy, TerminalRenderer, input::keystroke_to_bytes};
use std::{cell::RefCell, ops::Range, rc::Rc, sync::mpsc};

use crate::locale::tr;
use crate::serial::{Backspace, Command};

pub const HISTORY_LINES: usize = 3_000;
type Grid = Term<GpuiEventProxy>;

use alacritty_terminal::vte::ansi::{Color, Rgb};
#[derive(Clone, Copy)]
struct OverlayColors {
    selection: (Color, Color),
    cursor: (Color, Color),
}
impl OverlayColors {
    fn new(c: &crate::themes::Colors) -> Self {
        let color = |k: &str| {
            let [_, r, g, b] = crate::themes::parse(&c.terminal[k]).unwrap().to_be_bytes();
            Color::Spec(Rgb { r, g, b })
        };
        Self {
            selection: (color("selectionForeground"), color("selectionBackground")),
            cursor: (color("cursorAccent"), color("cursor")),
        }
    }
    // The renderer draws its own selection and a solid cursor after the text.
    // Use cell colors for the paint pass so that the glyph under a block stays visible.
    fn paint(
        self,
        grid: &mut Grid,
        composing: bool,
        solid: bool,
        draw: impl FnOnce(&Grid),
    ) -> Option<CellPoint> {
        let offset = grid.grid().display_offset() as i32;
        let top = -offset;
        let bottom = top + grid.screen_lines() as i32 - 1;
        let selection = grid.selection.take();
        let range = selection.as_ref().and_then(|s| s.to_range(grid));
        let mut restore = Vec::new();
        if let Some(range) = range {
            let cols = grid.columns();
            for y in top.max(range.start.line.0)..=bottom.min(range.end.line.0) {
                let start = if range.is_block || y == range.start.line.0 {
                    range.start.column.0
                } else {
                    0
                };
                let end = if range.is_block || y == range.end.line.0 {
                    range.end.column.0.min(cols - 1)
                } else {
                    cols - 1
                };
                use alacritty_terminal::term::cell::Flags;
                // Expand selection boundaries that bisect a wide glyph. gpui_xterm skips
                // spacer backgrounds, so expose the blank second cell only while painting.
                let flag = |x| grid.grid()[CellPoint::new(Line(y), Column(x))].flags;
                let start = if start < cols && flag(start).contains(Flags::WIDE_CHAR_SPACER) {
                    start.saturating_sub(1)
                } else {
                    start
                };
                let end = if end + 1 < cols && flag(end).contains(Flags::WIDE_CHAR) {
                    end + 1
                } else {
                    end
                };
                for x in start..=end {
                    let point = CellPoint::new(Line(y), Column(x));
                    let cell = &mut grid.grid_mut()[point];
                    restore.push((point, cell.fg, cell.bg, cell.flags));
                    cell.flags.remove(Flags::WIDE_CHAR_SPACER);
                    (cell.fg, cell.bg) = self.selection;
                }
            }
        }
        let p = grid.grid().cursor.point;
        let visible = !composing
            && grid
                .mode()
                .contains(alacritty_terminal::term::TermMode::SHOW_CURSOR)
            && (top..=bottom).contains(&p.line.0)
            && p.column.0 < grid.columns()
            && !range.is_some_and(|r| r.contains(p));
        let cursor = if solid && visible {
            let cell = &mut grid.grid_mut()[p];
            let old = (cell.fg, cell.bg);
            (cell.fg, cell.bg) = self.cursor;
            Some(old)
        } else {
            None
        };
        draw(grid);
        if let Some(old) = cursor {
            let cell = &mut grid.grid_mut()[p];
            (cell.fg, cell.bg) = old
        }
        for (p, fg, bg, flags) in restore {
            let cell = &mut grid.grid_mut()[p];
            (cell.fg, cell.bg, cell.flags) = (fg, bg, flags)
        }
        grid.selection = selection;
        (visible && !solid).then_some(CellPoint::new(Line(p.line.0 + offset), p.column))
    }
}
#[test]
fn wide_selection_covers_both_cells_and_restores_spacers() {
    use alacritty_terminal::term::cell::Flags;
    let (tx, _) = mpsc::channel();
    let mut grid = Term::new(
        Config::default(),
        &GridSize { cols: 32, rows: 4 },
        GpuiEventProxy::new(tx),
    );
    let mut parser: Processor = Processor::new();
    parser.advance(&mut grid, "0 字节/秒".as_bytes());
    let overlay = OverlayColors::new(&crate::config::Settings::default().appearance());
    let p = |x| CellPoint::new(Line(0), Column(x));
    let mut selection = Selection::new(SelectionType::Simple, p(2), Side::Left);
    selection.update(p(8), Side::Right);
    grid.selection = Some(selection);
    let text = grid.selection_to_string();
    overlay.paint(&mut grid, false, true, |g| {
        for x in 2..9 {
            let c = &g.grid()[p(x)];
            assert_eq!(c.bg, overlay.selection.1);
            assert!(!c.flags.contains(Flags::WIDE_CHAR_SPACER));
        }
    });
    assert!(grid.grid()[p(3)].flags.contains(Flags::WIDE_CHAR_SPACER));
    assert_eq!(text, grid.selection_to_string());
}
#[test]
fn selection_cursor_paint_preserves_text_and_ansi() {
    let (events, _) = mpsc::channel();
    let mut grid = Term::new(
        Config::default(),
        &GridSize { cols: 32, rows: 4 },
        GpuiEventProxy::new(events),
    );
    let mut parser: Processor = Processor::new();
    parser.advance(&mut grid, b"\x1b[31mdebug_wifi\r\n123456789\r");
    let overlay = OverlayColors::new(&crate::config::Settings::default().appearance());
    let p = |y, x| CellPoint::new(Line(y), Column(x));
    let original = grid.grid()[p(0, 1)].fg;
    let mut block = Selection::new(SelectionType::Block, p(0, 1), Side::Left);
    block.update(p(1, 4), Side::Right);
    grid.selection = Some(block);
    let text = grid.selection_to_string();
    overlay.paint(&mut grid, false, true, |g| {
        for y in 0..2 {
            for x in 1..=4 {
                let c = &g.grid()[p(y, x)];
                assert_eq!((c.fg, c.bg), overlay.selection)
            }
        }
        assert_eq!(g.grid()[p(0, 5)].fg, original);
        assert_eq!(g.grid()[p(1, 0)].fg, overlay.cursor.0);
    });
    assert_eq!(grid.selection_to_string(), text);
    assert_eq!(grid.grid()[p(0, 1)].fg, original);
    let old = grid.grid()[p(1, 0)].bg;
    assert_eq!(
        overlay.paint(&mut grid, false, false, |g| assert_eq!(
            g.grid()[p(1, 0)].bg,
            old
        )),
        Some(p(1, 0))
    );
    assert_eq!(overlay.paint(&mut grid, true, false, |_| {}), None);
    parser.advance(&mut grid, b"\x1b[?25l");
    let bg = grid.grid()[p(1, 0)].bg;
    assert_eq!(
        overlay.paint(&mut grid, false, false, |g| assert_eq!(
            g.grid()[p(1, 0)].bg,
            bg
        )),
        None
    );
}
fn clear_grid(grid: &mut Grid) {
    grid.selection = None;
    // ED 2 itself pushes visible lines into history, so purge history last.
    let mut parser: Processor = Processor::new();
    parser.advance(grid, b"\x1b[2J\x1b[H");
    grid.grid_mut().clear_history();
    grid.scroll_display(Scroll::Bottom);
}
#[test]
fn clear_discards_visible_and_scrolled_lines() {
    let (events, _) = mpsc::channel();
    let mut grid = Term::new(
        Config::default(),
        &GridSize { cols: 32, rows: 4 },
        GpuiEventProxy::new(events),
    );
    let mut parser: Processor = Processor::new();
    parser.advance(&mut grid, &b"previous\r\n".repeat(100));
    grid.scroll_display(Scroll::Delta(50));
    clear_grid(&mut grid);
    grid.scroll_display(Scroll::Delta(100));
    assert_eq!(grid.history_size(), 0);
    assert_eq!(grid.grid().display_offset(), 0);
    for y in 0..4 {
        assert_eq!(grid.grid()[CellPoint::new(Line(y), Column(0))].c, ' ');
    }
}
struct GridSize {
    cols: usize,
    rows: usize,
}

impl Dimensions for GridSize {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

#[derive(Clone, Copy)]
struct Geometry {
    viewport: Pixels,
    origin: Point<Pixels>,
    width: Pixels,
    height: Pixels,
}

fn zoom_size(size: u16, delta: f32) -> u16 {
    if delta > 0. {
        size.saturating_add(1).min(40)
    } else if delta < 0. {
        size.saturating_sub(1).max(8)
    } else {
        size
    }
}

#[test]
fn zoom_steps_follow_direction_not_wheel_distance() {
    assert_eq!(zoom_size(17, 120.), 18);
    assert_eq!(zoom_size(17, -0.01), 16);
    assert_eq!(zoom_size(8, -3.), 8);
    assert_eq!(zoom_size(40, 3.), 40);
    assert_eq!(zoom_size(22, 0.), 22);
}

fn quoted_path(shell: crate::pty::Shell, path: &str) -> String {
    use crate::pty::Shell;
    match shell {
        Shell::PowerShell | Shell::PowerShell7 => format!("'{}'", path.replace('\'', "''")),
        Shell::Cmd => format!("\"{path}\""),
        Shell::Wsl | Shell::GitBash => {
            let mut p = path.replace('\\', "/");
            if p.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && p.get(1..3) == Some(":/")
            {
                let prefix = if shell == Shell::Wsl { "/mnt" } else { "" };
                p = format!("{prefix}/{}{}", &p[..1].to_ascii_lowercase(), &p[2..]);
            }
            format!("'{}'", p.replace('\'', r"'\''"))
        }
    }
}
#[test]
fn dropped_paths_are_quoted_without_enter() {
    use crate::pty::Shell::*;
    let p = r"D:\a b\it's.txt";
    for shell in [PowerShell, PowerShell7] {
        assert_eq!(quoted_path(shell, p), r"'D:\a b\it''s.txt'")
    }
    assert_eq!(quoted_path(Cmd, p), format!("\"{p}\""));
    assert_eq!(quoted_path(GitBash, p), r"'/d/a b/it'\''s.txt'");
    assert_eq!(quoted_path(Wsl, p), r"'/mnt/d/a b/it'\''s.txt'");
}
pub struct FileOffer {
    pub name: String,
    pub size: u64,
}
impl gpui_kit::EventEmitter<FileOffer> for Terminal {}
pub struct Terminal {
    grid: Rc<RefCell<Grid>>,
    geometry: Rc<RefCell<Option<Geometry>>>,
    parser: Processor,
    renderer: TerminalRenderer,
    base_font_size: u16,
    gray_search: bool,
    last_query: String,
    overlay_colors: OverlayColors,
    focus: FocusHandle,
    commands: Sender<Command>,
    connected: bool,
    selecting: bool,
    pub local_shell: Option<crate::pty::Shell>,
    link_press: Option<(CellPoint, String)>,
    hover_link: Option<(Line, Range<usize>)>,
    rules: Rc<Vec<(regex::Regex, u32)>>,
    wheel_remainder: f32,
    scroll_drag: Option<(f32, usize)>,
    shift_pending: Option<gpui_kit::Task<()>>,
    shift_held: bool,
    shift_sent: Option<(String, std::time::Instant)>,
    recent_preedit: Option<(String, std::time::Instant)>,
    preedit: String,
    preedit_selection: Range<usize>,
    pub occupied: bool,
    pub script_running: bool,
    pub z_cancel: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
    upload: Option<crate::transfer::Upload>,
    progress: Option<crate::transfer::Progress>,
    pub(crate) pending_file: Option<std::path::PathBuf>,
    pub(crate) input_error: Option<String>,
    serial_backspace: Option<Backspace>,
    copy_on_select: bool,
    generation: u64,
    paste_pending: bool,
    search_input: Option<Entity<InputState>>,
    search_match: Option<Match>,
    search_failed: bool,
}

impl Terminal {
    pub fn new(
        commands: Sender<Command>,
        serial_backspace: Option<Backspace>,
        copy_on_select: bool,
        cx: &mut Context<Self>,
    ) -> Self {
        let (events, _) = mpsc::channel();
        let config = Config {
            scrolling_history: HISTORY_LINES,
            semantic_escape_chars: " ,.:;!?/\\|()[]{}<>+=-*\"'`~@#$%^&".into(),
            ..Config::default()
        };
        let grid = Term::new(
            config,
            &GridSize { cols: 80, rows: 24 },
            GpuiEventProxy::new(events),
        );
        let appearance = crate::config::Settings::default().appearance();
        let palette = crate::themes::palette(&appearance);
        Self {
            grid: Rc::new(RefCell::new(grid)),
            geometry: Rc::new(RefCell::new(None)),
            parser: Processor::new(),
            renderer: TerminalRenderer::new("Courier New".into(), px(17.), 1.2, palette),
            overlay_colors: OverlayColors::new(&appearance),
            focus: cx.focus_handle(),
            commands,
            connected: false,
            selecting: false,
            local_shell: None,
            link_press: None,
            hover_link: None,
            rules: Default::default(),
            base_font_size: 17,
            gray_search: false,
            last_query: String::new(),
            wheel_remainder: 0.,
            scroll_drag: None,
            shift_pending: None,
            shift_held: false,
            shift_sent: None,
            recent_preedit: None,
            preedit: String::new(),
            preedit_selection: 0..0,
            occupied: false,
            script_running: false,
            z_cancel: None,
            upload: None,
            progress: None,
            pending_file: None,
            input_error: None,
            serial_backspace,
            copy_on_select,
            generation: 0,
            paste_pending: false,
            search_input: None,
            search_match: None,
            search_failed: false,
        }
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        window.focus(&self.focus, cx);
    }

    pub fn focus_handle(&self) -> FocusHandle {
        self.focus.clone()
    }

    pub fn busy(&self) -> bool {
        self.script_running || self.input_blocked()
    }
    fn input_blocked(&self) -> bool {
        self.occupied || self.transfer_busy()
    }
    pub fn transfer_busy(&self) -> bool {
        self.z_cancel.is_some() || self.upload.is_some() || self.pending_file.is_some()
    }
    fn cancel_upload(&self) {
        if let Some(c) = &self.z_cancel {
            c.store(true, std::sync::atomic::Ordering::Release)
        }
        if let Some(u) = &self.upload {
            u.cancel.store(true, std::sync::atomic::Ordering::Release);
        }
    }
    pub fn progress(&mut self, p: crate::transfer::Progress, cx: &mut Context<Self>) {
        if self.upload.is_none() && self.z_cancel.is_none() {
            return;
        }
        if p.finished {
            self.input_error = None;
            self.z_cancel = None;
            self.upload = None;
            self.progress = None;
            self.update_bytes(format!("\r\n{}\r\n", p.text).as_bytes());
        } else {
            self.progress = Some(p)
        }
        cx.notify();
    }
    pub(crate) fn offer_file(&mut self, files: &[std::path::PathBuf], cx: &mut Context<Self>) {
        if let Some(shell) = self.local_shell
            && self.connected
            && !files.is_empty()
        {
            let text = files
                .iter()
                .map(|p| quoted_path(shell, &p.to_string_lossy()))
                .collect::<Vec<_>>()
                .join(" ");
            self.send(text.into_bytes(), cx);
            return;
        }
        self.input_error = if !self.connected {
            Some(tr("请先连接会话").into())
        } else if self.busy() {
            Some(tr("会话被占用或已断开，无法发送文件").into())
        } else if self.serial_backspace.is_none() {
            Some(tr("SSH 会话暂不支持拖入本地路径").into())
        } else if files.len() != 1 {
            Some(tr("每次请拖入一个文件").into())
        } else if let Ok(meta) = files[0].metadata()
            && meta.is_file()
        {
            self.pending_file = Some(files[0].clone());
            cx.emit(FileOffer {
                name: files[0]
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                size: meta.len(),
            });
            None
        } else {
            Some(tr("无法读取本地文件路径").into())
        };
        cx.notify();
    }
    pub(crate) fn upload_file(&mut self, y: bool, z: bool, cx: &mut Context<Self>) {
        let Some(path) = self.pending_file.take() else {
            return;
        };
        if !self.connected || self.busy() {
            self.input_error = Some(tr("会话被占用或已断开，无法发送文件").into());
            cx.notify();
            return;
        }
        let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        if self
            .commands
            .try_send(Command::Upload(crate::transfer::Upload {
                path: path.clone(),
                y,
                z,
                cancel: cancel.clone(),
            }))
            .is_ok()
        {
            self.upload = Some(crate::transfer::Upload { path, y, z, cancel });
        } else {
            self.input_error = Some("文件发送队列不可用".into());
        }
        cx.notify();
    }
    pub fn update_bytes(&mut self, bytes: &[u8]) {
        self.hover_link = None;
        self.link_press = None;
        self.parser.advance(&mut *self.grid.borrow_mut(), bytes);
    }

    pub fn connected(&mut self, connected: bool) {
        self.generation = self.generation.wrapping_add(1);
        self.paste_pending = false;
        self.cancel_upload();
        self.z_cancel = None;
        self.upload = None;
        self.pending_file = None;
        self.progress = None;
        self.occupied = false;
        self.script_running = false;
        self.connected = connected;
        self.reset_ime();
        self.input_error = None;
        if connected {
            self.update_bytes(b"\x0f\x1b(B\x1b)B");
        }
    }

    pub fn configure(&mut self, settings: &crate::config::Settings, cx: &mut Context<Self>) {
        let fonts = cx.text_system().all_font_names();
        self.renderer.font_family = settings
            .font_family
            .split(',')
            .map(str::trim)
            .find(|candidate| {
                fonts
                    .iter()
                    .any(|font| font.eq_ignore_ascii_case(candidate))
            })
            .unwrap_or("Courier New")
            .to_owned();
        let appearance = settings.appearance();
        self.overlay_colors = OverlayColors::new(&appearance);
        self.renderer = TerminalRenderer::new(
            self.renderer.font_family.clone(),
            self.renderer.font_size,
            1.2,
            crate::themes::palette(&appearance),
        );
        self.gray_search = settings.terminal_theme == "gray";
        let base = settings.font_size.clamp(10, 32);
        if self.base_font_size != base {
            self.base_font_size = base;
            self.renderer.font_size = px(f32::from(base));
        }
        self.grid.borrow_mut().set_options(Config {
            scrolling_history: settings.scrollback_lines.min(100000),
            semantic_escape_chars: " ,.:;!?/\\|()[]{}<>+=-*\"'`~@#$%^&".into(),
            ..Config::default()
        });
        self.rules = Rc::new(
            settings
                .keyword_rules
                .iter()
                .filter(|r| r.enabled && !r.pattern.is_empty())
                .take(30)
                .filter_map(|r| Some((r.compile().ok()?, crate::themes::parse(&r.color)?)))
                .collect(),
        );
        self.copy_on_select = settings.copy_on_select;
        cx.notify();
    }

    pub fn cursor_position(&self) -> (usize, usize) {
        let grid = self.grid.borrow();
        let p = grid.grid().cursor.point;
        (p.line.0.max(0) as usize + 1, p.column.0 + 1)
    }
    pub fn connection_notice(&mut self, color: u8, text: &str) {
        self.parser = Processor::new();
        self.update_bytes(
            format!("\x0f\x1b(B\x1b)B\r\n\x1b[0;{color}m[ShellXu] {text}\x1b[0m\r\n").as_bytes(),
        );
        self.grid.borrow_mut().scroll_display(Scroll::Bottom);
    }
    pub fn clear(&mut self, cx: &mut Context<Self>) {
        self.search_match = None;
        self.search_failed = false;
        self.hover_link = None;
        self.link_press = None;
        self.wheel_remainder = 0.;
        self.scroll_drag = None;
        self.selecting = false;
        clear_grid(&mut self.grid.borrow_mut());
        cx.notify();
    }

    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        let mut grid = self.grid.borrow_mut();
        let start = CellPoint::new(grid.topmost_line(), Column(0));
        let end = CellPoint::new(grid.bottommost_line(), grid.last_column());
        let mut selection = Selection::new(SelectionType::Simple, start, Side::Left);
        selection.update(end, Side::Right);
        grid.selection = Some(selection);
        drop(grid);
        if self.copy_on_select {
            self.copy_selection(cx);
        }
        cx.notify();
    }

    pub fn open_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let input = if let Some(input) = &self.search_input {
            input.clone()
        } else {
            let input = cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder(tr("搜索终端内容…"))
                    .default_value(self.last_query.clone())
            });
            cx.subscribe_in(
                &input,
                window,
                |view, _, event: &InputEvent, _, cx| match event {
                    InputEvent::Change => {
                        view.search_match = None;
                        view.find(false, cx);
                    }
                    InputEvent::PressEnter { shift, .. } => view.find(*shift, cx),
                    _ => {}
                },
            )
            .detach();
            self.search_input = Some(input.clone());
            input
        };
        let focus = input.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        cx.notify();
    }

    fn close_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(input) = self.search_input.take() {
            self.last_query = input.read(cx).value().to_string();
        }
        self.search_match = None;
        self.search_failed = false;
        self.grid.borrow_mut().selection = None;
        self.focus(window, cx);
        cx.notify();
    }

    fn find(&mut self, backwards: bool, cx: &mut Context<Self>) {
        let Some(query) = self
            .search_input
            .as_ref()
            .map(|input| input.read(cx).value())
        else {
            return;
        };
        let mut grid = self.grid.borrow_mut();
        grid.selection = None;
        let bounded = query.chars().count() <= 1024;
        let matched = if !query.is_empty()
            && bounded
            && let Ok(mut regex) = RegexSearch::new(&literal_pattern(&query))
        {
            let direction = if backwards {
                Direction::Left
            } else {
                Direction::Right
            };
            let side = if backwards { Side::Right } else { Side::Left };
            let origin = match self.search_match.as_ref() {
                Some(previous) if backwards => previous.start().sub(&*grid, Boundary::None, 1),
                Some(previous) => previous.end().add(&*grid, Boundary::None, 1),
                None => CellPoint::new(
                    Line(-(grid.grid().display_offset() as i32)),
                    if backwards {
                        grid.last_column()
                    } else {
                        Column(0)
                    },
                ),
            };
            grid.search_next(&mut regex, origin, direction, side, None)
        } else {
            None
        };
        if let Some(result) = &matched {
            let mut selection = Selection::new(SelectionType::Simple, *result.start(), Side::Left);
            selection.update(*result.end(), Side::Right);
            grid.selection = Some(selection);
            grid.scroll_to_point(*result.start());
        }
        self.search_failed = !query.is_empty() && matched.is_none();
        self.search_match = matched;
        cx.notify();
    }

    pub(crate) fn send(&mut self, bytes: Vec<u8>, cx: &mut Context<Self>) -> bool {
        if self.occupied {
            self.input_error = Some(tr("会话由智能体控制，请先点击接管").into());
            cx.notify();
            return false;
        }
        if self.upload.is_some() || self.z_cancel.is_some() {
            if bytes == [3] {
                self.cancel_upload();
            } else {
                self.input_error = Some(tr("文件传输中，按 Ctrl+C 取消传输").into());
                cx.notify();
            }
            return false;
        }
        if !self.connected || bytes.is_empty() {
            return false;
        }
        if self.commands.try_send(Command::Input(bytes)).is_err() {
            self.input_error = Some("串口写入队列不可用，本次输入未发送".into());
        } else {
            self.input_error = None;
            let mut grid = self.grid.borrow_mut();
            grid.selection = None;
            grid.scroll_display(Scroll::Bottom);
        }
        cx.notify();
        self.input_error.is_none()
    }

    pub(crate) fn check_history(&mut self) -> (usize, bool) {
        let mut grid = self.grid.borrow_mut();
        let history = grid.history_size();
        grid.scroll_display(Scroll::Bottom);
        grid.scroll_display(Scroll::Delta(10));
        let moved = grid.grid().display_offset() == history.min(10);
        grid.scroll_display(Scroll::Bottom);
        (history, moved && grid.grid().display_offset() == 0)
    }

    pub fn copy_selection(&self, cx: &App) -> bool {
        if let Some(text) = self
            .grid
            .borrow()
            .selection_to_string()
            .filter(|text| !text.is_empty())
        {
            cx.write_to_clipboard(ClipboardItem::new_string(text));
            true
        } else {
            false
        }
    }

    pub fn paste_clipboard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.connected || self.paste_pending {
            return;
        }
        let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) else {
            return;
        };
        if text.encode_utf16().count() > 1024 * 1024 {
            self.input_error = Some(tr("单次粘贴最多支持 1 MB 文本").into());
            cx.notify();
            return;
        }
        if !text.contains(['\r', '\n']) {
            self.send(text.into_bytes(), cx);
            return;
        }
        let preview = paste_preview(&text);
        self.paste_pending = true;
        let generation = self.generation;
        let decision = window.prompt(
            PromptLevel::Warning,
            tr("多行文本可能立即执行命令，是否继续？"),
            Some(&preview),
            &[
                PromptButton::cancel(tr("取消")),
                PromptButton::ok(tr("粘贴")),
            ],
            cx,
        );
        cx.spawn(async move |terminal, cx| {
            let accepted = matches!(decision.await, Ok(1));
            let _ = terminal.update(cx, |view, cx| {
                if view.generation == generation {
                    view.paste_pending = false;
                    if accepted {
                        view.send(paste_bytes(&text), cx);
                    }
                }
            });
        })
        .detach();
    }

    fn reset_ime(&mut self) {
        self.shift_pending = None;
        self.shift_held = false;
        self.shift_sent = None;
        self.recent_preedit = None;
        self.preedit.clear();
        self.preedit_selection = 0..0;
    }
    fn shift_commit(
        &mut self,
        event: &gpui_kit::ModifiersChangedEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let m = event.modifiers;
        if self.shift_held == m.shift {
            return;
        }
        self.shift_held = m.shift;
        if !self.focus.is_focused(w)
            || self.input_blocked()
            || m.control
            || m.alt
            || m.platform
            || self.shift_pending.is_some()
        {
            return;
        }
        let Some((draft, at)) = self.recent_preedit.clone() else {
            return;
        };
        if self.preedit.is_empty() && at.elapsed().as_millis() > 500 {
            return;
        }
        let delay = cx
            .background_executor()
            .timer(std::time::Duration::from_millis(60));
        self.shift_pending = Some(cx.spawn_in(w, async move |weak, cx| {
            delay.await;
            let _ = cx.update(|w, cx| {
                weak.update(cx, |t, cx| {
                    t.shift_pending = None;
                    if t.focus.is_focused(w)
                        && w.is_window_active()
                        && !t.input_blocked()
                        && t.recent_preedit
                            .as_ref()
                            .is_some_and(|(text, _)| *text == draft)
                    {
                        t.preedit.clear();
                        t.preedit_selection = 0..0;
                        t.recent_preedit = None;
                        if t.send(draft.as_bytes().to_vec(), cx) {
                            t.shift_sent = Some((draft, std::time::Instant::now()));
                        }
                    }
                })
            });
        }));
    }
    fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = &event.keystroke;
        if key.key == "escape" {
            self.shift_pending = None;
            self.recent_preedit = None;
        }
        if !self.focus.is_focused(window) {
            if key.key == "escape" && self.search_input.is_some() {
                self.close_search(window, cx);
                cx.stop_propagation();
            }
            return;
        }
        if key.modifiers.control && !key.modifiers.shift && key.key == "a" {
            self.select_all(cx);
            cx.stop_propagation();
            return;
        }
        if key.modifiers.control && key.modifiers.shift && key.key == "c" {
            self.copy_selection(cx);
            cx.stop_propagation();
            return;
        }
        if key.modifiers.control && key.key == "v" || key.modifiers.shift && key.key == "insert" {
            self.paste_clipboard(window, cx);
            cx.stop_propagation();
            return;
        }
        let ordinary_text = !key.modifiers.control && !key.modifiers.alt && !key.modifiers.platform;
        if ordinary_text && (key.key_char.is_some() || key.key.chars().count() == 1) {
            return;
        }
        if !self.preedit.is_empty() && ordinary_text && key.key != "escape" {
            return;
        }
        let mode = *self.grid.borrow().mode();
        let bytes = if let Some(backspace) = self.serial_backspace
            && matches!(key.key.as_str(), "backspace" | "delete")
            && !key.modifiers.alt
        {
            Some(vec![backspace.code(key.modifiers.control)])
        } else if matches!(key.key.as_str(), "backspace" | "delete") && key.modifiers.control {
            Some(vec![8])
        } else {
            keystroke_to_bytes(key, mode)
        };
        if let Some(bytes) = bytes {
            self.send(bytes, cx);
            cx.stop_propagation();
        }
    }

    fn cell_at(&self, position: Point<Pixels>) -> Option<(CellPoint, Side)> {
        let geometry = (*self.geometry.borrow())?;
        let grid = self.grid.borrow();
        let x = (position.x - geometry.origin.x) / geometry.width;
        let y = (position.y - geometry.origin.y) / geometry.height;
        let col = x.clamp(0., grid.columns() as f32 - 0.01);
        let row = (y.floor() as i32).clamp(0, grid.screen_lines() as i32 - 1);
        Some((
            CellPoint::new(
                Line(row - grid.grid().display_offset() as i32),
                Column(col.floor() as usize),
            ),
            if col.fract() < 0.5 {
                Side::Left
            } else {
                Side::Right
            },
        ))
    }

    fn link_at(&self, cell: CellPoint) -> Option<(Range<usize>, String)> {
        if self.local_shell.is_none() {
            return None;
        }
        let grid = self.grid.borrow();
        if cell.line < grid.topmost_line()
            || cell.line > grid.bottommost_line()
            || cell.column.0 >= grid.columns()
        {
            return None;
        }
        let row = &grid.grid()[cell.line];
        let mut text = String::new();
        let mut offsets = Vec::with_capacity(grid.columns() + 1);
        for i in 0..grid.columns() {
            let c = &row[Column(i)];
            if c.flags
                .contains(alacritty_terminal::term::cell::Flags::WIDE_CHAR_SPACER)
            {
                offsets.push(*offsets.last().unwrap_or(&0));
                continue;
            }
            offsets.push(text.len());
            text.push(c.c);
            if let Some(marks) = c.zerowidth() {
                text.extend(marks.iter().copied());
            }
        }
        local_link(&text, &offsets, cell.column.0)
    }
    fn start_selection(
        &mut self,
        event: &MouseDownEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.focus(window, cx);
        if let Some((cell, side)) = self.cell_at(event.position) {
            self.link_press = if event.modifiers.control {
                self.link_at(cell).map(|(_, s)| (cell, s))
            } else {
                None
            };
            let kind = if event.modifiers.control {
                SelectionType::Block
            } else {
                match event.click_count {
                    2 => SelectionType::Semantic,
                    3.. => SelectionType::Lines,
                    _ => SelectionType::Simple,
                }
            };
            self.grid.borrow_mut().selection = Some(Selection::new(kind, cell, side));
            self.selecting = true;
            cx.notify();
        }
    }

    fn extend_selection(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        if self.selecting
            && let Some((cell, side)) = self.cell_at(position)
            && let Some(selection) = self.grid.borrow_mut().selection.as_mut()
        {
            selection.update(cell, side);
            cx.notify();
        }
    }

    fn scroll(&mut self, event: &ScrollEvent, _: &mut Window, cx: &mut Context<Self>) {
        self.link_press = None;
        if self.hover_link.take().is_some() {
            cx.notify();
        }
        let dy = match event.delta {
            ScrollDelta::Lines(d) => d.y,
            ScrollDelta::Pixels(d) => f32::from(d.y),
        };
        if event.modifiers.control {
            cx.stop_propagation();
            self.wheel_remainder = 0.;
            let old = f32::from(self.renderer.font_size) as u16;
            let next = zoom_size(old, dy);
            if next != old {
                self.renderer.font_size = px(next as f32);
                cx.notify();
            }
            return;
        }
        if self.wheel_remainder * dy < 0. {
            self.wheel_remainder = 0.;
        }
        let height = self
            .geometry
            .borrow()
            .map(|v| f32::from(v.height))
            .unwrap_or(18.);
        self.wheel_remainder += match event.delta {
            // GPUI already applies the Windows wheel line count.
            ScrollDelta::Lines(delta) => delta.y,
            ScrollDelta::Pixels(delta) => f32::from(delta.y) / height,
        };
        let lines = self.wheel_remainder.trunc() as i32;
        self.wheel_remainder -= lines as f32;
        if lines != 0 {
            self.grid.borrow_mut().scroll_display(Scroll::Delta(lines));
            cx.notify();
        }
    }
}

impl Render for Terminal {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.focus.is_focused(window) || !window.is_window_active() {
            self.reset_ime();
        }
        let rules = self.rules.clone();
        let overlay = self.overlay_colors;
        let hovered = self.hover_link.clone();
        let grid = self.grid.clone();
        let geometry = self.geometry.clone();
        let focus = self.focus.clone();
        let entity = cx.entity();
        let commands = self.commands.clone();
        let mut renderer = self.renderer.clone();
        let (history, offset, visible) = {
            let g = grid.borrow();
            (
                g.history_size(),
                g.grid().display_offset(),
                g.screen_lines(),
            )
        };
        let height = self
            .geometry
            .borrow()
            .map(|g| f32::from(g.viewport))
            .unwrap_or(0.);
        let thumb = (height * visible as f32 / (visible + history) as f32)
            .max(64.)
            .min(height);
        let travel = (height - thumb).max(1.);
        let top = (height - thumb) * (1. - offset as f32 / history.max(1) as f32);

        let mix = |weight: f32| {
            let mut base = crate::themes::rgb(0x272822);
            let ink = crate::themes::rgb(0xfdfff1);
            base.r += (ink.r - base.r) * weight;
            base.g += (ink.g - base.g) * weight;
            base.b += (ink.b - base.b) * weight;
            base
        };
        let active = self.scroll_drag.is_some();
        let origin = self
            .geometry
            .borrow()
            .map(|g| f32::from(g.origin.y))
            .unwrap_or_default();
        let preedit = self.preedit.clone();
        let selection = self.preedit_selection.clone();
        let padding = Edges {
            top: px(0.),
            right: px(13.),
            bottom: px(0.),
            left: px(8.),
        };

        let zoom = f32::from(self.renderer.font_size) as u16;
        let search = self.search_input.as_ref().map(|input| {
            use crate::icons::icon;
            let chrome = |normal, gray| {
                if self.gray_search {
                    crate::themes::color(gray)
                } else {
                    normal
                }
            };
            let panel = gpui_kit::rgb(chrome(0x202a38, 0x34352d));
            let muted = chrome(0x8194ae, 0xfdfff1);
            let focused = input.read(cx).focus_handle(cx).is_focused(window);
            div()
                .absolute()
                .right(px(15.))
                .top(px(7.))
                .max_w_full()
                .flex()
                .items_center()
                .gap(px(6.))
                .px(px(7.))
                .py(px(5.))
                .border_1()
                .border_color(gpui_kit::rgb(chrome(0x3a485e, 0x55564b)))
                .rounded(px(6.))
                .shadow_lg()
                .bg(panel)
                .occlude()
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
                .child(icon("Search", 15., muted))
                .child(
                    div()
                        .w(px(185.))
                        .min_w(px(0.))
                        .h(px(26.))
                        .border_1()
                        .border_color(gpui_kit::rgb(if focused {
                            0x5cd6b8
                        } else {
                            crate::themes::color(0x1f201b)
                        }))
                        .rounded(px(5.))
                        .flex()
                        .items_center()
                        .bg(crate::themes::rgb(0x1f201b))
                        .text_color(crate::themes::rgb(0xfdfff1))
                        .text_size(px(12.))
                        .child(Input::new(input).appearance(false).bordered(false)),
                )
                .children(self.search_failed.then(|| {
                    div()
                        .whitespace_nowrap()
                        .text_size(px(11.))
                        .text_color(crate::themes::rgb(0xf0a0a9))
                        .child(tr("无匹配"))
                }))
                .children(
                    [
                        ("find-previous", "ArrowUp"),
                        ("find-next", "ArrowDown"),
                        ("close-terminal-search", "X"),
                    ]
                    .into_iter()
                    .map(|(id, glyph)| {
                        div()
                            .id(id)
                            .size(px(24.))
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(4.))
                            .cursor_pointer()
                            .hover(|s| s.bg(gpui_kit::rgb(0x364258)))
                            .child(icon(glyph, 16., muted))
                            .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                if glyph == "X" {
                                    v.close_search(w, cx)
                                } else {
                                    v.find(glyph == "ArrowUp", cx);
                                    if let Some(input) = &v.search_input {
                                        w.focus(&input.read(cx).focus_handle(cx), cx);
                                    }
                                }
                            }))
                    }),
                )
        });

        div()
            .size_full()
            .flex()
            .flex_col()
            .relative()
            .id(("terminal-surface", cx.entity_id()))
            .on_hover(cx.listener(|v, inside: &bool, _, cx| {
                if !inside {
                    v.link_press = None;
                    if v.hover_link.take().is_some() {
                        cx.notify();
                    }
                }
            }))
            .when(hovered.is_some(), |s| s.cursor_pointer())
            .track_focus(&self.focus)
            .on_drop(
                cx.listener(|t, files: &gpui_kit::ExternalPaths, _, cx| t.offer_file(&files.0, cx)),
            )
            .on_modifiers_changed(cx.listener(Self::shift_commit))
            .on_key_down(cx.listener(Self::on_key))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::start_selection))
            .on_mouse_down(
                MouseButton::Right,
                cx.listener(|view, _: &MouseDownEvent, window, cx| {
                    view.focus(window, cx);
                    view.paste_clipboard(window, cx);
                }),
            )
            .on_mouse_move(cx.listener(move |view, event: &MouseMoveEvent, _, cx| {
                if let Some((y, start)) = view.scroll_drag {
                    if event.dragging() {
                        let target = (start as f32
                            - (f32::from(event.position.y) - y) * history as f32 / travel)
                            .round()
                            .clamp(0., history as f32) as i32;
                        view.grid
                            .borrow_mut()
                            .scroll_display(Scroll::Delta(target - offset as i32));
                        cx.notify();
                        return;
                    } else {
                        view.scroll_drag = None;
                    }
                }
                if event.dragging() {
                    if view.link_press.as_ref().is_some_and(|(p, _)| {
                        view.cell_at(event.position)
                            .is_none_or(|(pos, _)| pos != *p)
                    }) {
                        view.link_press = None;
                    }
                    view.extend_selection(event.position, cx);
                } else {
                    if view.local_shell.is_some() {
                        let next = view.cell_at(event.position).and_then(|(cell, _)| {
                            view.link_at(cell).map(|(range, _)| (cell.line, range))
                        });
                        if next != view.hover_link {
                            view.hover_link = next;
                            cx.notify();
                        }
                    }
                    view.selecting = false;
                }
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|view, event: &MouseUpEvent, _, cx| {
                    if view.scroll_drag.take().is_some() {
                        cx.notify();
                        return;
                    }
                    if let Some((start, target)) = view.link_press.take()
                        && view.selecting
                        && event.modifiers.control
                        && view
                            .cell_at(event.position)
                            .is_some_and(|(p, _)| p == start)
                        && view.link_at(start).is_some_and(|(_, s)| s == target)
                    {
                        view.selecting = false;
                        view.grid.borrow_mut().selection = None;
                        if target.as_bytes().get(1) != Some(&b':')
                            || std::path::Path::new(&target).exists()
                        {
                            cx.open_url(&target);
                        } else {
                            view.input_error = Some(format!("{}: {target}", tr("路径不存在")));
                        }
                        cx.notify();
                        return;
                    }
                    let selecting = view.selecting;
                    view.extend_selection(event.position, cx);
                    view.selecting = false;
                    if selecting && view.copy_on_select {
                        view.copy_selection(cx);
                    }
                }),
            )
            .on_scroll(cx.listener(Self::scroll))
            .child(
                canvas(
                    |_, _, _| (),
                    move |bounds, _, window, cx| {
                        window.handle_input(&focus, ElementInputHandler::new(bounds, entity), cx);
                        renderer.measure_cell(window);
                        // xterm uses whole physical pixels for the glyph box and scaled row.
                        let scale = window.scale_factor();
                        let glyph = (f32::from(renderer.cell_height) * scale
                            / renderer.line_height_multiplier)
                            .floor();
                        renderer.cell_height =
                            px((glyph * renderer.line_height_multiplier).floor() / scale);
                        let width = renderer.cell_width.max(px(1.));
                        let height = renderer.cell_height.max(px(1.));
                        *geometry.borrow_mut() = Some(Geometry {
                            viewport: bounds.size.height,
                            origin: point(
                                bounds.origin.x + padding.left,
                                bounds.origin.y + padding.top,
                            ),
                            width,
                            height,
                        });
                        let cols = ((bounds.size.width - padding.left - padding.right) / width)
                            .floor()
                            .max(2.) as usize;
                        let rows = ((bounds.size.height - padding.top - padding.bottom) / height)
                            .floor()
                            .max(2.) as usize;
                        let mut grid = grid.borrow_mut();
                        if grid.columns() != cols || grid.screen_lines() != rows {
                            grid.resize(GridSize { cols, rows });
                            let _ = commands.try_send(Command::Resize {
                                columns: cols.min(u16::MAX as usize) as u16,
                                rows: rows.min(u16::MAX as usize) as u16,
                            });
                        }
                        // Apply highlights only for this paint. Preserve the original ANSI cells.
                        let mut restore = Vec::new();
                        if !rules.is_empty()
                            && !grid
                                .mode()
                                .contains(alacritty_terminal::term::TermMode::ALT_SCREEN)
                        {
                            let offset = grid.grid().display_offset() as i32;
                            let mut line = String::new();
                            let mut positions = Vec::new();
                            for y in 0..grid.screen_lines() {
                                line.clear();
                                positions.clear();
                                for x in 0..grid.columns() {
                                    let p = CellPoint::new(Line(y as i32 - offset), Column(x));
                                    let cell = &grid.grid()[p];
                                    if cell.flags.contains(
                                        alacritty_terminal::term::cell::Flags::WIDE_CHAR_SPACER,
                                    ) {
                                        continue;
                                    }
                                    positions.push((line.len(), p));
                                    line.push(cell.c);
                                }
                                for (re, color) in rules.iter() {
                                    for hit in re.find_iter(&line) {
                                        let [_, r, g, b] = color.to_be_bytes();
                                        for &(_, p) in positions
                                            [positions.partition_point(|v| v.0 < hit.start())..]
                                            .iter()
                                            .take_while(|v| v.0 < hit.end())
                                        {
                                            let cell = &mut grid.grid_mut()[p];
                                            restore.push((p, cell.fg));
                                            cell.fg = Color::Spec(Rgb { r, g, b });
                                        }
                                    }
                                }
                            }
                        }
                        let mut underline = Vec::new();
                        if let Some((line, range)) = &hovered
                            && *line >= grid.topmost_line()
                            && *line <= grid.bottommost_line()
                        {
                            for x in range.clone().take_while(|x| *x < cols) {
                                let p = CellPoint::new(*line, Column(x));
                                let cell = &mut grid.grid_mut()[p];
                                underline.push((p, cell.flags));
                                cell.flags
                                    .insert(alacritty_terminal::term::cell::Flags::UNDERLINE);
                            }
                        }
                        let solid = focus.is_focused(window);
                        let hollow = overlay.paint(&mut grid, !preedit.is_empty(), solid, |grid| {
                            renderer.paint(
                                bounds,
                                padding,
                                grid,
                                window,
                                cx,
                                // Some with empty text suppresses the stock cursor without painting preedit.
                                Some((preedit.as_str(), Some(&selection))),
                            )
                        });
                        if let Some(p) = hollow
                            && let Color::Spec(Rgb { r, g, b }) = overlay.cursor.1
                        {
                            let rect = gpui_kit::Bounds::new(
                                point(
                                    bounds.origin.x + padding.left + width * p.column.0 as f32,
                                    bounds.origin.y + padding.top + height * p.line.0 as f32,
                                ),
                                size(width, height),
                            );
                            window.paint_quad(gpui_kit::outline(
                                rect,
                                gpui_kit::rgb(u32::from_be_bytes([0, r, g, b])),
                                gpui_kit::BorderStyle::Solid,
                            ));
                        }
                        for (p, flags) in underline {
                            grid.grid_mut()[p].flags = flags;
                        }
                        for (p, color) in restore.into_iter().rev() {
                            grid.grid_mut()[p].fg = color;
                        }
                    },
                )
                .w_full()
                .flex_1(),
            )
            .children((height > 0.).then(|| {
                div()
                    .id("scroll-track")
                    .absolute()
                    .right(px(1.))
                    .top_0()
                    .w(px(12.))
                    .h(px(height))
                    .rounded(px(8.))
                    .bg(mix(0.08))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |v, e: &MouseDownEvent, _, cx| {
                            cx.stop_propagation();
                            let page = if f32::from(e.position.y) - origin < top {
                                Scroll::PageUp
                            } else {
                                Scroll::PageDown
                            };
                            v.grid.borrow_mut().scroll_display(page);
                            cx.notify()
                        }),
                    )
                    .child(
                        div()
                            .id("scroll-thumb")
                            .absolute()
                            .top(px(top))
                            .w(px(12.))
                            .h(px(thumb))
                            .rounded(px(8.))
                            .bg(mix(if active { 0.55 } else { 0.4 }))
                            .hover(move |s| s.bg(mix(0.55)))
                            .on_mouse_down(
                                MouseButton::Left,
                                cx.listener(move |v, e: &MouseDownEvent, _, cx| {
                                    v.scroll_drag = Some((e.position.y.into(), offset));
                                    cx.stop_propagation();
                                    cx.notify();
                                }),
                            ),
                    )
            }))
            .children((offset > 0).then(|| {
                div()
                    .absolute()
                    .left_0()
                    .right_0()
                    .bottom(px(if self.progress.is_some() { 60. } else { 15. }))
                    .flex()
                    .justify_center()
                    .child(
                        div()
                            .id("scroll-to-live")
                            .cursor_pointer()
                            .px(px(12.))
                            .py(px(7.))
                            .rounded(px(6.))
                            .shadow_md()
                            .border_1()
                            .border_color(gpui_kit::rgb(0x43556d))
                            .text_size(px(11.))
                            .line_height(px(16.))
                            .text_color(gpui_kit::rgb(0xb9c8da))
                            .bg(gpui_kit::rgba(0x243244e8))
                            .hover(|s| {
                                s.bg(gpui_kit::rgb(0x304258))
                                    .text_color(gpui_kit::rgb(0xffffff))
                            })
                            .child(tr("日志继续接收中 · 回到底部"))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(cx.listener(|t, _: &ClickEvent, w, cx| {
                                t.wheel_remainder = 0.;
                                t.scroll_drag = None;
                                t.grid.borrow_mut().scroll_display(Scroll::Bottom);
                                t.focus(w, cx);
                                cx.notify()
                            })),
                    )
            }))
            .children(search)
            .children((zoom != self.base_font_size).then(|| {
                div()
                    .absolute()
                    .right(px(17.))
                    .bottom(px(13.))
                    .px(px(8.))
                    .py(px(5.))
                    .text_size(px(11.))
                    .rounded(px(6.))
                    .shadow_md()
                    .border_1()
                    .border_color(gpui_kit::rgb(0x43556d))
                    .text_color(gpui_kit::rgb(0xb9c8da))
                    .bg(gpui_kit::rgba(0x243244e8))
                    .child(format!("{zoom}px"))
            }))
            .children(
                (self.serial_backspace.is_some() || self.local_shell.is_some()).then(|| {
                    div()
                        .id("serial-file-target")
                        .absolute()
                        .inset_0()
                        .flex()
                        .items_center()
                        .justify_center()
                        .opacity(0.)
                        .drag_over::<gpui_kit::ExternalPaths>(|s, _, _, _| s.opacity(1.))
                        .rounded(px(9.))
                        .border_2()
                        .border_color(gpui_kit::rgb(0x63dbba))
                        .bg(gpui_kit::rgba(0x10251fe8))
                        .text_color(gpui_kit::rgb(0x8ce7cf))
                        .text_size(px(15.))
                        .child(tr(if self.local_shell.is_some() {
                            "松开以插入引用后的本地路径"
                        } else {
                            "松开发送文件到串口"
                        }))
                }),
            )
            .children(self.progress.as_ref().map(|p| {
                use crate::{
                    icons::icon,
                    themes::{color, rgb},
                    transfer::size_label,
                };
                let accent = color(0xa6e22e);
                let mix = |percent: u32| {
                    let base = color(0x22231e);
                    gpui_kit::rgb(
                        [0, 8, 16]
                            .into_iter()
                            .map(|shift| {
                                ((((base >> shift) & 255u32) * (100 - percent)
                                    + ((accent >> shift) & 255u32) * percent)
                                    / 100)
                                    << shift
                            })
                            .sum::<u32>(),
                    )
                };
                let stat = |s: String| div().relative().flex_none().whitespace_nowrap().child(s);
                div()
                    .absolute()
                    .bottom(px(8.))
                    .left(px(8.))
                    .right(px(8.))
                    .bg(mix(6))
                    .px(px(14.))
                    .py(px(8.))
                    .min_h(px(42.))
                    .child(
                        div()
                            .absolute()
                            .left_0()
                            .top_0()
                            .h_full()
                            .w(gpui_kit::relative(p.fraction))
                            .bg(gpui_kit::rgba((accent << 8) | 46)),
                    )
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap(px(12.))
                    .rounded(px(7.))
                    .border_1()
                    .border_color(mix(55))
                    .overflow_hidden()
                    .text_size(px(14.))
                    .line_height(px(22.))
                    .text_color(rgb(0xfdfff1))
                    .child(icon("FileText", 18., 0xa6e22e))
                    .children(
                        p.serial
                            .as_ref()
                            .map(|a| stat(a.port.clone()).font_weight(gpui_kit::FontWeight::BOLD)),
                    )
                    .child(
                        div().relative().flex_1().min_w(px(100.)).truncate().child(
                            p.serial
                                .as_ref()
                                .map(|a| format!("{} · {}", tr("上传"), a.name))
                                .unwrap_or_else(|| p.text.clone()),
                        ),
                    )
                    .child(
                        stat(format!("{:.0}%", p.fraction * 100.))
                            .font_weight(gpui_kit::FontWeight::BOLD)
                            .text_color(rgb(0xa6e22e)),
                    )
                    .children(p.serial.iter().flat_map(|a| {
                        [
                            stat(format!("{} / {}", size_label(a.done), size_label(a.total))),
                            stat(format!("{}/sec", size_label(a.rate))),
                            stat(format!(
                                "{:02}:{:02}:{:02}",
                                a.secs / 3600,
                                a.secs / 60 % 60,
                                a.secs % 60
                            )),
                            stat(format!("{} Errors", a.errors)).text_color(rgb(0xc7c9bb)),
                            stat(
                                tr(if a.waiting {
                                    "等待接收端"
                                } else {
                                    "传输中"
                                })
                                .to_owned(),
                            ),
                        ]
                    }))
                    .child(
                        div()
                            .border_l_1()
                            .border_color(rgb(0x55564b))
                            .pl(px(11.))
                            .flex_none()
                            .id("transfer-cancel")
                            .relative()
                            .cursor_pointer()
                            .child(format!("{} (Ctrl+C)", tr("取消")))
                            .on_click(cx.listener(|t, _: &ClickEvent, _, cx| {
                                t.cancel_upload();
                                cx.notify()
                            })),
                    )
            }))
            .children(self.input_error.as_ref().map(|message| {
                div()
                    .px_3()
                    .py_1()
                    .text_color(gpui_kit::rgb(0xffaa80))
                    .child(message.clone())
            }))
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        self.cancel_upload();
    }
}
fn local_link(text: &str, offsets: &[usize], column: usize) -> Option<(Range<usize>, String)> {
    static LINKS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r#"(?i)https?://[^\s<>'"]+|[a-z]:\\[^\r\n<>|"]+"#).unwrap()
    });
    let byte = *offsets.get(column)?;
    for m in LINKS.find_iter(text) {
        let s = m.as_str().trim_end();
        let end = m.start() + s.len();
        if m.start() <= byte && byte < end && s.len() <= 4096 {
            let left = offsets.partition_point(|&i| i < m.start());
            let right = offsets.partition_point(|&i| i < end);
            return Some((left..right, s.to_owned()));
        }
    }
    None
}
#[test]
fn terminal_links_respect_cells_and_ignore_untrusted_schemes() {
    let text = "你 https://example.org/test  ";
    let mut offsets = vec![0];
    offsets.extend(text.char_indices().map(|(i, _)| i));
    assert_eq!(
        local_link(text, &offsets, 3),
        Some((3..27, "https://example.org/test".into()))
    );
    assert!(local_link(text, &offsets, 1).is_none());
    let path = r"C:\My Files\readme.txt  ";
    assert_eq!(
        local_link(path, &(0..path.len()).collect::<Vec<_>>(), 4)
            .unwrap()
            .1,
        path.trim()
    );
    assert!(local_link("javascript:bad", &[0], 0).is_none());
}
fn literal_pattern(query: &str) -> String {
    let mut pattern = String::from("(?i)");
    for char in query.chars() {
        if "\\.^$|?*+()[]{}".contains(char) {
            pattern.push('\\');
        }
        pattern.push(char);
    }
    pattern
}

fn paste_preview(text: &str) -> String {
    let mut characters = text.chars();
    let mut preview: String = characters.by_ref().take(1500).collect();
    if characters.next().is_some() {
        preview.push_str(tr("\n…（预览已截断）"));
    }
    preview
}

fn paste_bytes(text: &str) -> Vec<u8> {
    text.replace("\r\n", "\n").replace('\n', "\r").into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_paste_normalizes_line_breaks_without_adding_a_trailing_enter() {
        assert_eq!(
            paste_bytes("你好\r\n第二行\n第三行\r最后一行"),
            "你好\r第二行\r第三行\r最后一行".as_bytes()
        );
        assert!(paste_preview(&"中".repeat(1501)).starts_with(&"中".repeat(1500)));
    }

    #[test]
    fn terminal_search_treats_punctuation_as_literal_text() {
        assert_eq!(
            literal_pattern("C:\\log[1].txt+"),
            r"(?i)C:\\log\[1\]\.txt\+"
        );
        assert!(RegexSearch::new(&literal_pattern("中文[OK]?")).is_ok());
    }
}

impl EntityInputHandler for Terminal {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let units: Vec<_> = self.preedit.encode_utf16().collect();
        let start = range.start.min(units.len());
        let end = range.end.clamp(start, units.len());
        *adjusted = Some(start..end);
        Some(String::from_utf16_lossy(&units[start..end]))
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        Some(UTF16Selection {
            range: self.preedit_selection.clone(),
            reversed: false,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        (!self.preedit.is_empty()).then(|| 0..self.preedit.encode_utf16().count())
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if let Some((_, at)) = &mut self.recent_preedit {
            *at = std::time::Instant::now();
        }
        self.preedit.clear();
        self.preedit_selection = 0..0;
        cx.notify();
    }

    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Windows can deliver a pending text callback after focus moved to a dialog.
        if !self.focus.is_focused(window) {
            self.reset_ime();
            cx.notify();
            return;
        }
        self.preedit.clear();
        self.preedit_selection = 0..0;
        if !text.is_empty() {
            self.shift_pending = None;
            self.recent_preedit = None;
            if !self
                .shift_sent
                .take()
                .is_some_and(|(sent, at)| sent == text && at.elapsed().as_millis() <= 250)
            {
                self.send(text.as_bytes().to_vec(), cx);
            }
        }
        cx.notify();
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        selected: Option<Range<usize>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        // Windows can deliver a pending text callback after focus moved to a dialog.
        if !self.focus.is_focused(window) {
            self.reset_ime();
            cx.notify();
            return;
        }
        if !text.is_empty() {
            self.shift_pending = None;
            self.shift_sent = None;
            self.recent_preedit = text
                .bytes()
                .all(|b| b.is_ascii_alphabetic() || b == 39)
                .then(|| (text.to_owned(), std::time::Instant::now()));
        }
        self.preedit = text.into();
        let end = text.encode_utf16().count();
        self.preedit_selection = selected.unwrap_or(end..end);
        cx.notify();
    }

    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        _: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        let geometry = (*self.geometry.borrow())?;
        let grid = self.grid.borrow();
        let cursor = grid.grid().cursor.point;
        let row = (cursor.line.0 + grid.grid().display_offset() as i32)
            .clamp(0, grid.screen_lines() as i32 - 1);
        Some(Bounds {
            origin: point(
                geometry.origin.x + geometry.width * cursor.column.0 as f32,
                geometry.origin.y + geometry.height * row as f32,
            ),
            size: size(geometry.width, geometry.height),
        })
    }

    fn character_index_for_point(
        &mut self,
        _: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}
