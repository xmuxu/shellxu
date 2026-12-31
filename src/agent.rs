use flume::Sender;
use serde_json::{Value, json};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::windows::{
        io::{AsRawHandle, FromRawHandle, RawHandle},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
pub type ResultValue = Result<Value, String>;
pub struct Request {
    pub client: String,
    pub name: String,
    pub method: String,
    pub args: Value,
    pub result: Sender<ResultValue>,
}
pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub struct Server {
    enabled: Arc<AtomicBool>,
    pub epoch: String,
    path: PathBuf,
    address: String,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        mode: u32,
        flags: u32,
        max: u32,
        out: u32,
        input: u32,
        timeout: u32,
        attributes: *const std::ffi::c_void,
    ) -> RawHandle;
    fn PeekNamedPipe(
        pipe: RawHandle,
        buf: *mut u8,
        size: u32,
        read: *mut u32,
        avail: *mut u32,
        left: *mut u32,
    ) -> i32;
    fn ConnectNamedPipe(pipe: RawHandle, overlap: *mut std::ffi::c_void) -> i32;
}
fn listener(address: &str, first: bool) -> io::Result<File> {
    let name: Vec<_> = address.encode_utf16().chain([0]).collect();
    // Duplex byte pipe, local clients only. Reject collisions on the first instance.
    let h = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            3 | if first { 0x80000 } else { 0 },
            8,
            255,
            65536,
            65536,
            0,
            std::ptr::null(),
        )
    };
    if h as isize == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(h) })
}
fn open(address: &str) -> io::Result<File> {
    OpenOptions::new().read(true).write(true).open(address)
}
impl Drop for Server {
    fn drop(&mut self) {
        self.enabled.store(false, Ordering::Release);
        let _ = open(&self.address);
        if fs::read_to_string(&self.path).is_ok_and(|s| s.contains(&self.epoch)) {
            let _ = fs::remove_file(&self.path);
        }
    }
}
fn protect(dir: &Path) -> io::Result<()> {
    let system = PathBuf::from(
        std::env::var_os("SystemRoot").ok_or_else(|| io::Error::other("SystemRoot"))?,
    )
    .join("System32");
    let who = Command::new(system.join("whoami.exe"))
        .args(["/user", "/fo", "csv", "/nh"])
        .creation_flags(0x08000000)
        .output()?;
    let data = String::from_utf8_lossy(&who.stdout);
    let sid = regex::Regex::new(r"S-1-\d+(?:-\d+)+")
        .unwrap()
        .find(&data)
        .ok_or_else(|| io::Error::other("Windows SID"))?
        .as_str();
    let status = Command::new(system.join("icacls.exe"))
        .arg(dir)
        .args(["/inheritance:r", "/grant:r", &format!("*{sid}:(OI)(CI)F")])
        .creation_flags(0x08000000)
        .output()?;
    if !status.status.success() {
        return Err(io::Error::other("Cannot protect control directory"));
    }
    Ok(())
}
pub fn start(root: &Path, tx: Sender<Request>) -> io::Result<Server> {
    let dir = root.join("agent-control");
    fs::create_dir_all(&dir)?;
    protect(&dir)?;
    let path = dir.join("runtime.json");
    let epoch = uuid();
    let address = format!(r"\\.\pipe\ShellXu-{epoch}");
    let mut pipe = listener(&address, true)?;
    let token = format!("{}{}", uuid(), uuid());
    let enabled = Arc::new(AtomicBool::new(true));
    let server = Server {
        enabled: enabled.clone(),
        epoch,
        path: path.clone(),
        address: address.clone(),
    };
    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    write!(
        tmp,
        "{}",
        json!({"version":1,"pid":std::process::id(),"address":address,"token":token})
    )?;
    tmp.persist(path)?;
    thread::Builder::new()
        .name("agent-pipe".into())
        .spawn(move || {
            while enabled.load(Ordering::Acquire) {
                if unsafe { ConnectNamedPipe(pipe.as_raw_handle(), std::ptr::null_mut()) } == 0
                    && io::Error::last_os_error().raw_os_error() != Some(535)
                {
                    break;
                }
                if !enabled.load(Ordering::Acquire) {
                    break;
                }
                let Ok(next) = listener(&address, false) else {
                    break;
                };
                let tx = tx.clone();
                let token = token.clone();
                let active = enabled.clone();
                thread::spawn(move || {
                    let id = uuid();
                    let _ = serve(pipe, &token, &id, &active, &tx);
                    let _ = tx.send(Request {
                        client: id,
                        name: String::new(),
                        method: "disconnect".into(),
                        args: Value::Null,
                        result: flume::bounded(1).0,
                    });
                });
                pipe = next;
            }
        })?;
    Ok(server)
}
fn line(reader: &mut impl BufRead) -> io::Result<Value> {
    let mut data = String::new();
    reader.take(2097152).read_line(&mut data)?;
    if !data.ends_with('\n') {
        return Err(io::Error::other("Invalid pipe frame"));
    }
    Ok(serde_json::from_str(&data)?)
}
fn serve(
    pipe: File,
    token: &str,
    id: &str,
    active: &AtomicBool,
    tx: &Sender<Request>,
) -> io::Result<()> {
    let mut reader = BufReader::new(pipe);
    let hello = line(&mut reader)?;
    if hello["method"] != "hello" || hello["token"] != token {
        return Ok(());
    }
    let name: String = hello["clientName"]
        .as_str()
        .unwrap_or("MCP")
        .chars()
        .filter(|c| !c.is_control())
        .take(80)
        .collect();
    writeln!(
        reader.get_mut(),
        "{}",
        json!({"id":hello["id"],"ok":true,"result":{"clientId":id}})
    )?;
    while active.load(Ordering::Acquire) {
        let q = line(&mut reader)?;
        let method = q["method"].as_str().unwrap_or_default();
        let mut call = |method: &str, args: Value| -> ResultValue {
            if !active.load(Ordering::Acquire)
                || unsafe {
                    PeekNamedPipe(
                        reader.get_ref().as_raw_handle(),
                        std::ptr::null_mut(),
                        0,
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                        std::ptr::null_mut(),
                    )
                } == 0
            {
                return Err("CONTROL_DISABLED: 客户端已断开或控制服务已关闭".into());
            }
            let write_timeout = if args["_boot"] == true && method != "read_output" {
                Some(Duration::from_millis(
                    args["_writeMs"].as_u64().unwrap_or(5000),
                ))
            } else {
                None
            };
            let (result, reply) = flume::bounded(1);
            tx.send(Request {
                client: id.into(),
                name: name.clone(),
                method: method.into(),
                args,
                result,
            })
            .map_err(|_| "Closed")?;
            if let Some(timeout) = write_timeout {
                return reply
                    .recv_timeout(timeout)
                    .map_err(|_| "SERIAL_WRITE_TIMEOUT: 串口写入未在时限内完成")?;
            }
            reply.recv().map_err(|_| "Closed")?
        };
        let result = dispatch(method, q["params"].clone(), &mut call);
        let response = match result {
            Ok(v) => json!({"id":q["id"],"ok":true,"result":v}),
            Err(e) => json!({"id":q["id"],"ok":false,"error":e}),
        };
        writeln!(reader.get_mut(), "{response}")?;
    }
    Ok(())
}
fn dispatch(
    method: &str,
    mut args: Value,
    call: &mut impl FnMut(&str, Value) -> ResultValue,
) -> ResultValue {
    static TOOLS: std::sync::LazyLock<Value> =
        std::sync::LazyLock::new(|| serde_json::from_str(crate::agent_schema::TOOLS).unwrap());
    let tools = &*TOOLS;
    let schema = &tools
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == method)
        .ok_or("Unknown tool")?["inputSchema"];
    if !args.is_object() {
        return Err("Expected arguments".into());
    }
    if method == "mark_debug_log"
        && let Some(t) = args["text"].as_str()
    {
        args["text"] = json!(t.trim());
    }
    for (k, v) in args.as_object().unwrap() {
        let spec = &schema["properties"][k];
        let ok = match spec["type"].as_str() {
            Some("integer") => v.as_u64().is_some_and(|n| {
                n >= spec["minimum"].as_u64().unwrap_or(0)
                    && n <= spec["maximum"].as_u64().unwrap_or(u64::MAX)
            }),
            Some("boolean") => v.is_boolean(),
            Some("string") => v.as_str().is_some_and(|s| {
                if let Some(values) = spec["enum"].as_array()
                    && !values.contains(v)
                {
                    return false;
                }
                if spec["format"] == "uuid"
                    && !(s.len() == 36
                        && uuid::Uuid::parse_str(s).is_ok_and(|id| {
                            id.is_nil()
                                || id.is_max()
                                || (id.get_variant() == uuid::Variant::RFC4122
                                    && (1..=8).contains(&id.get_version_num()))
                        }))
                {
                    return false;
                }
                let n = s.encode_utf16().count() as u64;
                n >= spec["minLength"].as_u64().unwrap_or(0)
                    && n <= spec["maxLength"].as_u64().unwrap_or(u64::MAX)
            }),
            _ => false,
        };
        if !ok {
            return Err(format!("Invalid {k}"));
        }
    }
    for key in schema["required"].as_array().into_iter().flatten() {
        if args[key.as_str().unwrap()].is_null() {
            return Err(format!("Missing {key}"));
        }
    }
    if method == "reboot_into_uboot" {
        let key = args["key"].as_str().unwrap_or_default();
        let stop = args["stopText"].as_str().unwrap_or_default();
        if key.len() != 1 || !matches!(key.as_bytes()[0], 32..=126) || stop.trim().is_empty() {
            return Err("Invalid boot parameters".into());
        }
        if args["successText"]
            .as_str()
            .is_some_and(|m| m.trim().is_empty())
        {
            return Err("Invalid successText".into());
        }
        return boot(&args, call);
    }
    if !matches!(method, "wait_for_output" | "read_output") {
        return call(method, args);
    }
    let wait = method == "wait_for_output";
    let ms = if wait {
        args["timeoutMs"].as_u64().unwrap_or(10000)
    } else {
        args["waitMs"].as_u64().unwrap_or(0)
    };
    let until = Instant::now() + Duration::from_millis(ms);
    let limit = args["maxBytes"].as_u64().unwrap_or(65536) as usize;
    let needle = args["text"].as_str().unwrap_or_default().to_owned();
    if wait {
        // Search full chunks independently of the bounded response size.
        args["maxBytes"] = json!(65536);
        args["_fromEnd"] = json!(args["cursor"].is_null());
    }
    let mut collected = String::new();
    let mut suffix = String::new();
    let mut truncated = false;
    let mut gap = false;
    loop {
        let v = call("read_output", args.clone())?;
        let chunk = v["text"].as_str().unwrap_or_default();
        if !wait && (!chunk.is_empty() || Instant::now() >= until) {
            return Ok(v);
        }
        if wait {
            if v["truncated"] == true {
                gap = true;
                suffix.clear();
            }
            let prefix = suffix.len();
            suffix.push_str(chunk);
            let hit = suffix.find(&needle).map(|pos| pos + needle.len() - prefix);
            let consumed = hit.unwrap_or(chunk.len());
            collected.push_str(&chunk[..consumed]);
            if collected.len() > limit {
                let n = collected.ceil_char_boundary(collected.len() - limit);
                collected.drain(..n);
                truncated = true;
            }
            if hit.is_some() || Instant::now() >= until {
                let mut cursor = v["nextCursor"].clone();
                // Leave bytes after the first match for a subsequent read or wait.
                if consumed < chunk.len() {
                    let (epoch, offset) = cursor
                        .as_str()
                        .and_then(|s| s.rsplit_once(':'))
                        .ok_or("Invalid cursor")?;
                    let end = offset
                        .parse::<u64>()
                        .ok()
                        .and_then(|n| n.checked_sub((chunk.len() - consumed) as u64))
                        .ok_or("Invalid cursor")?;
                    cursor = json!(format!("{epoch}:{end}"));
                }
                return Ok(
                    json!({"matched":hit.is_some(),"timedOut":hit.is_none(),"text":collected,"nextCursor":cursor,"truncated":truncated||gap,"outputGap":gap}),
                );
            }
            // A partial match must be strictly shorter than the full needle.
            let skip = suffix.ceil_char_boundary(suffix.len().saturating_sub(needle.len() - 1));
            suffix.drain(..skip);
            args["_fromEnd"] = json!(false);
        }
        args["cursor"] = v["nextCursor"].clone();
        args["_poll"] = json!(true);
        if v["hasMore"] != true {
            thread::sleep(
                until
                    .saturating_duration_since(Instant::now())
                    .min(Duration::from_millis(30)),
            );
        }
    }
}
fn boot(args: &Value, call: &mut impl FnMut(&str, Value) -> ResultValue) -> ResultValue {
    let start = Instant::now();
    let session = &args["sessionId"];
    let original = call("boot_prepare", args.clone())?["outputCursor"].clone();
    let mut phase = "reboot";
    let mut writes = 0;
    let mut reboot = false;
    let mut entered = false;
    let mut stop = false;
    let mut command = args.clone();
    command["_boot"] = json!(true);
    command["_poll"] = json!(true);
    let operation = (|| -> Result<&'static str, String> {
        let sent = call("boot_start", command.clone())?;
        reboot = true;
        let mut cursor = sent["outputCursor"].clone();
        phase = "repeat";
        let interval = Duration::from_millis(args["intervalMs"].as_u64().unwrap_or(20));
        for marker in [args["stopText"].as_str(), args["successText"].as_str()]
            .into_iter()
            .flatten()
        {
            let deadline = Instant::now()
                + Duration::from_millis(if entered {
                    args["successTimeoutMs"].as_u64().unwrap_or(3000)
                } else {
                    args["repeatTimeoutMs"].as_u64().unwrap_or(10000)
                });
            let mut suffix = String::new();
            let mut next = Instant::now();
            loop {
                let mut read = command.clone();
                read["cursor"] = cursor.clone();
                let part = call("read_output", read)?;
                if part["truncated"] == true {
                    suffix.clear();
                }
                cursor = part["nextCursor"].clone();
                suffix.push_str(part["text"].as_str().unwrap_or(""));
                if suffix.contains(marker) {
                    break;
                }
                let skip = suffix.ceil_char_boundary(suffix.len().saturating_sub(marker.len() - 1));
                suffix.drain(..skip);
                let now = Instant::now();
                if now >= deadline {
                    return Ok(if entered {
                        "success_timeout"
                    } else {
                        "stop_timeout"
                    });
                }
                if !entered && now >= next {
                    let mut press = command.clone();
                    press["text"] = args["key"].clone();
                    press["appendEnter"] = json!(false);
                    press["_writeMs"] = json!((deadline - now).as_millis().clamp(1, 5000) as u64);
                    call("send_command", press)?;
                    writes += 1;
                    next = now + interval;
                }
                if part["hasMore"] != true {
                    let wake = if entered {
                        deadline
                    } else {
                        deadline.min(next)
                    };
                    thread::sleep(
                        wake.saturating_duration_since(Instant::now())
                            .min(Duration::from_millis(8)),
                    );
                }
            }
            if entered {
                return Ok("entered_uboot");
            }
            stop = true;
            phase = "enter";
            let mut enter = command.clone();
            enter["key"] = json!("Enter");
            cursor = call("send_key", enter)?["outputCursor"].clone();
            entered = true;
            if args["successText"].is_string() {
                phase = "verify";
            }
        }
        Ok("enter_sent")
    })();
    let elapsed = start.elapsed().as_millis() as u64;
    let status = match &operation {
        Ok(status) => *status,
        Err(e)
            if [
                "LEASE_REVOKED",
                "SESSION_DISCONNECTED",
                "CONTROL_DISABLED",
                "OUTPUT_RESET",
                "Disabled",
                "Closed",
            ]
            .iter()
            .any(|p| e.starts_with(p)) =>
        {
            "cancelled"
        }
        Err(_) => "write_failed",
    };
    let mut result = call(
        "read_output",
        json!({"sessionId":session,"cursor":original,"maxBytes":65536}),
    )
    .unwrap_or_else(|_| json!({"text":"","nextCursor":original,"truncated":true,"hasMore":false}));
    let fields = json!({"sessionId":session,"phase":phase,"status":status,"keyWrites":writes,"rebootSent":reboot,"enterSent":entered,"stopMatched":stop,"successMatched":status=="entered_uboot","elapsedMs":elapsed});
    result
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    if let Err(e) = operation {
        result["error"] = json!(e);
    }
    Ok(result)
}
fn exchange(reader: &mut BufReader<File>, q: Value) -> io::Result<Value> {
    writeln!(reader.get_mut(), "{q}")?;
    line(reader)
}
#[test]
fn waits_start_live_and_preserve_following_output() {
    let id = uuid();
    let mut output = crate::automation::Output::default();
    output.append("old 已就绪".as_bytes(), 2048);
    let mut chunks = ["", "已就", "绪后续"].into_iter();
    let result = dispatch(
        "wait_for_output",
        json!({"sessionId":id,"text":"已就绪","maxBytes":4}),
        &mut |_, a| {
            output.append(chunks.next().unwrap().as_bytes(), 2048);
            output.read_bytes(&id, &a)
        },
    )
    .unwrap();
    assert_eq!(result["text"], "绪");
    assert_eq!(result["matched"], true);
    assert_eq!(result["truncated"], true);
    assert_eq!(result["outputGap"], false);
    let next = dispatch(
        "wait_for_output",
        json!({"sessionId":id,"text":"后续","cursor":result["nextCursor"]}),
        &mut |_, a| output.read_bytes(&id, &a),
    )
    .unwrap();
    assert_eq!(next["text"], "后续");
    assert_eq!(next["nextCursor"], output.end_cursor(&id));
}
#[test]
fn waits_never_join_text_across_an_output_gap() {
    let id = uuid();
    let mut chunks = [("ab", false), ("c later abc", true)].into_iter();
    let result = dispatch(
        "wait_for_output",
        json!({"sessionId":id,"text":"abc","cursor":"a:0"}),
        &mut |_, _| {
            let (part, gap) = chunks.next().unwrap();
            Ok(json!({"text":part,"nextCursor":"a:200","truncated":gap,"hasMore":true}))
        },
    )
    .unwrap();
    assert_eq!(result["text"], "abc later abc");
    assert_eq!(result["outputGap"], true);
    assert_eq!(result["nextCursor"], "a:200");
}
#[test]
fn waits_timeout_without_replaying_history() {
    let id = uuid();
    let mut output = crate::automation::Output::default();
    output.append(b"ready", 1024);
    let result = dispatch(
        "wait_for_output",
        json!({"sessionId":id,"text":"ready","timeoutMs":2}),
        &mut |_, a| output.read_bytes(&id, &a),
    )
    .unwrap();
    assert_eq!(result["timedOut"], true);
    assert_eq!(result["text"], "");
}
#[test]
fn boot_error_and_timeout_results() {
    for expected in [
        "write_failed",
        "cancelled",
        "stop_timeout",
        "success_timeout",
        "enter_sent",
    ] {
        let mut args = json!({"sessionId":uuid(),"leaseId":uuid(),"key":"b","stopText":"halt","repeatTimeoutMs":100,"successTimeoutMs":100});
        if expected == "success_timeout" {
            args["successText"] = json!("=>");
        }
        let result=dispatch("reboot_into_uboot",args,&mut |method,_|match method{
            "boot_start" if expected=="write_failed"=>Err("I/O".into()),
            "read_output" if expected=="cancelled"=>Err("LEASE_REVOKED".into()),
            "read_output"=>Ok(json!({"text":if expected=="stop_timeout"{""}else{"halt"},"nextCursor":"a:4","truncated":false,"hasMore":false})),
            _=>Ok(json!({"outputCursor":"a:0"}))
        }).unwrap();
        assert_eq!(result["status"], expected);
        assert_eq!(
            result["enterSent"],
            matches!(expected, "success_timeout" | "enter_sent")
        );
        assert_eq!(result["rebootSent"], expected != "write_failed");
    }
}
#[test]
fn boot_sequence_handles_split_marker() {
    let mut seen = Vec::new();
    let mut pieces = ["boot", "ing", "prompt"].into_iter();
    let v=dispatch("reboot_into_uboot",json!({"sessionId":uuid(),"leaseId":uuid(),"key":"u","stopText":"booting","successText":"prompt","intervalMs":10}),&mut|m,a|{seen.push(m.to_string());match m{
"read_output"=>Ok(json!({"text":pieces.next().unwrap_or("summary"),"nextCursor":"x"})),
"send_command"=>{assert_eq!(a["text"],"u");assert_eq!(a["appendEnter"],false);Ok(Value::Null)},
"send_key"=>{assert_eq!(a["key"],"Enter");Ok(Value::Null)},
_=>Ok(json!({"outputCursor":"x"}))
}}).unwrap();
    assert_eq!(v["status"], "entered_uboot");
    assert_eq!(
        seen,
        [
            "boot_prepare",
            "boot_start",
            "read_output",
            "send_command",
            "read_output",
            "send_key",
            "read_output",
            "read_output"
        ]
    );
}
#[test]
fn rejects_invalid_agent_inputs_before_writing() {
    let id = uuid();
    let lease = uuid();
    for (method, input) in [
        (
            "send_command",
            json!({"sessionId":"not-a-uuid","leaseId":lease,"text":"test"}),
        ),
        (
            "send_key",
            json!({"sessionId":id,"leaseId":lease,"key":"F12"}),
        ),
        (
            "mark_debug_log",
            json!({"sessionId":id,"leaseId":lease,"text":" \t "}),
        ),
        ("acquire_session", json!({"sessionId":id,"ttlSeconds":301})),
        ("read_output", json!({"sessionId":id,"maxBytes":65537})),
        (
            "reboot_into_uboot",
            json!({"sessionId":id,"leaseId":lease,"key":"b","stopText":"stop","successText":"  "}),
        ),
        (
            "reboot_into_uboot",
            json!({"sessionId":id,"leaseId":lease,"key":"bb","stopText":"stop"}),
        ),
    ] {
        assert!(dispatch(method, input, &mut |_, _| panic!("unexpected write")).is_err());
    }
}
#[test]
fn output_eviction_and_utf8() {
    let mut out = crate::automation::Output::default();
    out.append(&vec![b'a'; 2 * 1024 * 1024], 2 * 1024 * 1024);
    out.append("中文".as_bytes(), 2 * 1024 * 1024);
    let v = out.read_bytes("test", &json!({"cursor":"test:0"})).unwrap();
    assert_eq!(v["truncated"], true);
    assert_eq!(v["text"].as_str().unwrap().len(), 65536);
    assert_eq!(
        out.read_bytes("test", &json!({"maxBytes":4})).unwrap()["text"],
        "文"
    );
    assert!(out.read_bytes("test", &json!({"cursor":"old:1"})).is_err());
}
pub fn stdio() -> io::Result<()> {
    let mut client = None;
    let mut current_address = String::new();
    let mut name = "MCP".to_string();
    let mut override_name = None;
    let mut root = crate::workspace::data_directory();
    let mut argv = std::env::args_os();
    while let Some(a) = argv.next() {
        if a == "--client-name" {
            override_name = argv.next().and_then(|v| v.into_string().ok());
        }
        if a == "--agent-data-dir"
            && let Some(p) = argv.next()
        {
            root = p.into();
        }
    }
    for raw in io::stdin().lock().lines() {
        let q: Value = serde_json::from_str(&raw?)?;
        let Some(id) = q.get("id") else { continue };
        let result = match q["method"].as_str() {
            Some("initialize") => {
                name = override_name
                    .as_deref()
                    .or_else(|| q["params"]["clientInfo"]["name"].as_str())
                    .unwrap_or("MCP")
                    .into();
                json!({"protocolVersion":q["params"]["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"ShellXu","version":env!("CARGO_PKG_VERSION")}})
            }
            Some("ping") => json!({}),
            Some("tools/list") => {
                json!({"tools":serde_json::from_str::<Value>(crate::agent_schema::TOOLS)?})
            }
            Some("tools/call") => {
                let r = (|| -> io::Result<Value> {
                    let file =
                        fs::read(root.join("agent-control/runtime.json")).map_err(|err| {
                            if err.kind() == io::ErrorKind::NotFound {
                                io::Error::other("ShellXu 控制服务尚未启用或正在重启，请稍后重试。")
                            } else {
                                err
                            }
                        })?;
                    let runtime: Value = serde_json::from_slice(&file)
                        .map_err(|_| io::Error::other("无效的控制服务发现文件"))?;
                    if runtime["version"] != 1 || !runtime["token"].is_string() {
                        return Err(io::Error::other("无效的控制服务发现文件"));
                    }
                    let address = runtime["address"]
                        .as_str()
                        .filter(|a| a.starts_with(r"\\.\pipe\ShellXu-"))
                        .ok_or_else(|| io::Error::other("无效的控制服务发现文件"))?;
                    if client.is_none() || current_address != address {
                        current_address = address.to_string();
                        let mut pipe = BufReader::new(open(address)?);
                        let answer = exchange(
                            &mut pipe,
                            json!({"id":0,"method":"hello","clientName":name,"token":runtime["token"]}),
                        )?;
                        if answer["ok"] != true {
                            return Err(io::Error::other("Authentication failed"));
                        }
                        client = Some(pipe)
                    }
                    exchange(
                        client.as_mut().unwrap(),
                        json!({"id":id,"method":q["params"]["name"],"params":q["params"].get("arguments").cloned().unwrap_or(json!({}))}),
                    )
                })();
                let (error, text) = match r {
                    Ok(v) if v["ok"] == true => (false, v["result"].to_string()),
                    Ok(v) => (true, v["error"].as_str().unwrap_or("MCP error").to_owned()),
                    Err(e) => {
                        client = None;
                        (true, e.to_string())
                    }
                };
                let mut result = json!({"content":[{"type":"text","text":text}]});
                if error {
                    result["isError"] = json!(true);
                }
                result
            }
            _ => {
                println!(
                    "{}",
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})
                );
                continue;
            }
        };
        println!("{}", json!({"jsonrpc":"2.0","id":id,"result":result}));
        io::stdout().flush()?;
    }
    Ok(())
}
