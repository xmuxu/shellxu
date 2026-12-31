use crate::serial::{Command, Event};
use flume::{Receiver, RecvTimeoutError, Sender};
use portable_pty::{CommandBuilder, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    path::PathBuf,
    thread,
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub enum Shell {
    #[default]
    #[serde(rename = "powershell")]
    PowerShell,
    #[serde(rename = "pwsh")]
    PowerShell7,
    #[serde(rename = "cmd")]
    Cmd,
    #[serde(rename = "wsl")]
    Wsl,
    #[serde(rename = "gitBash")]
    GitBash,
}

impl Shell {
    pub const ALL: [Self; 5] = [
        Self::PowerShell7,
        Self::PowerShell,
        Self::Cmd,
        Self::Wsl,
        Self::GitBash,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Self::PowerShell => "powershell",
            Self::PowerShell7 => "pwsh",
            Self::Cmd => "cmd",
            Self::Wsl => "wsl",
            Self::GitBash => "gitBash",
        }
    }
    pub fn label(self) -> &'static str {
        match self {
            Self::PowerShell => "Windows PowerShell",
            Self::PowerShell7 => "PowerShell 7",
            Self::Cmd => "CMD",
            Self::Wsl => "WSL",
            Self::GitBash => "Git Bash",
        }
    }

    fn program(self) -> PathBuf {
        let windows =
            PathBuf::from(std::env::var_os("WINDIR").unwrap_or_else(|| r"C:\Windows".into()));
        match self {
            Self::PowerShell => windows.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
            Self::Cmd => windows.join(r"System32\cmd.exe"),
            Self::Wsl => windows.join(r"System32\wsl.exe"),
            Self::PowerShell7 => {
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                    .map(|p| p.join("pwsh.exe"))
                    .find(|p| p.is_file())
                    .unwrap_or_else(|| "pwsh.exe".into())
            }
            Self::GitBash => std::env::var_os("ProgramFiles")
                .map(PathBuf::from)
                .map(|path| path.join(r"Git\bin\bash.exe"))
                .filter(|path| path.is_file())
                .or_else(|| {
                    std::env::var_os("PATH").and_then(|p| {
                        std::env::split_paths(&p)
                            .find(|d| d.join("git.exe").is_file())
                            .and_then(|d| d.parent().map(|root| root.join(r"bin\bash.exe")))
                            .filter(|p| p.is_file())
                    })
                })
                .unwrap_or_else(|| r"Git\bin\bash.exe".into()),
        }
    }
}

#[derive(Clone, Default)]
pub struct Secret(pub String);
impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("[redacted]")
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SshOptions {
    pub timeout: u32,
    pub keep_alive: bool,
    pub keep_alive_interval: u32,
    pub encoding: crate::serial::Encoding,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(skip)]
    pub secret: Secret,
}
impl Default for SshOptions {
    fn default() -> Self {
        Self {
            timeout: 20,
            keep_alive: true,
            keep_alive_interval: 15,
            encoding: crate::serial::Encoding::Utf8,
            credential_id: None,
            secret: Secret::default(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LocalOptions {
    pub distribution: String,
    pub args: Vec<String>,
    pub environment: std::collections::BTreeMap<String, String>,
    pub startup_command: String,
    pub history_enabled: bool,
}
impl Default for LocalOptions {
    fn default() -> Self {
        Self {
            distribution: String::new(),
            args: vec![],
            environment: Default::default(),
            startup_command: String::new(),
            history_enabled: true,
        }
    }
}
impl LocalOptions {
    pub fn parse_env(text: &str) -> Result<std::collections::BTreeMap<String, String>, String> {
        text.lines()
            .filter(|s| !s.trim().is_empty())
            .map(|line| {
                let (key, value) = line
                    .split_once('=')
                    .filter(|(k, _)| !k.trim().is_empty())
                    .ok_or_else(|| "环境变量应为 KEY=VALUE".to_string())?;
                let key = key.trim();
                if !key.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
                    || !key
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "_()".contains(c))
                    || value.len() > 8192
                {
                    return Err("环境变量名称或内容无效".into());
                }
                Ok((key.to_owned(), value.to_owned()))
            })
            .collect()
    }
}
impl Shell {
    pub fn available(self) -> bool {
        let path = self.program();
        path.is_file()
            || (!path.is_absolute()
                && std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                    .any(|dir| dir.join(&path).is_file()))
    }
    pub fn distributions() -> Vec<String> {
        use std::os::windows::process::CommandExt;
        std::process::Command::new(Self::Wsl.program())
            .args(["-l", "-q"])
            .creation_flags(0x08000000)
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|out| {
                let bytes = out
                    .stdout
                    .chunks_exact(2)
                    .map(|s| u16::from_le_bytes([s[0], s[1]]))
                    .collect::<Vec<_>>();
                String::from_utf16_lossy(&bytes)
                    .lines()
                    .map(|s| s.trim().to_owned())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    Serial {
        #[serde(rename = "path")]
        port: String,
        #[serde(rename = "baudRate")]
        baud: u32,
        #[serde(flatten)]
        options: crate::serial::Options,
    },
    Ssh {
        host: String,
        port: u16,
        username: String,
        #[serde(default, rename = "privateKeyPath")]
        key: PathBuf,
        #[serde(flatten)]
        ssh: SshOptions,
    },
    Local {
        shell: Shell,
        #[serde(default)]
        cwd: PathBuf,
        #[serde(flatten)]
        local: LocalOptions,
    },
}

impl Target {
    pub fn label(&self) -> &str {
        match self {
            Self::Serial { port, .. } => port,
            Self::Ssh { host, .. } => host,
            Self::Local { shell, .. } => shell.code(),
        }
    }
}

fn builder(target: &Target) -> Result<CommandBuilder, String> {
    let mut command = match target {
        Target::Local { shell, cwd, local } => {
            let mut command = CommandBuilder::new(shell.program());
            if *shell == Shell::Wsl {
                if !local.distribution.is_empty() {
                    command.arg("-d");
                    command.arg(&local.distribution);
                }
                command.arg("--cd");
                if cwd.as_os_str().is_empty() {
                    command.arg("~");
                } else {
                    command.arg(cwd);
                }
            } else if !cwd.as_os_str().is_empty() {
                command.cwd(cwd);
            } else if let Some(home) = std::env::var_os("USERPROFILE") {
                command.cwd(home);
            }
            match shell {
                Shell::PowerShell | Shell::PowerShell7 => command.arg("-NoLogo"),
                Shell::GitBash if !local.args.is_empty() => command.args(["--login", "-i"]),
                _ => {}
            }
            command.args(&local.args);
            for (key, value) in &local.environment {
                command.env(key, value);
            }
            command
        }
        Target::Ssh { .. } => unreachable!(),
        Target::Serial { .. } => return Err("Serial is not a PTY process".into()),
    };
    command.env("TERM", "xterm-256color");
    Ok(command)
}

pub fn spawn(mut target: Target, data: PathBuf) -> io::Result<(Sender<Command>, Receiver<Event>)> {
    let (commands, requests) = flume::bounded(64);
    let (events, updates) = flume::bounded(64);
    thread::Builder::new()
        .name("shellxu-conpty".into())
        .spawn(move || {
            let mut size = PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            };
            while let Ok(command) = requests.recv() {
                match command {
                    Command::Start | Command::RetrySsh(_) => {
                        if let Command::RetrySsh(secret) = command {
                            let Target::Ssh { ssh, .. } = &mut target else {
                                continue;
                            };
                            ssh.credential_id = None;
                            ssh.secret = secret;
                        }
                        let result = match &target {
                            Target::Ssh { .. } => {
                                crate::ssh::run(&target, &data, &requests, &events, &mut size)
                            }
                            Target::Local { local, shell, .. } => {
                                builder(&target).and_then(|mut command| {
                                    let hook = if local.args.is_empty() {
                                        Some(
                                            crate::integration::Hook::install(
                                                &mut command,
                                                *shell,
                                                local.history_enabled,
                                            )
                                            .map_err(|e| e.to_string())?,
                                        )
                                    } else {
                                        None
                                    };
                                    run_process(
                                        command,
                                        &requests,
                                        &events,
                                        &mut size,
                                        &local.startup_command,
                                        hook,
                                    )
                                })
                            }
                            _ => unreachable!(),
                        };
                        let event = match result {
                            Ok(true) => Event::Disconnected,
                            Ok(false) => return,
                            Err(error) => Event::Failed(error),
                        };
                        if events.send(event).is_err() {
                            return;
                        }
                    }
                    Command::Resize { columns, rows } => {
                        size.cols = columns;
                        size.rows = rows;
                    }
                    _ => {}
                }
            }
        })?;
    Ok((commands, updates))
}

pub fn ssh_io(
    mut stdin: crate::ssh::Writer,
    rx: Receiver<Vec<u8>>,
    requests: &Receiver<Command>,
    events: &Sender<Event>,
    gb: bool,
    size: &mut PtySize,
) -> Result<bool, String> {
    let mut decoder = gb.then(|| encoding_rs::GB18030.new_decoder_without_bom_handling());
    let mut pending = Vec::new();
    let mut last = Instant::now();
    loop {
        for mut bytes in rx.try_iter().take(32) {
            pending.append(&mut bytes);
            last = Instant::now();
            if let Some((offset, upload)) = crate::zmodem::detect(&pending) {
                let tail = pending.split_off(offset);
                if pending.ends_with(b"rz\r") {
                    pending.truncate(pending.len() - 3);
                }
                if !pending.is_empty() {
                    let _ = events.send(Event::Read(crate::serial::decode_output(
                        decoder.as_mut(),
                        &pending,
                    )));
                }
                pending = crate::zmodem::run(upload, tail, &rx, &mut stdin, events);
            }
            let keep = crate::zmodem::partial_header(&pending);
            let len = pending.len() - keep;
            if len > 0 {
                if events
                    .send(Event::Read(crate::serial::decode_output(
                        decoder.as_mut(),
                        &pending[..len],
                    )))
                    .is_err()
                {
                    return Ok(false);
                }
                pending.drain(..len);
            }
        }
        if !pending.is_empty()
            && rx.is_empty()
            && (last.elapsed()
                > Duration::from_millis(if pending.contains(&0x18) {
                    1500
                } else if pending.starts_with(b"rz\r") {
                    120
                } else {
                    8
                })
                || rx.is_disconnected())
        {
            let _ = events.send(Event::Read(crate::serial::decode_output(
                decoder.as_mut(),
                &pending,
            )));
            pending.clear();
        }
        if rx.is_disconnected() && rx.is_empty() {
            return Ok(true);
        }
        match requests.recv_timeout(Duration::from_millis(8)) {
            Ok(Command::Resize { columns, rows }) => {
                size.cols = columns;
                size.rows = rows;
                stdin.resize(size)?;
            }
            Ok(Command::Checked(input)) => {
                input
                    .write(|bytes| {
                        if gb {
                            stdin.write_all(
                                &encoding_rs::GB18030
                                    .encode(&String::from_utf8_lossy(bytes))
                                    .0,
                            )
                        } else {
                            stdin.write_all(bytes)
                        }
                    })
                    .map_err(|e| e.to_string())?;
            }
            Ok(Command::Input(bytes)) => {
                if gb {
                    stdin.write_all(
                        &encoding_rs::GB18030
                            .encode(&String::from_utf8_lossy(&bytes))
                            .0,
                    )
                } else {
                    stdin.write_all(&bytes)
                }
                .map_err(|e| e.to_string())?;
            }
            Ok(Command::Disconnect) => return Ok(true),
            Err(RecvTimeoutError::Disconnected) => return Ok(false),
            _ => {}
        }
    }
}

fn run_process(
    command: CommandBuilder,
    requests: &Receiver<Command>,
    events: &Sender<Event>,
    size: &mut PtySize,
    startup: &str,
    mut hook: Option<crate::integration::Hook>,
) -> Result<bool, String> {
    let pair = native_pty_system()
        .openpty(*size)
        .map_err(|error| error.to_string())?;
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| error.to_string())?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|error| error.to_string())?;
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| error.to_string())?;
    drop(pair.slave);
    let (output, receive) = flume::bounded(32);
    let reader = thread::spawn(move || {
        let mut bytes = [0u8; 8192];
        while let Ok(count) = reader.read(&mut bytes) {
            if count == 0 || output.send(bytes[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let result = (|| {
        if events.send(Event::Connected).is_err() {
            return Ok(false);
        }
        let mut exit_detected = None;
        let mut cursor_request = Some(Vec::new());
        let mut startup = (!startup.is_empty()).then_some(startup);
        loop {
            for _ in 0..32 {
                let Ok(bytes) = receive.try_recv() else {
                    break;
                };
                if let Some(prefix) = &mut cursor_request {
                    prefix.extend_from_slice(&bytes);
                    if prefix.windows(4).any(|bytes| bytes == b"\x1b[6n") {
                        // ConPTY inherits the cursor position at startup. Its host waits for CPR.
                        let (reply, position) = flume::bounded(1);
                        if events.send(Event::CursorPosition(reply)).is_err() {
                            return Ok(false);
                        }
                        let (row, col) = position
                            .recv_timeout(Duration::from_millis(250))
                            .unwrap_or((1, 1));
                        writer
                            .write_all(format!("\x1b[{row};{col}R").as_bytes())
                            .map_err(|error| error.to_string())?;
                        cursor_request = None;
                    } else if prefix.len() > 4 {
                        prefix.drain(..prefix.len() - 3);
                    }
                }
                if let Some(script) = startup.take() {
                    for line in script.lines() {
                        writer
                            .write_all(line.as_bytes())
                            .and_then(|_| writer.write_all(b"\r"))
                            .map_err(|e| e.to_string())?;
                    }
                }
                let bytes = if let Some(h) = &mut hook {
                    h.feed(bytes, events)
                } else {
                    bytes
                };
                if !bytes.is_empty() && events.send(Event::Read(bytes)).is_err() {
                    return Ok(false);
                }
            }
            if child
                .try_wait()
                .map_err(|error| error.to_string())?
                .is_some()
            {
                let since = exit_detected.get_or_insert_with(Instant::now);
                if (receive.is_disconnected() && receive.is_empty())
                    || since.elapsed() >= Duration::from_millis(200)
                {
                    return Ok(true);
                }
            }
            match requests.recv_timeout(Duration::from_millis(12)) {
                Ok(Command::Checked(input)) => {
                    input
                        .write(|bytes| writer.write_all(bytes))
                        .map_err(|e| e.to_string())?;
                }
                Ok(Command::Input(bytes)) => {
                    if let Some(h) = &mut hook {
                        h.input(&bytes);
                    }
                    writer
                        .write_all(&bytes)
                        .map_err(|error| error.to_string())?
                }
                Ok(Command::Resize { columns, rows }) => {
                    size.cols = columns;
                    size.rows = rows;
                    pair.master
                        .resize(*size)
                        .map_err(|error| error.to_string())?;
                }
                Ok(Command::Disconnect) => return Ok(true),
                Err(RecvTimeoutError::Disconnected) => return Ok(false),
                _ => {}
            }
        }
    })();
    let _ = child.kill();
    drop(receive);
    drop(writer);
    drop(pair.master);
    let _ = child.wait();
    let _ = reader.join();
    result
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn windows_conpty_writes_reads_and_reconnects() {
        let (commands, events) = spawn(
            Target::Local {
                shell: Shell::Cmd,
                cwd: PathBuf::new(),
                local: Default::default(),
            },
            std::env::temp_dir(),
        )
        .unwrap();
        for marker in ["SHELLXU_FIRST_PTY", "SHELLXU_RECONNECTED_PTY"] {
            commands.send(Command::Start).unwrap();
            assert!(matches!(
                events.recv_timeout(Duration::from_secs(5)),
                Ok(Event::Connected)
            ));
            commands
                .send(Command::Resize {
                    columns: 100,
                    rows: 28,
                })
                .unwrap();
            assert!(
                wait_contains(&events, ">"),
                "ConPTY did not produce a startup prompt"
            );
            let (left, right) = marker.rsplit_once('_').unwrap();
            commands
                .send(Command::Input(
                    format!("echo {left}_^{right}\r").into_bytes(),
                ))
                .unwrap();
            let mut output = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(8);
            while let Ok(event) = events.recv_deadline(deadline) {
                match event {
                    Event::Read(bytes) => output.extend(bytes),
                    Event::Failed(error) => panic!("ConPTY error: {error}"),
                    Event::Disconnected => break,
                    _ => {}
                }
                if String::from_utf8_lossy(&output).contains(marker) {
                    break;
                }
            }
            assert!(
                String::from_utf8_lossy(&output).contains(marker),
                "PTY output: {:?}",
                String::from_utf8_lossy(&output)
            );
            commands.send(Command::Disconnect).unwrap();
            loop {
                match events.recv_timeout(Duration::from_secs(5)) {
                    Ok(Event::Disconnected) => break,
                    Ok(Event::Read(_) | Event::Local(_, _)) => {}
                    _ => panic!("ConPTY did not disconnect"),
                }
            }
        }
    }

    #[test]
    fn local_startup_and_environment_reach_the_shell() {
        let env = LocalOptions::parse_env("PROBE_TOKEN=one=two\nB=3").unwrap();
        assert!(LocalOptions::parse_env("1A=invalid").is_err());
        assert!(LocalOptions::parse_env("invalid").is_err());
        let local = LocalOptions {
            environment: env,
            startup_command: "echo TEST_%PROBE_TOKEN%".into(),
            ..Default::default()
        };
        let (tx, rx) = spawn(
            Target::Local {
                shell: Shell::Cmd,
                cwd: PathBuf::new(),
                local,
            },
            std::env::temp_dir(),
        )
        .unwrap();
        tx.send(Command::Start).unwrap();
        assert!(wait_contains(&rx, "TEST_one=two"));
        tx.send(Command::Disconnect).unwrap();
    }
    #[test]
    fn default_options_for_legacy_profiles() {
        let Target::Local { local, .. } =
            serde_json::from_str(r#"{"kind":"local","shell":"cmd"}"#).unwrap()
        else {
            panic!()
        };
        assert!(local.history_enabled);
        let Target::Ssh { ssh, .. } =
            serde_json::from_str(r#"{"kind":"ssh","host":"h","username":"u","port":22}"#).unwrap()
        else {
            panic!()
        };
        assert!(ssh.keep_alive);
        assert_eq!((ssh.timeout, ssh.keep_alive_interval), (20, 15));
    }
    #[test]
    #[ignore = "requires the local ShellXu SSH test server"]
    fn windows_ssh_confirms_host_accepts_password_and_remembers_host() {
        let port: u16 = std::env::var("SHELLXU_TEST_SSH_PORT")
            .unwrap()
            .parse()
            .unwrap();
        let data = tempfile::tempdir().unwrap();
        let (commands, events) = spawn(
            Target::Ssh {
                host: "127.0.0.1".into(),
                port,
                username: "test".into(),
                key: PathBuf::new(),
                ssh: Default::default(),
            },
            data.path().to_path_buf(),
        )
        .unwrap();
        for first in [true, false] {
            commands.send(Command::Start).unwrap();
            if first {
                assert!(wait_contains(&events, "fingerprint"));
                commands.send(Command::Input(b"yes\r".to_vec())).unwrap();
            }
            assert!(wait_contains(&events, "password"));
            commands
                .send(Command::Input(b"test-secret\r".to_vec()))
                .unwrap();
            assert!(matches!(
                events.recv_timeout(Duration::from_secs(8)),
                Ok(Event::Read(_))
            ));
            assert!(matches!(
                events.recv_timeout(Duration::from_secs(8)),
                Ok(Event::Connected)
            ));
            assert!(wait_contains(&events, "你好 ShellXu"));
            commands
                .send(Command::Resize {
                    columns: 127,
                    rows: 39,
                })
                .unwrap();
            commands
                .send(Command::Input(b"SSH_ROUNDTRIP\r".to_vec()))
                .unwrap();
            assert!(wait_contains(&events, "SSH_ROUNDTRIP"));
            commands.send(Command::Disconnect).unwrap();
            loop {
                match events.recv_timeout(Duration::from_secs(5)) {
                    Ok(Event::Disconnected) => break,
                    Ok(Event::Read(_)) => {}
                    _ => panic!("SSH did not disconnect"),
                }
            }
        }
        assert!(data.path().join("ssh-known-hosts").is_file());
        {
            let ssh = SshOptions {
                secret: Secret("invalid-test-password".into()),
                ..Default::default()
            };
            let (tx, rx) = spawn(
                Target::Ssh {
                    host: "127.0.0.1".into(),
                    port,
                    username: "test".into(),
                    key: PathBuf::new(),
                    ssh,
                },
                data.path().to_owned(),
            )
            .unwrap();
            tx.send(Command::Start).unwrap();
            match rx.recv_timeout(Duration::from_secs(8)) {
                Ok(Event::Failed(e)) => assert!(e.contains("authentication failed")),
                _ => panic!("bad password accepted"),
            }
            tx.send(Command::RetrySsh(Secret("test-secret".into())))
                .unwrap();
            assert!(wait_contains(&rx, "你好 ShellXu"));
            if std::env::var_os("SHELLXU_Z_TEST").is_some() {
                let dir = tempfile::tempdir().unwrap();
                for upload in [false, true] {
                    let cmd = if upload {
                        "TEST_Z_UPLOAD"
                    } else {
                        "TEST_Z_DOWNLOAD"
                    };
                    tx.send(Command::Input(cmd.as_bytes().to_vec())).unwrap();
                    let mut finished = false;
                    loop {
                        match rx
                            .recv_timeout(Duration::from_secs(10))
                            .expect("transfer timed out")
                        {
                            Event::Offer(o) => {
                                assert_eq!(o.upload, upload);
                                let paths = if upload {
                                    vec![dir.path().join("z1.bin"), dir.path().join("z2.bin")]
                                } else {
                                    vec![dir.path().to_owned()]
                                };
                                o.response.send(paths).unwrap();
                            }
                            Event::Transfer(p) if p.finished => {
                                assert!(p.text.contains("完成"), "{}", p.text);
                                finished = true
                            }
                            Event::Read(bytes)
                                if String::from_utf8_lossy(&bytes).contains("Z_DONE") =>
                            {
                                assert!(finished);
                                break;
                            }
                            Event::Read(bytes) => {
                                assert!(!bytes.contains(&0x18), "ZMODEM header reached terminal");
                                assert!(
                                    !bytes.windows(3).any(|w| w == b"rz\r"),
                                    "sz prefix reached terminal"
                                );
                            }
                            Event::Failed(e) => panic!("{e}"),
                            _ => {}
                        }
                    }
                }
                tx.send(Command::Input(b"AFTER_Z".to_vec())).unwrap();
                assert!(wait_contains(&rx, "AFTER_Z"));
            }
            tx.send(Command::Disconnect).unwrap();
            let ssh = SshOptions {
                secret: Secret("test-secret".into()),
                encoding: crate::serial::Encoding::Gb18030,
                ..Default::default()
            };
            let (tx, rx) = spawn(
                Target::Ssh {
                    host: "127.0.0.1".into(),
                    port,
                    username: "test".into(),
                    key: PathBuf::new(),
                    ssh,
                },
                data.path().to_owned(),
            )
            .unwrap();
            tx.send(Command::Start).unwrap();
            assert!(wait_contains(&rx, "ShellXu"));
            tx.send(Command::Input("串口测试\r".as_bytes().to_vec()))
                .unwrap();
            assert!(wait_contains(&rx, "串口测试"));
            tx.send(Command::Disconnect).unwrap();
            if let Some(key) = std::env::var_os("SHELLXU_TEST_PRIVATE_KEY") {
                let ssh = SshOptions {
                    secret: Secret("test-key-passphrase".into()),
                    ..Default::default()
                };
                let (tx, rx) = spawn(
                    Target::Ssh {
                        host: "127.0.0.1".into(),
                        port,
                        username: "test".into(),
                        key: key.into(),
                        ssh,
                    },
                    data.path().to_owned(),
                )
                .unwrap();
                tx.send(Command::Start).unwrap();
                assert!(wait_contains(&rx, "你好 ShellXu"));
                tx.send(Command::Disconnect).unwrap();
            }
        }
    }

    #[test]
    fn powershell_tracks_directory_and_command() {
        check_directory(Shell::PowerShell)
    }
    #[test]
    fn cmd_tracks_directory_and_command() {
        check_directory(Shell::Cmd)
    }
    #[test]
    fn pwsh_tracks_directory() {
        if std::env::var_os("SHELLXU_TEST_SHELLS").is_some() {
            check_directory(Shell::PowerShell7)
        }
    }
    #[test]
    fn wsl_tracks_directory() {
        if std::env::var_os("SHELLXU_TEST_SHELLS").is_some() {
            check_directory(Shell::Wsl)
        }
    }
    #[test]
    fn bash_tracks_directory() {
        if std::env::var_os("SHELLXU_TEST_SHELLS").is_some() {
            check_directory(Shell::GitBash)
        }
    }
    fn check_directory(shell: Shell) {
        let wsl_cmd = format!("cd /tmp # {}", uuid::Uuid::new_v4());
        let (cmd, expected) = match shell {
            Shell::GitBash => ("cd /c/Windows", r"C:\Windows"),
            Shell::Wsl => (wsl_cmd.as_str(), "/tmp"),
            _ => (r"cd C:\Windows", r"C:\Windows"),
        };
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = spawn(
            Target::Local {
                shell,
                cwd: dir.path().into(),
                local: Default::default(),
            },
            dir.path().into(),
        )
        .unwrap();
        tx.send(Command::Start).unwrap();
        let mut buf = String::new();
        let until = Instant::now() + Duration::from_secs(10);
        while let Ok(ev) = rx.recv_deadline(until) {
            match ev {
                Event::CursorPosition(r) => {
                    let _ = r.send((1, 1));
                }
                Event::Local(_, None) => tx
                    .send(Command::Input(format!("{cmd}\r").into_bytes()))
                    .unwrap(),
                Event::Local(d, Some(entry)) => {
                    assert!(d.eq_ignore_ascii_case(expected), "{d}");
                    assert_eq!(entry.command, cmd);
                    crate::integration::record(dir.path(), entry.clone(), 10000).unwrap();
                    crate::integration::record(dir.path(), entry, 10000).unwrap();
                    assert_eq!(crate::integration::load(dir.path()).unwrap().len(), 1);
                    tx.send(Command::Disconnect).unwrap();
                    return;
                }
                Event::Read(b) => buf.push_str(&String::from_utf8_lossy(&b)),
                Event::Failed(e) => panic!("{e}"),
                _ => {}
            }
        }
        panic!("{buf:?}")
    }
    fn wait_contains(events: &Receiver<Event>, expected: &str) -> bool {
        let mut output = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(8);
        while let Ok(event) = events.recv_deadline(deadline) {
            match event {
                Event::Read(bytes) => output.extend(bytes),
                Event::Failed(error) => panic!("SSH: {error}"),
                Event::Disconnected => break,
                _ => {}
            }
            if String::from_utf8_lossy(&output)
                .to_lowercase()
                .contains(&expected.to_lowercase())
            {
                return true;
            }
        }
        eprintln!(
            "Output while waiting for {expected}: {:?}",
            String::from_utf8_lossy(&output)
        );
        false
    }
}
