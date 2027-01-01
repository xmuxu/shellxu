use super::*;
use crate::{
    automation::{self, Update},
    locale::tr,
    themes::rgb,
};
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::{
    ClickEvent, Div, PathPromptOptions, StatefulInteractiveElement,
    component::input::{Input, Textarea},
};
use std::path::{Path, PathBuf};

const OUTPUT_LINE_HEIGHT: f32 = 20.;
fn append_output(output: &mut String, text: &str) -> usize {
    output.push_str(text);
    let cut = output.ceil_char_boundary(output.len().saturating_sub(128 * 1024));
    let tail = &output[cut..];
    let start = cut
        + tail
            .strip_suffix('\n')
            .unwrap_or(tail)
            .rmatch_indices('\n')
            .nth(999)
            .map_or(0, |(i, _)| i + 1);
    if start == 0 {
        return 0;
    }
    let removed = output[..start].bytes().filter(|b| *b == b'\n').count();
    output.drain(..start);
    if output.capacity() > 256 * 1024 {
        output.shrink_to_fit();
    }
    removed
}

#[test]
fn output_keeps_latest_lines_and_bounds_long_utf8() {
    let mut out = String::new();
    assert_eq!(append_output(&mut out, &"中文\r\n".repeat(1000)), 0);
    assert_eq!(append_output(&mut out, "new"), 1);
    assert_eq!(append_output(&mut out, " line\n"), 0);
    assert_eq!(out.lines().count(), 1000);
    assert!(out.ends_with("new line\n"));
    append_output(&mut out, &"测".repeat(100000));
    assert!(out.len() <= 128 * 1024 && out.ends_with('测'));
}

struct Completed {
    id: String,
    label: String,
    output: String,
}
pub(super) struct Editor {
    completed: std::collections::VecDeque<Completed>,
    feedback: Option<&'static str>,
    selected: String,
    scroll: gpui_kit::ScrollHandle,
    name: Entity<InputState>,
    menu: Option<&'static str>,
    path: PathBuf,
    saved: String,
    code: Entity<TextareaState>,
    interval: Entity<InputState>,
    pub(super) target: usize,
    py: bool,
    python_probe: u64,
    python_status: Option<Result<(PathBuf, String), String>>,
}
fn stem(path: &Path) -> String {
    path.file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}
fn editor_name(path: &Path) -> String {
    if path.as_os_str().is_empty() {
        tr("新建脚本").into()
    } else {
        stem(path)
    }
}
pub(super) fn script_label(path: &Path, files: &[PathBuf]) -> String {
    let Some(name) = path.file_name() else {
        return tr("新建脚本（未保存）").into();
    };
    if files
        .iter()
        .any(|other| other != path && other.file_name() == Some(name))
    {
        format!(
            "{} · {}",
            name.to_string_lossy(),
            path.parent().unwrap_or(Path::new("")).display()
        )
    } else {
        name.to_string_lossy().into_owned()
    }
}
#[test]
fn distinguishes_same_name_script_sources() {
    let files = [
        PathBuf::from("a/run.py"),
        PathBuf::from("b/run.py"),
        PathBuf::from("c/test.ps1"),
    ];
    assert_ne!(
        script_label(&files[0], &files),
        script_label(&files[1], &files)
    );
    assert_eq!(script_label(&files[2], &files), "test.ps1");
}
fn interval_ms(text: &str) -> Option<u64> {
    text.parse::<u64>().ok().filter(|ms| *ms <= 60000)
}
#[test]
fn interval_limits() {
    assert_eq!(interval_ms("0"), Some(0));
    assert_eq!(interval_ms("60000"), Some(60000));
    for s in ["", "-1", "60001", "1.5", "abc"] {
        assert_eq!(interval_ms(s), None)
    }
}
impl Editor {
    pub(super) fn select_run(&mut self, id: String) {
        self.feedback = None;
        self.selected = id;
        self.scroll.scroll_to_bottom();
    }
    pub(super) fn clear_runs(&mut self) {
        self.completed.clear();
        self.menu = None;
    }
    fn finish(&mut self, job: &automation::Job, session: &str, text: String, msg: &str) {
        let status = match msg {
            "已停止" => "已停止",
            "退出码 0" => "已完成",
            _ => "失败",
        };
        while self.completed.len() >= 6 {
            self.completed.pop_front();
        }
        self.completed.push_back(Completed {
            id: job.id.clone(),
            label: format!("{} · {} ({})", session, job.name, tr(status)),
            output: text,
        });
    }

    pub(super) fn dismiss(&mut self) -> bool {
        self.menu.take().is_some()
    }
    fn renamed(&self, cx: &Context<Workspace>) -> bool {
        self.name.read(cx).value().trim() != editor_name(&self.path)
    }
}
fn example(py: bool) -> &'static str {
    if py {
        r#"# Python 3.7+
from time import sleep

for i in range(1, 4):
    SendCommand("status {}".format(i))
    print("第 {} 次发送 status".format(i))
    sleep(1)
"#
    } else {
        r#"# PowerShell 5.1 脚本（Windows PowerShell）
# 变量赋值：设置最多查询次数
$maxChecks = 5

# 循环：依次发送状态查询
for ($i = 1; $i -le $maxChecks; $i++) {
  SendCommand "status $i"
  Write-Output "第 $i 次发送 status $i"

  # 等待：两次命令之间暂停 1 秒
  Start-Sleep -Milliseconds 1000

  # 条件判断与退出循环
  if ($i -ge 3) {
    Write-Output "已查询 3 次，退出循环"
    break
  }
}

# 退出：结束整个脚本
exit 0"#
    }
}
pub(super) fn source(path: &Path) -> Result<String, String> {
    if !matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(str::to_lowercase)
            .as_deref(),
        Some("ps1" | "py")
    ) {
        return Err("请选择 .ps1 或 .py 文件".into());
    }
    if !path.is_file() || path.metadata().map_err(|e| e.to_string())?.len() > 1048576 {
        return Err("脚本不存在或超过 1 MiB".into());
    }
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}
impl Workspace {
    fn probe_python(&mut self, manual: Option<PathBuf>, cx: &mut Context<Self>) {
        let Some(d) = self.editor.as_mut().filter(|d| d.py) else {
            return;
        };
        d.python_probe = d.python_probe.wrapping_add(1);
        let generation = d.python_probe;
        d.python_status = None;
        let path = manual
            .clone()
            .unwrap_or_else(|| self.config.settings.python.clone());
        let probe = cx
            .background_executor()
            .spawn(async move { automation::find_python(&path) });
        cx.spawn(async move |weak, cx| {
            let result = probe.await;
            let _ = weak.update(cx, |v, cx| {
                let Some(d) = v
                    .editor
                    .as_mut()
                    .filter(|d| d.python_probe == generation && d.py)
                else {
                    return;
                };
                let success = result.is_ok();
                d.python_status = Some(result);
                if success && let Some(p) = manual {
                    v.change_settings(cx, |s| s.python = p)
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify()
    }
    pub(super) fn open_editor(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        let selected = self
            .sessions
            .iter()
            .filter(|s| s.job.is_some())
            .min_by_key(|s| s.id != self.active)
            .and_then(|s| s.job.as_ref())
            .map(|j| j.id.clone())
            .unwrap_or_default();
        let fallback = self
            .sessions
            .iter()
            .filter(|s| s.status == Status::Connected)
            .min_by_key(|s| s.id != self.active)
            .map(|s| s.id)
            .unwrap_or(self.active);
        if let Some(d) = &mut self.editor {
            d.select_run(selected);
            d.menu = None;
            if !self
                .sessions
                .iter()
                .any(|s| s.id == d.target && s.status == Status::Connected)
            {
                d.target = fallback;
            }
            self.probe_python(None, cx);
            return;
        }
        let target = fallback;
        let interval = self.config.settings.script_interval.to_string();
        let path = self
            .config
            .settings
            .script_files
            .iter()
            .find(|p| p.is_file())
            .cloned()
            .unwrap_or_default();
        let (path, saved) = if path.as_os_str().is_empty() {
            (path, example(false).into())
        } else {
            match source(&path) {
                Ok(text) => (path, text),
                Err(err) => {
                    self.operation_error = Some(err);
                    (PathBuf::new(), example(false).into())
                }
            }
        };
        let py = path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("py"));
        let code = cx.new(|cx| {
            TextareaState::new(w, cx)
                .rows(10)
                .default_value(saved.clone())
        });
        cx.subscribe(&code, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();
        let name = cx.new(|cx| InputState::new(w, cx).default_value(editor_name(&path)));
        cx.subscribe(&name, |_, _, _: &InputEvent, cx| cx.notify())
            .detach();
        let interval = cx.new(|cx| InputState::new(w, cx).default_value(interval));
        cx.subscribe(&interval, |v, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                if let Some(ms) = interval_ms(input.read(cx).value().as_ref())
                    && ms != v.config.settings.script_interval
                {
                    v.change_settings(cx, |s| s.script_interval = ms)
                }
                cx.notify()
            }
        })
        .detach();
        self.editor = Some(Editor {
            feedback: None,
            selected,
            scroll: gpui_kit::ScrollHandle::new(),
            completed: Default::default(),
            name,
            menu: None,
            target,
            interval,
            path,
            saved,
            code,
            py,
            python_probe: 0,
            python_status: None,
        });
        self.probe_python(None, cx);
    }
    fn remember_script(&mut self, path: PathBuf, cx: &mut Context<Self>) {
        self.change_settings(cx, |s| {
            s.automation_last_script = if path
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("py"))
            {
                format!("{}.py", stem(&path))
            } else {
                stem(&path)
            };
            s.script_files.retain(|p| p != &path && p.is_file());
            s.script_files.insert(0, path);
            s.script_files.truncate(30);
        })
    }
    fn load_script(&mut self, path: PathBuf, w: &mut Window, cx: &mut Context<Self>) {
        let Some(d) = &mut self.editor else { return };
        if d.saved != d.code.read(cx).value().as_ref() || d.renamed(cx) {
            self.operation_error = Some("请先保存或撤销更改".into());
            cx.notify();
            return;
        }
        match source(&path) {
            Err(e) => self.operation_error = Some(e),
            Ok(text) => {
                d.path = path.clone();
                d.name.update(cx, |n, cx| n.set_value(stem(&path), w, cx));
                d.menu = None;
                d.py = path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("py"));
                d.feedback = Some("已打开脚本，保存时更新源文件");
                d.saved = text.clone();

                d.code.update(cx, |c, cx| c.set_value(text, w, cx));
                self.remember_script(path, cx);
                self.probe_python(None, cx);
                self.operation_error = None;
            }
        }
        cx.notify();
    }
    fn write_script(&mut self, mut path: PathBuf, w: &mut Window, cx: &mut Context<Self>) {
        let Some(d) = &mut self.editor else { return };
        let ext = if d.py { "py" } else { "ps1" };
        if path.extension().is_none() {
            path.set_extension(ext);
            if path.exists() {
                self.operation_error = Some("文件已存在，请使用完整文件名另存为".into());
                cx.notify();
                return;
            }
        }
        let text = d.code.read(cx).value().to_string();
        if !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case(ext))
            || text.len() > 1048576
        {
            self.operation_error = Some(format!("请保存为 .{ext}，最大 1 MiB"));
            cx.notify();
            return;
        }
        if path == d.path && source(&path).as_ref() != Ok(&d.saved) {
            self.operation_error = Some("源文件已变化，请另存为".into());
            cx.notify();
            return;
        }
        let result = (|| -> std::io::Result<()> {
            let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
            std::io::Write::write_all(&mut tmp, text.as_bytes())?;
            tmp.as_file().sync_all()?;
            tmp.persist(&path)?;
            Ok(())
        })();
        match result {
            Ok(()) => {
                d.path = path.clone();
                d.name.update(cx, |n, cx| n.set_value(stem(&path), w, cx));
                d.menu = None;
                d.feedback = Some("脚本已保存");
                d.saved = text;
                self.remember_script(path, cx);
                self.operation_error = None
            }
            Err(e) => self.operation_error = Some(e.to_string()),
        }
        cx.notify()
    }
    pub(super) fn save_script(&mut self, as_new: bool, w: &mut Window, cx: &mut Context<Self>) {
        let Some(d) = &self.editor else { return };
        if !as_new && !d.renamed(cx) && !d.path.as_os_str().is_empty() {
            if d.code.read(cx).value().as_ref() == d.saved {
                return;
            }
            self.write_script(d.path.clone(), w, cx);
            return;
        }
        let folder = self
            .config
            .settings
            .script_files
            .first()
            .and_then(|p| p.parent())
            .map(Path::to_owned)
            .unwrap_or_else(data_directory);
        let name = d.name.read(cx).value().trim().to_owned();
        if name.contains(['/', char::from(92), ':', '*', '?', '"', '<', '>', '|'])
            || name == "."
            || name == ".."
        {
            self.operation_error = Some(tr("脚本名称无效").into());
            cx.notify();
            return;
        }
        let ext = if d.py { "py" } else { "ps1" };
        let filename = format!("{}.{ext}", if name.is_empty() { "script" } else { &name });
        let picker = cx.prompt_for_new_path(&folder, Some(&filename));
        cx.spawn_in(w, async move |weak, cx| {
            if let Ok(Ok(Some(path))) = picker.await {
                let _ = cx.update(|w, cx| weak.update(cx, |v, cx| v.write_script(path, w, cx)));
            }
        })
        .detach();
    }
    pub(super) fn pick_script(&mut self, mode: u8, w: &mut Window, cx: &mut Context<Self>) {
        let picker = cx.prompt_for_paths(PathPromptOptions {
            files: mode != 1,
            directories: mode == 1,
            multiple: false,
            prompt: None,
        });
        cx.spawn_in(w, async move |weak, cx| {
            if let Ok(Ok(Some(paths))) = picker.await
                && let Some(path) = paths.into_iter().next()
            {
                let _ = cx.update(|w, cx| {
                    weak.update(cx, |v, cx| match mode {
                        0 => v.load_script(path, w, cx),
                        1 => v.change_settings(cx, |s| s.script_log = Some(path)),
                        2 => {
                            if let Err(e) = source(&path) {
                                v.operation_error = Some(e);
                                cx.notify();
                                return;
                            }
                            if let Some(d) = &mut v.quick_draft {
                                d.script_path = path.clone();
                                d.options = None;
                                if d.name.read(cx).value().trim().is_empty() {
                                    d.name.update(cx, |n, cx| {
                                        n.set_value(
                                            path.file_stem()
                                                .unwrap_or_default()
                                                .to_string_lossy()
                                                .into_owned(),
                                            w,
                                            cx,
                                        )
                                    });
                                }
                                v.operation_error = None;
                                v.remember_script(path, cx);
                                cx.notify()
                            }
                        }
                        _ => v.probe_python(Some(path), cx),
                    })
                });
            }
        })
        .detach();
    }
    pub(super) fn run_file(&mut self, id: usize, path: PathBuf, cx: &mut Context<Self>) {
        if let Err(e) = source(&path) {
            self.operation_error = Some(e);
            cx.notify();
            return;
        }
        let Some(s) = self
            .sessions
            .iter_mut()
            .find(|s| s.id == id && s.status == Status::Connected)
        else {
            self.operation_error = Some(tr("请先连接会话").into());
            cx.notify();
            return;
        };
        if s.debug_busy() || s.job.is_some() || s.terminal.read(cx).busy() {
            self.operation_error = Some("会话正在使用中".into());
            cx.notify();
            return;
        }
        let settings = &self.config.settings;
        let spec = automation::Spec {
            path,
            interval: settings.script_interval,
            log: settings.script_log.clone(),
            python: settings.python.clone(),
        };
        let (job, updates) = match automation::launch(spec, s.commands.clone()) {
            Ok(v) => v,
            Err(e) => {
                self.operation_error = Some(e.to_string());
                cx.notify();
                return;
            }
        };
        let key = job.id.clone();
        if let Some(d) = &mut self.editor {
            d.select_run(key.clone());
        }
        s.script_failure = None;
        s.job = Some(job);
        s.output.clear();
        s.terminal.update(cx, |t, cx| {
            t.script_running = true;
            cx.notify()
        });
        self.operation_error = None;
        cx.spawn(async move |weak: WeakEntity<Self>, cx: &mut AsyncApp| {
            while let Ok(event) = updates.recv_async().await {
                if weak
                    .update(cx, |v, cx| {
                        let Some(s) = v
                            .sessions
                            .iter_mut()
                            .find(|s| s.id == id && s.job.as_ref().is_some_and(|j| j.id == key))
                        else {
                            return false;
                        };
                        let removed = match &event {
                            Update::Line(text) => append_output(&mut s.output, text),
                            Update::End(msg) => append_output(&mut s.output, &format!("\n{msg}")),
                        };
                        if let Some(d) = &v.editor
                            && d.selected == key
                        {
                            let mut offset = d.scroll.offset();
                            if d.scroll.max_offset().y + offset.y <= px(1.) {
                                d.scroll.scroll_to_bottom();
                            } else if removed > 0 {
                                offset.y = (offset.y + px(OUTPUT_LINE_HEIGHT * removed as f32))
                                    .min(px(0.));
                                d.scroll.set_offset(offset);
                            }
                        }
                        if let Update::End(msg) = event {
                            let done = s.job.take().unwrap();
                            s.terminal.update(cx, |t, cx| {
                                t.script_running = false;
                                cx.notify()
                            });
                            if msg != "退出码 0" && msg != "已停止" {
                                let delay = cx
                                    .background_executor()
                                    .timer(std::time::Duration::from_secs(5));
                                let timer = cx.spawn(async move |view, cx| {
                                    delay.await;
                                    let _ = view.update(cx, |v, cx| {
                                        if let Some(session) =
                                            v.sessions.iter_mut().find(|s| s.id == id)
                                        {
                                            session.script_failure = None;
                                            cx.notify();
                                        }
                                    });
                                });
                                s.script_failure = Some((s.output.clone(), timer));
                            }
                            if let Some(d) = &mut v.editor
                                && v.tools_dialog == Some(ToolsDialog::Scripts)
                            {
                                d.finish(&done, &s.name, std::mem::take(&mut s.output), &msg)
                            } else {
                                s.output.clear();
                            }
                        }
                        cx.notify();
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
        cx.notify()
    }
    pub(super) fn scripts_ui(&self, cx: &mut Context<Self>) -> Div {
        let d = self.editor.as_ref().unwrap();
        let session = self.sessions.iter().find(|s| s.id == d.target);
        let renamed = d.renamed(cx);
        let loaded = !d.path.as_os_str().is_empty();
        let dirty = d.code.read(cx).value().as_ref() != d.saved || renamed;
        let running = session.is_some_and(|s| s.job.is_some());
        let files = &self.config.settings.script_files;
        let log = self.config.settings.script_log.is_some();
        let python_missing = d.py && !matches!(d.python_status, Some(Ok(_)));
        let can_run = interval_ms(d.interval.read(cx).value().as_ref()).is_some()
            && !dirty
            && !python_missing
            && d.path.is_file()
            && !running
            && !d.saved.trim().is_empty()
            && session.is_some_and(|s| {
                s.status == Status::Connected && !s.debug_busy() && !s.terminal.read(cx).busy()
            });
        let row = || div().flex().gap_2().items_center().flex_wrap();
        let btn = |id, label| Self::button(id, tr(label));
        let chooser = |id: &'static str,
                       label: String,
                       options: Vec<(String, String)>,
                       enabled: bool| {
            let open = d.menu == Some(id);
            div()
                .relative()
                .flex_1()
                .min_w(px(0.))
                .child(
                    div()
                        .id(id)
                        .cursor_pointer()
                        .rounded_sm()
                        .bg(rgb(0x1f201b))
                        .px_2()
                        .h(px(if id == "script-list" { 36. } else { 34. }))
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .flex_1()
                                .whitespace_nowrap()
                                .overflow_hidden()
                                .child(label.clone()),
                        )
                        .pr(px(6.))
                        .border_1()
                        .border_color(rgb(0x55564b))
                        .child(Self::select_arrow())
                        .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                            if enabled && let Some(d) = &mut v.editor {
                                d.menu = if open { None } else { Some(id) };
                                cx.notify()
                            }
                        })),
                )
                .children(open.then(|| {
                    gpui_kit::deferred(
                        div()
                            .absolute()
                            .top(px(if id == "script-list" { 36. } else { 34. }))
                            .w_full()
                            .occlude()
                            .shadow_lg()
                            .bg(rgb(0x34352d))
                            .border_1()
                            .border_color(rgb(0x55564b))
                            .id("script-options")
                            .max_h(px(175.))
                            .overflow_y_scroll()
                            .on_mouse_down_out(cx.listener(
                                move |v, _: &gpui_kit::MouseDownEvent, _, cx| {
                                    if let Some(d) = &mut v.editor
                                        && d.menu == Some(id)
                                    {
                                        d.menu = None;
                                        cx.notify()
                                    }
                                },
                            ))
                            .children(options.into_iter().enumerate().map(|(i, (value, text))| {
                                div()
                                    .id(("script-choice", i))
                                    .cursor_pointer()
                                    .p_2()
                                    .truncate()
                                    .bg(rgb(
                                        if match id {
                                            "output-run" => value == d.selected,
                                            "script-target" => value == d.target.to_string(),
                                            _ => text == label,
                                        } {
                                            0x28364a
                                        } else {
                                            0x34352d
                                        },
                                    ))
                                    .hover(|s| s.bg(rgb(0x1f201b)))
                                    .child(text)
                                    .on_click(cx.listener(move |v, _: &ClickEvent, w, cx| {
                                        let Some(d) = &mut v.editor else { return };
                                        d.menu = None;
                                        match id {
                                            "script-list" => {
                                                v.load_script(PathBuf::from(&value), w, cx)
                                            }
                                            "output-run" => d.select_run(value.clone()),
                                            "script-target" => {
                                                if let Ok(target) = value.parse() {
                                                    d.target = target
                                                }
                                            }
                                            _ => {
                                                if d.path.as_os_str().is_empty() {
                                                    let replace = d.code.read(cx).value().as_ref()
                                                        == example(d.py);
                                                    d.py = value == "py";
                                                    d.saved = example(d.py).into();
                                                    if replace {
                                                        d.code.update(cx, |c, cx| {
                                                            c.set_value(example(d.py), w, cx)
                                                        });
                                                    }
                                                }
                                            }
                                        }
                                        if id == "script-language" {
                                            v.probe_python(None, cx)
                                        }
                                        cx.notify()
                                    }))
                            })),
                    )
                    .with_priority(2)
                }))
        };
        let target_label = |s: &Session| {
            if self
                .sessions
                .iter()
                .any(|other| other.id != s.id && other.name == s.name)
            {
                format!("{} · #{}", s.name, s.id)
            } else {
                s.name.clone()
            }
        };
        let jobs = self.sessions.iter().filter(|s| s.job.is_some()).count();
        let output_height: f32 = match (d.py, jobs > 0) {
            (false, false) => 150.,
            (true, true) => 90.,
            _ => 116.,
        };
        let runs: Vec<_> = d
            .completed
            .iter()
            .map(|r| (&r.id, r.label.clone(), &r.output))
            .chain(self.sessions.iter().filter_map(|s| {
                s.job.as_ref().map(|j| {
                    (
                        &j.id,
                        format!("{} · {} ({})", target_label(s), j.name, tr("运行中")),
                        &s.output,
                    )
                })
            }))
            .collect();
        let chosen = runs
            .iter()
            .find(|(id, _, _)| **id == d.selected)
            .or_else(|| runs.last());
        div()
            .flex()
            .flex_col()
            .child(
                row()
                    .justify_between()
                    .h(px(76.))
                    .px_6()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .child(div().text_size(px(10.)).text_color(crate::themes::rgb(0xc7c9bb)).child("AUTOMATION"))
                            .child(div().text_size(px(22.)).font_weight(gpui_kit::FontWeight::BOLD).child(tr("自动化脚本"))),
                    )
                    .child(
                        Self::dialog_close("scripts-close").on_click(
                            cx.listener(|v, _: &ClickEvent, w, cx| v.close_overlay(w, cx)),
                        ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(if loaded{9.}else{12.}))
                    .px(px(22.))
                    .pb(px(8.))
                    .bg(rgb(0x34352d))
                    .child(
                        row()
                            .child(chooser(
                                "script-list",
                                script_label(&d.path,files),
                                files
                                    .iter()
                                    .filter(|p| p.is_file())
                                    .take(30)
                                    .map(|p| {
                                        (
                                            p.display().to_string(),
                                            script_label(p,files),
                                        )
                                    })
                                    .collect(),
                                files.iter().any(|p| p.is_file()),
                            ))
                            .children(
                                ["新建", "导入", "保存", "另存为"]
                                    .into_iter()
                                    .enumerate().filter(|(i,_)|*i!=2 || (loaded && !renamed))
                                    .map(|(i, label)| {
                                        let disabled=i==2 && !dirty;div()
                                            .id(("file-action", i)).opacity(if disabled{0.42}else{1.})
                                            .h(px(32.))
                                            .flex()
                                            .items_center()
                                            .gap_1().when(!disabled,|el|el.cursor_pointer().hover(|s|s.bg(rgb(0x34352d))))
                                            .px_2()
                                            .py_1()
                                            .rounded_sm()
                                            .bg(rgb(0x1c2533)).border_1().border_color(rgb(0x55564b)).text_color(rgb(0xfdfff1))
                                            .children((i!=3 || !loaded || renamed).then(||crate::icons::icon(["Plus","FileUp","Save","Save"][i],14.,0xfdfff1)))
                                            .child(tr(label))
                                            .on_click(cx.listener(
                                                move |v, _: &ClickEvent, w, cx| {
                                                    if disabled{return;} match i {
                                                        0 => {
                                                            if let Some(d) = &mut v.editor {
                                                                if dirty {
                                                                    v.operation_error = Some(
                                                                        "请先保存或撤销更改".into(),
                                                                    )
                                                                } else {
                                                                    d.saved = example(d.py).into();
                                                                    d.feedback=None;d.path = PathBuf::new();
                                                                    d.name.update(cx, |n, cx| {
                                                                        n.set_value(
                                                                            editor_name(Path::new("")),
                                                                            w,
                                                                            cx,
                                                                        )
                                                                    });
                                                                    d.menu = None;

                                                                    d.code.update(cx, |c, cx| {
                                                                        c.set_value(
                                                                            example(d.py),
                                                                            w,
                                                                            cx,
                                                                        )
                                                                    });
                                                                }
                                                            }
                                                        }
                                                        1 => v.pick_script(0, w, cx),
                                                        _ => v.save_script(i == 3, w, cx),
                                                    }
                                                    cx.notify()
                                                },
                                            ))
                                    }),
                            ),
                    )
                    .children(loaded.then(|| {
let path=d.path.display().to_string();
div().id("script-location").w_full().flex_shrink_0().text_size(px(12.)).text_color(rgb(0xc7c9bb)).line_height(px(16.)).child(path)
}))
                    .child(
                        row()
                            .child(tr("语言"))
                            .child(div().w(px(116.)).child(chooser(
                                "script-language",
                                if d.py {
                                    "Python".into()
                                } else {
                                    "PowerShell".into()
                                },
                                vec![
                                    ("ps1".into(), "PowerShell".into()),
                                    ("py".into(), "Python".into()),
                                ],
                                !loaded,
                            )))
                            .child(tr("脚本名称"))
                            .child(
                                div()
                                    .w(px(250.)).border_1().border_color(rgb(0x55564b)).rounded(px(6.))
                                    .bg(rgb(0x1f201b))
                                    .child(Input::new(&d.name).appearance(false).bordered(false)),
                            )
                            .child(if d.py { ".py" } else { ".ps1" })
                    )
.children(d.py.then(||{
let configured=!self.config.settings.python.as_os_str().is_empty();
let mut info=div().flex_1().min_w(px(0.)).text_size(px(12.));
info=match &d.python_status{
Some(Ok((path,version)))=>info.truncate().child(format!("Python {version} · {}",path.display())),
Some(Err(message))=>info.font_weight(gpui_kit::FontWeight::BOLD).text_color(rgb(0xffaa80)).child(message.clone()),
None=>info.child(tr("正在检测本机 Python…"))
};
row().child(info)
.child(btn("python","选择解释器…").opacity(if running{0.4}else{1.}).on_click(cx.listener(move |v,_:&ClickEvent,w,cx|{if !running{v.pick_script(3,w,cx)}})))
.child(btn("probe-python",if configured{"恢复自动检测"}else{"重新检测"}).opacity(if running{0.4}else{1.}).on_click(cx.listener(move |v,_:&ClickEvent,_,cx|{
if !running{if configured{v.change_settings(cx,|s|s.python=PathBuf::new())}v.probe_python(None,cx)}
})))
}))
                    .child(
                        div()
                            .bg(rgb(0x1f201b))
                            .p_2().rounded(px(6.)).border_1().border_color(rgb(0x55564b))
                            .child(Textarea::new(&d.code).appearance(false).bordered(false)),
                    )
                    .child(
                        row()
                            .child(tr("目标会话"))
                            .child(chooser(
                                "script-target",
                                session
                                    .filter(|s| s.status == Status::Connected)
                                    .map(target_label)
                                    .unwrap_or_else(|| tr("请选择已连接的会话").into()),
                                self.sessions
                                    .iter()
                                    .filter(|s| s.status == Status::Connected)
                                    .map(|s| (s.id.to_string(), target_label(s)))
                                    .collect(),
                                self.sessions.iter().any(|s| s.status == Status::Connected),
                            ))
                            .child(tr("最小命令间隔 (ms)"))
                            .child(
                                div().w(px(115.)).border_1().border_color(rgb(0x55564b)).rounded(px(6.)).bg(rgb(0x1f201b)).child(
                                    Input::new(&d.interval).appearance(false).bordered(false),
                                ),
                            )
                            .child(
                                div().id("run-script").rounded(px(5.)).gap_1().cursor_pointer().child(crate::icons::icon("Play",14.,0x20211c)).child(tr("运行"))
                                    .h(px(40.))
                                    .w(px(82.)).flex().items_center()
                                    .justify_center()
                                    .bg(rgb(0xa6e22e))
                                    .text_color(rgb(0x20211c))
                                    .opacity(if can_run { 1. } else { 0.4 })
                                    .on_click(cx.listener(move |v, _: &ClickEvent, _, cx| {
                                        if !can_run {
                                            return;
                                        }
                                        let d = v.editor.as_ref().unwrap();
                                        let path = d.path.clone();
                                        let id = d.target;
                                        let Some(ms) =
                                            interval_ms(d.interval.read(cx).value().as_ref())
                                        else {
                                            v.operation_error = Some("请输入有效间隔".into());
                                            cx.notify();
                                            return;
                                        };
                                        if source(&path).as_ref() != Ok(&d.saved) {
                                            v.operation_error =
                                                Some("文件已变化，请重新导入".into());
                                            cx.notify();
                                            return;
                                        }
                                        if v.config.settings.script_interval != ms {
                                            v.operation_error = Some(tr("请输入有效间隔").into());
                                            cx.notify();
                                            return;
                                        }
                                        v.run_file(id, path, cx);
                                    })),
                            ),
                    )
                    .children((jobs > 0).then(|| {
                        row().id("active-script-list").max_h(px(76.)).overflow_y_scroll()
                            .child(format!("{} ({jobs})", tr("后台运行中")))
                            .children(self.sessions.iter().filter_map(|s| {
                                let job = s.job.as_ref()?;
                                let run_id = job.id.clone();
                                let id = s.id;
                                let stop = job.stop.clone();
                                Some(
                                    row()
                                        .child(
                                            div()
                                                .id(("running-script", id)).max_w(px(310.)).truncate()
                                                .cursor_pointer()
                                                .rounded_sm()
                                                .px_2()
                                                .py_1()
                                                .bg(rgb(if d.selected == run_id {
                                                    0x28364a
                                                } else {
                                                    0x1f201b
                                                }))
                                                .child(format!(
                                                    "{} · {}",
                                                    target_label(s),
                                                    job.name
                                                ))
                                                .on_click(cx.listener(
                                                    move |v, _: &ClickEvent, _, cx| {
                                                        if let Some(d) = &mut v.editor {
                                                            d.select_run(run_id.clone());
                                                            cx.notify()
                                                        }
                                                    },
                                                )),
                                        )
                                        .children(job.log.clone().map(|path| {
                                            div()
                                                .id(("job-log", id))
                                                .cursor_pointer()
                                                .child(tr("记录"))
                                                .on_click(move |_, _, _| {
                                                    if path.is_file() {
                                                        let _ = std::process::Command::new(
                                                            "explorer.exe",
                                                        )
                                                        .arg(&path)
                                                        .spawn();
                                                    }
                                                })
                                        }))
                                        .child(
                                            div()
                                                .id(("stop-job", id))
                                                .cursor_pointer()
                                                .text_color(rgb(0xffaa80))
                                                .child(tr("停止"))
                                                .on_click(move |_, _, _| {
                                                    let _ = stop.try_send(());
                                                }),
                                        ),
                                )
                            }))
                    }))
                    .child(
                        row()
                            .justify_between()
                            .child(div().text_color(rgb(0xc7c9bb)).child(tr(if d.py {
                                r#"SendCommand("命令") 发送；等待用 time.sleep(秒)。最小间隔设为 0 时由脚本控制。"#
                            } else {
                                r#"SendCommand "命令" 发送；等待用 Start-Sleep -Milliseconds 毫秒。最小间隔设为 0 时由脚本控制。"#
                            })))
                            .children((dirty || !loaded).then(|| {
                                div()
                                    .font_weight(gpui_kit::FontWeight::BOLD)
                                    .text_color(rgb(0xffaa80))
                                    .child(tr("请先保存脚本，再运行"))
                            })),
                    )
                    .child(
                        row().text_size(px(12.)).text_color(rgb(0xc7c9bb))
                            .child(tr("运行输出"))
                            .child(div().flex_1())
                            .child(
                                div().id("log-script").cursor_pointer().child(Self::checkbox_label("保存运行输出",log))
                                .on_click(cx.listener(
                                    move |v, _: &ClickEvent, w, cx| {
                                        if log {
                                            v.change_settings(cx, |s| s.script_log = None)
                                        } else {
                                            v.pick_script(1, w, cx)
                                        }
                                    },
                                )),
                            )
                            .children(chosen.map(|(_, label, _)| {
                                div().w(px(375.)).child(chooser(
                                    "output-run",
                                    label.clone(),
                                    runs.iter()
                                        .map(|(id, label, _)| ((*id).clone(), label.clone()))
                                        .collect(),
                                    true,
                                ))
                            })),
                    )
                    .child(
                        div()
                            .relative().h(px(output_height)).overflow_hidden().rounded(px(6.))
                            .child(div().id("script-output").line_height(px(OUTPUT_LINE_HEIGHT)).text_size(px(13.)).font_family("Consolas").text_color(rgb(0xfdfff1)).rounded(px(6.)).border_1().border_color(rgb(0x55564b))
                            .track_scroll(&d.scroll).h_full().p_2().pr(px(16.))
                            .overflow_y_scroll()
                            .bg(rgb(0x1f201b))
                            .child(
                                chosen
                                    .filter(|(_, _, text)| !text.is_empty())
                                    .map(|(_, _, text)| (*text).clone())
                                    .unwrap_or_else(|| tr("这里只显示所选脚本的打印和错误输出。").into()),
                            ))
                            .child(gpui_kit::base::Scrollbar::vertical(&d.scroll).id("script-output-bar").mode(gpui_kit::base::ScrollbarMode::Always).styles(|s|s.track(|t|t.width(px(12.))).thumb(|t|t.width(px(7.)).bg(rgb(0x93958b)).min_length(px(18.))))),
                    )
            )
                    .child(
                        row().bg(rgb(0x22231e)).px(px(22.)).py(px(10.)).border_t_1().border_color(rgb(0x55564b))
                            .justify_between()
                            .text_color(rgb(0xc7c9bb)).child(div().flex_1().child(tr("导入的脚本保存到原文件")))
.children(d.feedback.filter(|_|!dirty).map(|msg|div().text_color(rgb(0xa6e22e)).child(tr(msg))))
                            .child(
                                btn("bg-script", if jobs > 0 { "后台运行" } else { "关闭" }).bg(rgb(0x1c2533)).text_color(rgb(0xfdfff1)).h(px(32.)).flex().items_center()
                                    .on_click(cx.listener(|v, _: &ClickEvent, w, cx| {
                                        v.close_overlay(w, cx)
                                    })),
                            ),
                    )
    }
}
