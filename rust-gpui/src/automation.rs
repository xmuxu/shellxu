use crate::serial;
use flume::{Receiver, Sender};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const PY: &str = r#"
import sys, os, runpy, json, threading
if sys.version_info < (3,7): raise RuntimeError('Python 3.7+ required')
path=os.environ['SX_FILE']
sys.path.insert(0,os.path.dirname(path))
lock=threading.Lock()
def call(**args):
    with lock:
        print(os.environ['SX_TOKEN']+json.dumps(args),flush=True)
        reply=json.loads(sys.stdin.readline())
        if 'error' in reply: raise RuntimeError(reply['error'])
        return reply.get('result')
def SendCommand(text): return call(type='command',text=text)
def SendText(text): return call(type='raw',text=text)
def ReadOutput(from_cursor=0): return call(type='read',cursor=from_cursor)
def WaitForOutput(text,timeout_ms=5000,from_cursor=None): return call(type='wait',text=text,timeout=timeout_ms,cursor=from_cursor)
runpy.run_path(path,init_globals=dict(SendCommand=SendCommand,SendText=SendText,ReadOutput=ReadOutput,WaitForOutput=WaitForOutput),run_name='__main__')
"#;
const PS: &str = r#"
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
function Invoke-SX($request) {
 [Console]::WriteLine($env:SX_TOKEN+($request|ConvertTo-Json -Compress))
 $answer=[Console]::ReadLine() | ConvertFrom-Json
 if($answer.error){throw $answer.error}
 $answer.result
}
function SendCommand([string]$Text){Invoke-SX @{type='command';text=$Text}}
function SendText([string]$Text){Invoke-SX @{type='raw';text=$Text}}
function ReadOutput([long]$FromCursor=0){Invoke-SX @{type='read';cursor=$FromCursor}}
function WaitForOutput([string]$Text,[int]$TimeoutMs=5000,[Nullable[long]]$FromCursor){Invoke-SX @{type='wait';text=$Text;timeout=$TimeoutMs;cursor=$FromCursor}}
$code=[IO.File]::ReadAllText($env:SX_FILE)
& ([scriptblock]::Create($code))
"#;
#[derive(Default)]
struct Clean(String);
impl vte::Perform for Clean {
    fn print(&mut self, c: char) {
        self.0.push(c)
    }
    fn execute(&mut self, b: u8) {
        if matches!(b, 9 | 10 | 13) {
            self.0.push(b as char)
        }
    }
}
#[derive(Default)]
pub struct Output {
    parser: vte::Parser,
    data: Clean,
    start: u64,
    byte_start: u64,
}
impl Output {
    pub fn append(&mut self, b: &[u8], limit: usize) {
        self.parser.advance(&mut self.data, b);
        let s = &mut self.data.0;
        if s.len() > limit {
            let mut n = s.len() - limit + limit / 16;
            while !s.is_char_boundary(n) {
                n += 1
            }
            self.start += s[..n].encode_utf16().count() as u64;
            self.byte_start += n as u64;
            s.drain(..n);
        }
    }
    pub fn end_cursor(&self, id: &str) -> String {
        format!("{id}:{}", self.byte_start + self.data.0.len() as u64)
    }
    pub fn read_bytes(&self, id: &str, args: &Value) -> crate::agent::ResultValue {
        let limit = args["maxBytes"].as_u64().unwrap_or(65536).clamp(4, 65536) as usize;
        let s = &self.data.0;
        let end = self.byte_start + s.len() as u64;
        let requested = if args["_fromEnd"] == true {
            end
        } else if let Some(c) = args["cursor"].as_str().filter(|c| !c.is_empty()) {
            let (prefix, pos) = c
                .split_once(':')
                .ok_or("OUTPUT_RESET: 输出游标已失效，请省略游标重新读取")?;
            if prefix != id || !pos.bytes().all(|b| b.is_ascii_digit()) {
                return Err("OUTPUT_RESET: 输出游标已失效，请省略游标重新读取".into());
            }
            pos.parse::<u64>()
                .map_err(|_| "OUTPUT_RESET: 输出游标已失效，请省略游标重新读取")?
        } else {
            end.saturating_sub(limit as u64).max(self.byte_start)
        };
        if requested > end {
            return Err("OUTPUT_RESET: 输出游标已失效，请省略游标重新读取".into());
        }
        let start = s.ceil_char_boundary(requested.saturating_sub(self.byte_start) as usize);
        let finish = s.floor_char_boundary((start + limit).min(s.len()));
        Ok(
            json!({"text":&s[start..finish],"nextCursor":format!("{id}:{}",self.byte_start+finish as u64),"truncated":requested<self.byte_start,"hasMore":finish<s.len()}),
        )
    }
    pub fn cursor(&self) -> u64 {
        self.start + self.data.0.encode_utf16().count() as u64
    }
    pub fn slice(&self, cursor: u64) -> Result<&str, String> {
        let mut n = cursor.checked_sub(self.start).ok_or("Output expired")?;
        let s = &self.data.0;
        for (index, c) in s.char_indices() {
            if n == 0 {
                return Ok(&s[index..]);
            }
            n = n
                .checked_sub(c.len_utf16() as u64)
                .ok_or("Invalid cursor")?;
        }
        if n == 0 {
            Ok("")
        } else {
            Err("Invalid cursor".into())
        }
    }
}
pub struct Job {
    pub name: String,
    pub log: Option<PathBuf>,
    _owner: std::sync::Arc<()>,
    pub input: Sender<Vec<u8>>,
    pub stop: Sender<()>,
    pub id: String,
}
impl Drop for Job {
    fn drop(&mut self) {
        let _ = self.stop.try_send(());
    }
}
pub struct Spec {
    pub path: PathBuf,
    pub interval: u64,
    pub log: Option<PathBuf>,
    pub python: PathBuf,
}
pub enum Update {
    Line(String),
    End(String),
}
fn probe_output(exe: &Path, args: &[&str]) -> Option<String> {
    use std::io::{Read, Seek};
    let mut out = tempfile::tempfile().ok()?;
    let mut child = Command::new(exe)
        .args(args)
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(out.try_clone().ok()?)
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if start.elapsed() < Duration::from_secs(3) => {
                thread::sleep(Duration::from_millis(15))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    out.rewind().ok()?;
    let mut text = String::new();
    out.take(65536).read_to_string(&mut text).ok()?;
    Some(text)
}
fn supported_python(version: &str) -> bool {
    let mut parts = version.trim().split('.');
    parts.next() == Some("3")
        && parts
            .next()
            .and_then(|s| s.parse::<u16>().ok())
            .is_some_and(|v| v >= 7)
        && parts.next().is_some_and(|s| s.parse::<u16>().is_ok())
        && parts.next().is_none()
}
#[test]
fn accepted_python_versions() {
    for v in ["3.7.0", "3.15.1", "3.10.8\r\n"] {
        assert!(supported_python(v))
    }
    for v in ["2.7.1", "3.6.15", "3.7", "4.0.0", "3.9.0.1", "3.a.b"] {
        assert!(!supported_python(v))
    }
}
pub fn find_python(configured: &Path) -> Result<(PathBuf, String), String> {
    use crate::locale::tr;
    fn inspect(p: &Path) -> Result<(PathBuf, String), String> {
        if !p.is_absolute()
            || !p
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("python.exe"))
            || p.parent().is_some_and(|d| d.ends_with("WindowsApps"))
            || !p.is_file()
        {
            return Err(tr("请选择已安装的 python.exe").into());
        }
        let text = probe_output(
            p,
            &[
                "-I",
                "-S",
                "-c",
                "import sys;print('%d.%d.%d'%sys.version_info[:3])",
            ],
        )
        .ok_or_else(|| tr("无法运行选定的 Python，请检查安装或重新选择 python.exe").to_string())?;
        let version = text.trim();
        if !supported_python(version) {
            return Err(tr("无法识别或版本过低，需要 Python 3.7 或以上的 Python 3 版本").into());
        }
        Ok((p.to_owned(), version.to_owned()))
    }
    if !configured.as_os_str().is_empty() {
        return inspect(configured);
    }
    let mut dirs = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .chain(std::env::var_os("SystemRoot").map(PathBuf::from))
        .filter(|p| p.is_absolute())
        .collect::<Vec<_>>();
    dirs.dedup();
    let mut paths = dirs
        .iter()
        .map(|dir| dir.join("python.exe"))
        .collect::<Vec<_>>();
    let mut failure = None;
    let mut checked = std::collections::HashSet::new();
    for pass in 0..2 {
        if pass == 1 {
            let re = regex::Regex::new(r"(?i)(?:[a-z]:[\\/]|\\\\).*?[\\/]python\.exe$").unwrap();
            for launcher in dirs
                .iter()
                .map(|d| d.join("py.exe"))
                .filter(|p| p.is_file())
            {
                if let Some(list) = probe_output(&launcher, &["--list-paths"]) {
                    paths.extend(
                        list.lines().filter_map(|l| {
                            re.find(l.trim_end()).map(|m| PathBuf::from(m.as_str()))
                        }),
                    )
                }
            }
        }
        for p in paths.drain(..) {
            if !checked.insert(p.clone())
                || !p.is_file()
                || p.parent().is_some_and(|d| d.ends_with("WindowsApps"))
            {
                continue;
            }
            match inspect(&p) {
                Ok(found) => return Ok(found),
                Err(e) => {
                    failure.get_or_insert(e);
                }
            }
        }
    }
    Err(failure
        .unwrap_or_else(|| tr("未检测到 Python，请安装 Python 3.7+ 或选择 python.exe").into()))
}
fn interpreter(path: &Path, python: &Path) -> io::Result<Command> {
    let ext = path
        .extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    let mut cmd = match ext.as_str() {
        "py" => {
            let (exe, _) = find_python(python).map_err(io::Error::other)?;
            let mut c = Command::new(exe);
            c.args(["-u", "-c", PY]).env("PYTHONIOENCODING", "utf-8");
            c
        }
        "ps1" => {
            let mut c = Command::new(
                PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_default())
                    .join("System32/WindowsPowerShell/v1.0/powershell.exe"),
            );
            c.args(["-NoProfile", "-NonInteractive", "-Command", PS]);
            c
        }
        _ => return Err(io::Error::other("仅支持 .ps1 和 .py")),
    };
    cmd.creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(cmd)
}
pub fn launch(spec: Spec, tx: Sender<serial::Command>) -> io::Result<(Job, Receiver<Update>)> {
    let (input, rx) = flume::bounded(512);
    let (stop, cancel) = flume::bounded(1);
    let (update, events) = flume::bounded(512);
    let id = uuid::Uuid::new_v4().to_string();
    let name = spec
        .path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
    let log = spec.log.as_ref().map(|dir| {
        dir.join(format!(
            "{}-{}.log",
            chrono::Local::now().format("%Y%m%d-%H%M%S"),
            id
        ))
    });
    let log_path = log.clone();
    let owner = std::sync::Arc::new(());
    let permit = std::sync::Arc::downgrade(&owner);
    thread::Builder::new()
        .name("script".into())
        .spawn(move || {
            let result = run(spec, tx, rx, cancel, &update, permit, log_path);
            let _ = update.send(Update::End(
                result.unwrap_or_else(|e| format!("脚本错误: {e}")),
            ));
        })?;
    Ok((
        Job {
            name,
            log,
            input,
            stop,
            id,
            _owner: owner,
        },
        events,
    ))
}
fn run(
    spec: Spec,
    tx: Sender<serial::Command>,
    rx: Receiver<Vec<u8>>,
    cancel: Receiver<()>,
    update: &Sender<Update>,
    permit: std::sync::Weak<()>,
    log_path: Option<PathBuf>,
) -> io::Result<String> {
    let mut file = if let Some(path) = log_path {
        std::fs::create_dir_all(path.parent().unwrap())?;
        Some(std::fs::File::create_new(path)?)
    } else {
        None
    };
    let token = uuid::Uuid::new_v4().to_string();
    let path = spec.path.canonicalize()?;
    let mut child = interpreter(&path, &spec.python)?
        .env("SX_FILE", &path)
        .env("SX_TOKEN", &token)
        .current_dir(path.parent().unwrap())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let (line, lines) = flume::bounded(256);
    for (stdout, stream) in [
        (
            true,
            Box::new(child.stdout.take().unwrap()) as Box<dyn io::Read + Send>,
        ),
        (false, Box::new(child.stderr.take().unwrap())),
    ] {
        let line = line.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(stream);
            loop {
                let mut buf = Vec::new();
                match std::io::Read::take(&mut reader, 8 * 1024 * 1024).read_until(10, &mut buf) {
                    Ok(0) | Err(_) => break,
                    _ => {
                        if line
                            .send((stdout, String::from_utf8_lossy(&buf).into_owned()))
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });
    }
    drop(line);
    let result = (|| -> io::Result<String> {
        let mut out = Output::default();
        let mut next = Instant::now();
        let mut pending: Option<(Value, Instant)> = None;
        loop {
            if cancel.try_recv().is_ok() || cancel.is_disconnected() {
                return Ok("已停止".into());
            }
            for chunk in rx.try_iter().take(64) {
                out.append(&chunk, 256 * 1024)
            }
            if let Some((q, deadline)) = &pending {
                let cursor = q["cursor"].as_u64().unwrap_or(0);
                let text = q["text"].as_str().unwrap_or("");
                let reply = match q["type"].as_str() {
                    Some("raw" | "command") if Instant::now() < next => None,
                    Some("raw" | "command") => {
                        if text.len() > 1024 * 1024 || !q["text"].is_string() {
                            Some(json!({"error":"Invalid input"}))
                        } else {
                            let mut bytes = text.as_bytes().to_vec();
                            if q["type"] == "command" && !bytes.ends_with(b"\r") {
                                bytes.push(13)
                            }
                            let (reply, ack) = flume::bounded(1);
                            tx.try_send(serial::Command::Checked(serial::CheckedInput {
                                bytes,
                                owner: permit.clone(),
                                expires: Instant::now() + Duration::from_secs(10),
                                reply,
                            }))
                            .map_err(|_| io::Error::other("Session unavailable"))?;
                            loop {
                                match ack.recv_timeout(Duration::from_millis(20)) {
                                    Ok(result) => {
                                        result.map_err(io::Error::other)?;
                                        break;
                                    }
                                    Err(flume::RecvTimeoutError::Disconnected) => {
                                        return Err(io::Error::other("Transport closed"));
                                    }
                                    _ => {
                                        if cancel.try_recv().is_ok() || cancel.is_disconnected() {
                                            return Ok("已停止".into());
                                        }
                                    }
                                }
                            }
                            next = Instant::now() + Duration::from_millis(spec.interval.min(60000));
                            Some(json!({}))
                        }
                    }
                    Some("read" | "wait") => match out.slice(cursor) {
                        Err(e) => Some(json!({"error":e})),
                        Ok(s) => {
                            if q["type"] == "read" {
                                Some(json!({"result":{"text":s,"nextCursor":out.cursor()}}))
                            } else if let Some(i) = s.find(text) {
                                Some(
                                    json!({"result":{"matched":true,"text":&s[..i],"nextCursor":cursor+s[..i+text.len()].encode_utf16().count() as u64}}),
                                )
                            } else if Instant::now() >= *deadline {
                                Some(
                                    json!({"result":{"matched":false,"text":s,"nextCursor":out.cursor()}}),
                                )
                            } else {
                                None
                            }
                        }
                    },
                    _ => Some(json!({"error":"Invalid request"})),
                };
                if let Some(answer) = reply {
                    writeln!(stdin, "{answer}")?;
                    pending = None;
                } else {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }
            }
            match lines.recv_timeout(Duration::from_millis(10)) {
                Ok((stdout, mut s)) => {
                    if stdout && let Some((printed, request)) = s.split_once(&token) {
                        let mut q: Value = serde_json::from_str(request)?;
                        if q["type"] == "wait" && q["cursor"].is_null() {
                            q["cursor"] = json!(out.cursor())
                        }
                        let deadline = Instant::now()
                            + Duration::from_millis(
                                q["timeout"].as_u64().unwrap_or(5000).min(60000),
                            );
                        pending = Some((q, deadline));
                        s = printed.to_owned();
                    }
                    if !s.is_empty() {
                        if let Some(f) = &mut file {
                            f.write_all(s.as_bytes())?;
                        }
                        update
                            .send(Update::Line(s))
                            .map_err(|_| io::Error::other("Session closed"))?;
                    }
                }
                Err(flume::RecvTimeoutError::Disconnected) => {
                    if let Some(status) = child.try_wait()? {
                        return Ok(format!("退出码 {}", status.code().unwrap_or(-1)));
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                _ => {}
            }
        }
    })();
    let _ = child.kill();
    let _ = child.wait();
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parallel_jobs_stop_independently_and_report_errors() {
        let dir = tempfile::tempdir().unwrap();
        let start = |name: &str, body: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, body).unwrap();
            let (tx, _) = flume::bounded(1);
            launch(
                Spec {
                    path,
                    interval: 100,
                    log: Some(dir.path().into()),
                    python: PathBuf::new(),
                },
                tx,
            )
            .unwrap()
        };
        let (job, a) = start("loop.ps1", "Write-Output 'READY'\nStart-Sleep -Seconds 30");
        let (_second, b) = start(
            "fail.ps1",
            "Write-Output 'SECOND'\nthrow 'EXPECTED_SCRIPT_ERROR'",
        );
        let receive =
            |events: &Receiver<Update>| events.recv_timeout(Duration::from_secs(8)).unwrap();
        assert!(matches!(receive(&a),Update::Line(s) if s.contains("READY")));
        job.stop.send(()).unwrap();
        assert!(matches!(receive(&a),Update::End(s) if s=="已停止"));
        let mut text = String::new();
        loop {
            match receive(&b) {
                Update::Line(s) => text += &s,
                Update::End(status) => {
                    assert_ne!(status, "退出码 0");
                    break;
                }
            }
        }
        assert!(
            text.contains("SECOND") && text.contains("EXPECTED_SCRIPT_ERROR"),
            "{text}"
        );
        assert_eq!(
            std::fs::read_dir(dir.path())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| e.path().extension().unwrap() == "log")
                .count(),
            2
        );
    }
    #[test]
    fn both_interpreters() {
        for (ext, script) in [
            (
                "py",
                "SendCommand('测试')\nr=WaitForOutput('OK',3000,0)\nprint(r['text'])\nSendText('b')",
            ),
            (
                "ps1",
                "SendCommand '测试'\n$r=WaitForOutput 'OK' 3000 0\nWrite-Output $r.text\nSendText 'b'",
            ),
        ] {
            if ext == "py" && find_python(Path::new("")).is_err() {
                continue;
            }
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join(format!("测试.{ext}"));
            std::fs::write(&path, script).unwrap();
            let (tx, rx) = flume::unbounded();
            let (job, events) = launch(
                Spec {
                    path,
                    interval: 10,
                    log: Some(dir.path().join("logs")),
                    python: PathBuf::new(),
                },
                tx,
            )
            .unwrap();
            let mut text = String::new();
            let mut sent = vec![];
            loop {
                while let Ok(serial::Command::Checked(input)) = rx.try_recv() {
                    input
                        .write(|b| {
                            sent.push(b.to_vec());
                            Ok(())
                        })
                        .unwrap();
                    job.input.send(b"\x1b[31mhello\x1b[0mOK".to_vec()).unwrap();
                }
                match events.recv_timeout(Duration::from_millis(10)) {
                    Ok(Update::Line(s)) => text += &s,
                    Ok(Update::End(s)) => {
                        assert_eq!(s, "退出码 0", "{text}");
                        break;
                    }
                    Err(flume::RecvTimeoutError::Disconnected) => panic!(),
                    _ => {}
                }
            }

            assert_eq!(sent, vec!["测试\r".as_bytes(), b"b"]);
            assert_eq!(text.trim(), "hello");
        }
    }
}
