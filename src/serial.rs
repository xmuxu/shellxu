use flume::{Receiver, Sender};
use serde::{Deserialize, Serialize};
use serialport::SerialPort;
use std::io::{self, Write};
use std::thread;
use std::time::{Duration, Instant};

pub const BAUD_RATES: [u32; 10] = [
    9_600, 19_200, 38_400, 57_600, 115_200, 230_400, 460_800, 921_600, 1_000_000, 1_500_000,
];

#[derive(Clone, Debug, PartialEq)]
pub struct Port {
    pub name: String,
    pub baud: u32,
    pub options: Options,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub data_bits: u8,
    pub stop_bits: f32,
    pub parity: Parity,
    pub flow_control: Flow,
    pub newline: Newline,
    pub encoding: Encoding,
    pub timestamp: Timestamp,
    pub backspace: Backspace,
    pub local_echo: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant: Option<crate::debug_wire::Settings>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            data_bits: 8,
            stop_bits: 1.,
            parity: Parity::None,
            flow_control: Flow::None,
            newline: Newline::CR,
            encoding: Encoding::Utf8,
            timestamp: Timestamp::None,
            backspace: Backspace::Del,
            local_echo: false,
            assistant: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Parity {
    None,
    Even,
    Odd,
    Mark,
    Space,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Flow {
    None,
    Hardware,
    Software,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Newline {
    CR,
    LF,
    CrLf,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Encoding {
    Utf8,
    Gb18030,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Timestamp {
    None,
    Time,
    Datetime,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum Backspace {
    Del,
    Bs,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Field {
    Data,
    Stop,
    Parity,
    Flow,
    Newline,
    Encoding,
    Timestamp,
    Backspace,
    DebugView,
    DebugSend,
    DebugEnding,
}

impl Field {
    pub const ALL: [Self; 8] = [
        Self::Data,
        Self::Stop,
        Self::Parity,
        Self::Flow,
        Self::Newline,
        Self::Encoding,
        Self::Timestamp,
        Self::Backspace,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Self::Data => "数据位",
            Self::Stop => "停止位",
            Self::Parity => "校验位",
            Self::Flow => "流控",
            Self::Newline => "发送换行",
            Self::Encoding => "字符编码",
            Self::Timestamp => "接收时间戳",
            Self::Backspace => "退格键",
            Self::DebugView => "接收显示",
            Self::DebugSend => "发送格式",
            Self::DebugEnding => "发送换行",
        }
    }

    pub fn choices(self) -> &'static [&'static str] {
        match self {
            Self::Data => &["5", "6", "7", "8"],
            Self::Stop => &["1", "1.5", "2"],
            Self::Parity => &["无", "偶校验", "奇校验", "Mark", "Space"],
            Self::Flow => &["无", "RTS/CTS 硬件流控", "XON/XOFF 软件流控"],
            Self::Newline => &["CR", "LF", "CRLF"],
            Self::Encoding => &["UTF-8", "GB18030（中文）"],
            Self::Timestamp => &["关闭", "时间（HH:mm:ss.SSS）", "日期和时间"],
            Self::DebugView => &["文本", "HEX", "HEX + ASCII"],
            Self::DebugSend => &["文本", "HEX"],
            Self::DebugEnding => &["不追加换行", "CR", "LF", "CRLF"],
            Self::Backspace => &["DEL（0x7F，默认）", "BS（0x08）"],
        }
    }

    pub fn selected(self, options: &Options) -> &'static str {
        let index = match self {
            Self::Data => usize::from(options.data_bits.clamp(5, 8) - 5),
            Self::Stop => {
                if options.stop_bits == 1.5 {
                    1
                } else if options.stop_bits == 2. {
                    2
                } else {
                    0
                }
            }
            Self::Parity => options.parity as usize,
            Self::Flow => options.flow_control as usize,
            Self::Newline => options.newline as usize,
            Self::Encoding => options.encoding as usize,
            Self::Timestamp => options.timestamp as usize,
            Self::Backspace => options.backspace as usize,
            Self::DebugView => options.assistant.as_ref().map_or(0, |s| s.view.min(2)),
            Self::DebugSend => options.assistant.as_ref().is_some_and(|s| s.hex) as usize,
            Self::DebugEnding => options.assistant.as_ref().map_or(3, |s| s.ending.min(3)),
        };
        self.choices()[index]
    }

    pub fn select(self, options: &mut Options, index: usize) {
        if index >= self.choices().len() {
            return;
        }
        match self {
            Self::Data => options.data_bits = 5 + index as u8,
            Self::Stop => options.stop_bits = [1., 1.5, 2.][index],
            Self::Parity => {
                options.parity = [
                    Parity::None,
                    Parity::Even,
                    Parity::Odd,
                    Parity::Mark,
                    Parity::Space,
                ][index]
            }
            Self::Flow => {
                options.flow_control = [Flow::None, Flow::Hardware, Flow::Software][index]
            }
            Self::Newline => options.newline = [Newline::CR, Newline::LF, Newline::CrLf][index],
            Self::Encoding => options.encoding = [Encoding::Utf8, Encoding::Gb18030][index],
            Self::Timestamp => {
                options.timestamp = [Timestamp::None, Timestamp::Time, Timestamp::Datetime][index]
            }
            Self::DebugView => options.assistant.get_or_insert_default().view = index,
            Self::DebugSend => options.assistant.get_or_insert_default().hex = index == 1,
            Self::DebugEnding => options.assistant.get_or_insert_default().ending = index,
            Self::Backspace => options.backspace = [Backspace::Del, Backspace::Bs][index],
        }
    }
}

pub fn show_timestamps(
    bytes: Vec<u8>,
    setting: Timestamp,
    line_start: &mut bool,
    now: chrono::DateTime<chrono::Local>,
) -> Vec<u8> {
    if setting == Timestamp::None {
        return bytes;
    }
    let stamp = match setting {
        Timestamp::Time => now.format("[%H:%M:%S%.3f] ").to_string(),
        Timestamp::Datetime => now.format("[%Y-%m-%d %H:%M:%S%.3f] ").to_string(),
        Timestamp::None => unreachable!(),
    };
    let mut output = Vec::with_capacity(bytes.len() + stamp.len());
    for byte in bytes {
        if matches!(byte, b'\r' | b'\n') {
            *line_start = true;
        } else if *line_start {
            output.extend_from_slice(stamp.as_bytes());
            *line_start = false;
        }
        output.push(byte);
    }
    output
}

impl Options {
    pub fn validate(&self) -> bool {
        (5..=8).contains(&self.data_bits) && [1., 1.5, 2.].contains(&self.stop_bits)
    }
}

impl Backspace {
    pub fn code(self, alternate: bool) -> u8 {
        if (self == Self::Bs) != alternate {
            8
        } else {
            127
        }
    }
}

pub struct CheckedInput {
    pub bytes: Vec<u8>,
    pub owner: std::sync::Weak<()>,
    pub expires: Instant,
    pub reply: Sender<Result<(), String>>,
}
impl CheckedInput {
    pub fn write<T>(&self, send: impl FnOnce(&[u8]) -> io::Result<T>) -> io::Result<Option<T>> {
        if self.owner.strong_count() == 0
            || Instant::now() >= self.expires
            || self.reply.is_disconnected()
        {
            let _ = self.reply.try_send(Err("Control expired".into()));
            return Ok(None);
        }
        let result = send(&self.bytes);
        let _ = self
            .reply
            .try_send(result.as_ref().map(|_| ()).map_err(|e| e.to_string()));
        result.map(Some)
    }
}
#[test]
fn expired_input_is_discarded_before_transport_write() {
    let owner = std::sync::Arc::new(());
    let (reply, rx) = flume::bounded(1);
    let input = CheckedInput {
        owner: std::sync::Arc::downgrade(&owner),
        expires: Instant::now() + Duration::from_secs(2),
        bytes: vec![1],
        reply,
    };
    drop(owner);
    let result: io::Result<Option<()>> = input.write(|_| panic!("stale write"));
    assert!(result.unwrap().is_none());
    assert!(rx.recv().unwrap().is_err());
}
pub enum Command {
    Monitor(bool),
    Packet(Vec<u8>, std::sync::Arc<std::sync::atomic::AtomicBool>),
    Checked(CheckedInput),
    Connect(Port),
    Start,
    RetrySsh(crate::pty::Secret),
    Disconnect,
    Input(Vec<u8>),
    Upload(crate::transfer::Upload),
    Break,
    Resize { columns: u16, rows: u16 },
}

pub enum Event {
    Wire(
        Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
        Vec<u8>,
        i64,
        Instant,
    ),
    Local(String, Option<crate::integration::Entry>),
    CursorPosition(flume::Sender<(usize, usize)>),
    Offer(crate::zmodem::Offer),
    Transfer(crate::transfer::Progress),
    Connected,
    Disconnected,
    Read(Vec<u8>),
    Echo(Vec<u8>),
    Notice(String),
    Failed(String),
}

pub fn available_ports() -> Result<Vec<(String, String)>, serialport::Error> {
    let mut ports: Vec<_> = serialport::available_ports()?
        .into_iter()
        .map(|p| {
            let label = match p.port_type {
                serialport::SerialPortType::UsbPort(info) => info
                    .product
                    .filter(|s| !s.trim().is_empty())
                    .or(info.manufacturer)
                    .unwrap_or_else(|| format!("USB {:04X}:{:04X}", info.vid, info.pid)),
                serialport::SerialPortType::BluetoothPort => "Bluetooth".into(),
                serialport::SerialPortType::PciPort => "PCI".into(),
                _ => crate::locale::tr("串口设备").to_string(),
            };
            (p.port_name, label)
        })
        .collect();
    ports.sort();
    ports.dedup_by(|a, b| a.0 == b.0);
    Ok(ports)
}

pub fn spawn() -> io::Result<(Sender<Command>, Receiver<Event>)> {
    let (commands, requests) = flume::bounded(64);
    let (events, updates) = flume::bounded(64);
    thread::Builder::new()
        .name("shellxu-serial".into())
        .spawn(move || run(requests, events))?;
    Ok((commands, updates))
}

#[cfg(windows)]
mod trace {
    use super::*;
    use std::{fs::File, os::windows::io::AsRawHandle, path::PathBuf};
    use windows_sys::Win32::Devices::Communication::{COMSTAT, ClearCommError};

    struct Sample {
        offset: u64,
        before: u128,
        after: u128,
        errors: u32,
        queued: u32,
        bytes: Vec<u8>,
    }

    // Opt-in for a single diagnostic port. Never block the receive loop on disk I/O.
    pub(super) struct Capture {
        handle: usize,
        start: Instant,
        offset: u64,
        sender: Option<Sender<Sample>>,
        worker: Option<thread::JoinHandle<()>>,
    }

    impl Capture {
        pub fn open(name: &str, port: &serialport::COMPort) -> io::Result<Option<Self>> {
            if std::env::var("SHELLXU_TRACE_PORT").as_deref() != Ok(name) {
                return Ok(None);
            }
            let Some(dir) = std::env::var_os("SHELLXU_TRACE_DIR").map(PathBuf::from) else {
                return Ok(None);
            };
            let raw = File::create_new(dir.join("rx.bin"))?;
            let index = File::create_new(dir.join("rx.csv"))?;
            let (tx, rx) = flume::bounded::<Sample>(256);
            let worker = thread::Builder::new()
                .name("serial-trace".into())
                .spawn(move || {
                    let result = Self::write(raw, index, rx);
                    if let Err(err) = result {
                        eprintln!("serial capture failed: {err}");
                    }
                })?;
            Ok(Some(Self {
                handle: port.as_raw_handle() as usize,
                start: Instant::now(),
                offset: 0,
                sender: Some(tx),
                worker: Some(worker),
            }))
        }
        fn write(raw: File, index: File, rx: Receiver<Sample>) -> io::Result<()> {
            let mut raw = io::BufWriter::new(raw);
            let mut index = io::BufWriter::new(index);
            writeln!(index, "offset,before_us,after_us,errors,queued,length")?;
            let mut pending = false;
            loop {
                let s = if pending {
                    match rx.recv_timeout(Duration::from_millis(100)) {
                        Ok(s) => s,
                        Err(flume::RecvTimeoutError::Disconnected) => break,
                        Err(flume::RecvTimeoutError::Timeout) => {
                            raw.flush()?;
                            index.flush()?;
                            pending = false;
                            continue;
                        }
                    }
                } else if let Ok(s) = rx.recv() {
                    s
                } else {
                    break;
                };
                pending = true;
                raw.write_all(&s.bytes)?;
                writeln!(
                    index,
                    "{},{},{},{},{},{}",
                    s.offset,
                    s.before,
                    s.after,
                    s.errors,
                    s.queued,
                    s.bytes.len()
                )?;
            }
            raw.flush()?;
            index.flush()?;
            raw.get_ref().sync_data()?;
            index.get_ref().sync_data()
        }
        pub fn now(&self) -> u128 {
            self.start.elapsed().as_micros()
        }
        pub fn record(&mut self, before: u128, bytes: &[u8]) {
            let after = self.now();
            let mut status = COMSTAT::default();
            let mut errors = 0;
            // SAFETY: the COMPort owning this handle is still open on this thread.
            if unsafe { ClearCommError(self.handle as _, &mut errors, &mut status) } == 0 {
                errors = u32::MAX;
            }
            if bytes.is_empty() && errors == 0 {
                return;
            }
            let sample = Sample {
                offset: self.offset,
                before,
                after,
                errors,
                queued: status.cbInQue,
                bytes: bytes.to_vec(),
            };
            self.offset += bytes.len() as u64;
            if let Some(tx) = &self.sender
                && tx.try_send(sample).is_err()
            {
                eprintln!("serial capture incomplete at byte {}", self.offset);
                self.sender = None;
            }
        }
    }
    impl Drop for Capture {
        fn drop(&mut self) {
            self.sender.take();
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }
}

// Let the driver coalesce short USB packets only during sustained bursts.
// Interactive input keeps the original first-byte timeout.
#[cfg(any(windows, test))]
struct Burst {
    start: Instant,
    bytes: usize,
    active: bool,
}

#[cfg(any(windows, test))]
impl Burst {
    fn observe(&mut self, now: Instant, count: usize) -> Option<bool> {
        if now.duration_since(self.start) >= Duration::from_millis(40) {
            self.start = now;
            let previous = std::mem::replace(&mut self.bytes, count);
            if self.active && previous < 128 && count < 128 {
                self.active = false;
                return Some(false);
            }
        } else {
            self.bytes += count;
        }
        if !self.active && self.bytes >= 512 {
            self.active = true;
            return Some(true);
        }
        None
    }
}

#[test]
fn burst_timeout_has_hysteresis_and_recovers_after_idle() {
    let start = Instant::now();
    let mut b = Burst {
        start,
        bytes: 0,
        active: false,
    };
    for _ in 0..31 {
        assert_eq!(b.observe(start, 16), None);
    }
    assert_eq!(b.observe(start, 16), Some(true));
    assert_eq!(b.observe(start + Duration::from_millis(41), 0), None);
    assert_eq!(b.observe(start + Duration::from_millis(82), 1), Some(false));
    assert_eq!(b.observe(start + Duration::from_millis(83), 1), None);
}

struct ActivePort {
    #[cfg(windows)]
    trace: Option<trace::Capture>,
    #[cfg(windows)]
    burst: Option<Burst>,
    #[cfg(windows)]
    io: Box<serialport::COMPort>,
    #[cfg(not(windows))]
    io: Box<dyn SerialPort>,
    options: Options,
    decoder: Option<encoding_rs::Decoder>,
    echo_length: usize,
    break_until: Option<Instant>,
}

// serialport maps Windows access denied and missing ports to the same NoDevice kind.
#[cfg(windows)]
fn open_error(e: serialport::Error) -> io::Error {
    let busy = [5, 32, 33].iter().any(|code| {
        e.description.trim()
            == io::Error::from_raw_os_error(*code)
                .to_string()
                .split(" (os error")
                .next()
                .unwrap()
                .trim()
    });
    let err = io::Error::from(e);
    if busy || err.kind() == io::ErrorKind::PermissionDenied {
        io::Error::new(
            io::ErrorKind::PermissionDenied,
            crate::locale::tr("串口被占用或无访问权限，请关闭其他串口工具后重试"),
        )
    } else {
        err
    }
}
#[cfg(all(test, windows))]
#[test]
fn occupied_port_differs_from_missing_device() {
    for code in [2, 5, 32, 33] {
        let description = io::Error::from_raw_os_error(code).to_string();
        let err = open_error(serialport::Error::new(
            serialport::ErrorKind::NoDevice,
            description.split(" (os error").next().unwrap(),
        ));
        assert_eq!(err.kind() == io::ErrorKind::PermissionDenied, code != 2);
    }
}
impl ActivePort {
    #[cfg(windows)]
    fn batch_reads(&mut self, enable: bool) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Devices::Communication::{
            COMMTIMEOUTS, GetCommTimeouts, SetCommTimeouts,
        };
        let handle = self.io.as_raw_handle();
        let mut t = COMMTIMEOUTS::default();
        // Only the serial worker owns this live port. Preserve write timeouts.
        unsafe {
            if GetCommTimeouts(handle, &mut t) != 0 {
                t.ReadIntervalTimeout = if enable { 0 } else { u32::MAX };
                t.ReadTotalTimeoutMultiplier = if enable { 0 } else { u32::MAX };
                t.ReadTotalTimeoutConstant = if enable { 4 } else { 12 };
                if SetCommTimeouts(handle, &t) != 0 {
                    return;
                }
            }
        }
        self.burst = None;
        let _ = self.io.set_timeout(Duration::from_millis(12));
    }

    fn open(settings: &Port) -> io::Result<Self> {
        use serialport::{DataBits, FlowControl, StopBits};
        let options = settings.options.clone();
        if !options.validate() || !(50..=4_000_000).contains(&settings.baud) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Invalid serial configuration",
            ));
        }
        let builder = serialport::new(&settings.name, settings.baud)
            .timeout(Duration::from_millis(12))
            .data_bits(match options.data_bits {
                5 => DataBits::Five,
                6 => DataBits::Six,
                7 => DataBits::Seven,
                _ => DataBits::Eight,
            })
            .stop_bits(if options.stop_bits == 2. {
                StopBits::Two
            } else {
                StopBits::One
            })
            .parity(match options.parity {
                Parity::Even => serialport::Parity::Even,
                Parity::Odd => serialport::Parity::Odd,
                _ => serialport::Parity::None,
            })
            .flow_control(match options.flow_control {
                Flow::None => FlowControl::None,
                Flow::Hardware => FlowControl::Hardware,
                Flow::Software => FlowControl::Software,
            });
        #[cfg(windows)]
        let (io, trace) = {
            let port = builder.open_native().map_err(open_error)?;
            apply_windows_options(&port, &options)?;
            let trace = trace::Capture::open(&settings.name, &port)?;
            (Box::new(port), trace)
        };
        #[cfg(not(windows))]
        let io = {
            if options.stop_bits == 1.5 || matches!(options.parity, Parity::Mark | Parity::Space) {
                return Err(io::Error::new(
                    io::ErrorKind::Unsupported,
                    "This serial setting requires Windows",
                ));
            }
            builder.open().map_err(io::Error::from)?
        };
        let decoder = (options.encoding == Encoding::Gb18030)
            .then(|| encoding_rs::GB18030.new_decoder_without_bom_handling());
        Ok(Self {
            #[cfg(windows)]
            trace,
            #[cfg(windows)]
            burst: Some(Burst {
                start: Instant::now(),
                bytes: 0,
                active: false,
            }),
            io,
            options,
            decoder,
            echo_length: 0,
            break_until: None,
        })
    }

    fn send_packet(&mut self, bytes: &[u8]) -> io::Result<()> {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Devices::Communication::{
                COMMTIMEOUTS, GetCommTimeouts, SetCommTimeouts,
            };
            let handle = self.io.as_raw_handle();
            let mut old = COMMTIMEOUTS::default();
            // Keep the reader's adaptive timeouts. Allow a full frame to drain at low baud rates.
            if unsafe { GetCommTimeouts(handle, &mut old) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut send = old;
            send.WriteTotalTimeoutConstant = 250;
            send.WriteTotalTimeoutMultiplier =
                12000u32.div_ceil(self.io.baud_rate().map_err(io::Error::from)?.max(1));
            if unsafe { SetCommTimeouts(handle, &send) } == 0 {
                return Err(io::Error::last_os_error());
            }
            let result = self.io.write_all(bytes);
            if unsafe { SetCommTimeouts(handle, &old) } == 0 {
                return Err(io::Error::last_os_error());
            }
            result
        }
        #[cfg(not(windows))]
        self.io.write_all(bytes)
    }

    fn output(&mut self, bytes: &[u8]) -> Vec<u8> {
        decode_output(self.decoder.as_mut(), bytes)
    }

    fn send(&mut self, bytes: &[u8]) -> io::Result<Option<Event>> {
        let input = String::from_utf8_lossy(bytes);
        let text = normalize_newline(&input, self.options.newline);
        if self.options.encoding == Encoding::Gb18030 {
            self.io.write_all(&encoding_rs::GB18030.encode(&text).0)?;
        } else {
            self.io.write_all(text.as_bytes())?;
        }
        Ok(if self.options.local_echo {
            let display = echo_input(&text, &mut self.echo_length);
            (!display.is_empty()).then(|| Event::Echo(display.into_bytes()))
        } else {
            None
        })
    }
}

#[cfg(windows)]
fn apply_windows_options(port: &serialport::COMPort, options: &Options) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Devices::Communication::{
        DCB, GetCommState, MARKPARITY, ONE5STOPBITS, SPACEPARITY, SetCommState,
    };
    if options.stop_bits != 1.5 && !matches!(options.parity, Parity::Mark | Parity::Space) {
        return Ok(());
    }
    let handle = port.as_raw_handle();
    let mut state = DCB {
        DCBlength: size_of::<DCB>() as u32,
        ..DCB::default()
    };
    // The COM handle remains open for both calls, and DCB has the Win32 layout.
    if unsafe { GetCommState(handle, &mut state) } == 0 {
        return Err(io::Error::last_os_error());
    }
    match options.parity {
        Parity::Mark => {
            state.Parity = MARKPARITY;
            state._bitfield |= 1 << 1;
        }
        Parity::Space => {
            state.Parity = SPACEPARITY;
            state._bitfield |= 1 << 1;
        }
        _ => {}
    }
    if options.stop_bits == 1.5 {
        state.StopBits = ONE5STOPBITS;
    }
    if unsafe { SetCommState(handle, &state) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn decode_output(decoder: Option<&mut encoding_rs::Decoder>, bytes: &[u8]) -> Vec<u8> {
    let Some(decoder) = decoder else {
        return bytes.to_vec();
    };
    let mut output = String::with_capacity(bytes.len() * 4 + 16);
    let (_, consumed, _) = decoder.decode_to_string(bytes, &mut output, false);
    debug_assert_eq!(consumed, bytes.len());
    output.into_bytes()
}

fn normalize_newline(text: &str, newline: Newline) -> String {
    let separator = match newline {
        Newline::CR => "\r",
        Newline::LF => "\n",
        Newline::CrLf => "\r\n",
    };
    text.replace("\r\n", "\n").replace(['\r', '\n'], separator)
}

fn echo_input(text: &str, length: &mut usize) -> String {
    if text.starts_with('\x1b') {
        return String::new();
    }
    let mut display = String::new();
    for char in text.replace("\r\n", "\r").chars() {
        match char {
            '\n' | '\r' => {
                display.push('\r');
                *length = 0;
            }
            '\x08' | '\x7f' if *length > 0 => {
                display.push_str("\x08 \x08");
                *length -= 1;
            }
            c if !c.is_control() => {
                display.push(c);
                *length += 1;
            }
            _ => {}
        }
    }
    display
}

fn command(
    request: Command,
    port: &mut Option<ActivePort>,
    events: &Sender<Event>,
) -> Option<Event> {
    match request {
        Command::Monitor(enabled) => {
            if let Some(active) = port {
                active.options.assistant = enabled.then(Default::default);
            }
            None
        }
        Command::Packet(bytes, cancel) => {
            if cancel.load(std::sync::atomic::Ordering::Acquire) {
                return None;
            }
            let active = port.as_mut()?;
            if active.options.assistant.is_none() {
                return None;
            }
            match active.send_packet(&bytes) {
                Ok(()) => Some(Event::Wire(
                    Some(cancel),
                    bytes,
                    chrono::Local::now().timestamp_millis(),
                    Instant::now(),
                )),
                Err(err) => {
                    *port = None;
                    Some(Event::Failed(err.to_string()))
                }
            }
        }
        Command::RetrySsh(_) | Command::Start | Command::Resize { .. } => None,
        Command::Connect(settings) => {
            *port = None;
            match ActivePort::open(&settings) {
                Ok(open) => {
                    *port = Some(open);
                    Some(Event::Connected)
                }
                Err(error) => Some(Event::Failed(
                    if error.kind() == io::ErrorKind::PermissionDenied {
                        error.to_string()
                    } else {
                        format!("{}: {error}", settings.name)
                    },
                )),
            }
        }
        Command::Disconnect => {
            *port = None;
            Some(Event::Disconnected)
        }
        Command::Break => {
            let active = port.as_mut()?;
            match active.io.set_break() {
                Ok(()) => {
                    active.break_until = Some(Instant::now() + Duration::from_millis(250));
                    None
                }
                Err(error) => Some(Event::Notice(error.to_string())),
            }
        }
        Command::Upload(u) => {
            let active = port.as_mut()?;
            #[cfg(windows)]
            if let Some(b) = &mut active.burst
                && b.active
            {
                b.active = false;
                active.batch_reads(false);
            }
            Some(if u.z {
                crate::zmodem::serial_upload(&u, &mut *active.io, events)
            } else {
                u.run(&mut *active.io, events)
            })
        }
        Command::Checked(input) => match input.write(|data| {
            port.as_mut()
                .ok_or_else(|| io::Error::other("Disconnected"))?
                .send(data)
        }) {
            Ok(event) => event.flatten(),
            Err(e) => {
                *port = None;
                Some(Event::Failed(e.to_string()))
            }
        },
        Command::Input(bytes) => match port.as_mut()?.send(&bytes) {
            Ok(event) => event,
            Err(error) => {
                *port = None;
                Some(Event::Failed(error.to_string()))
            }
        },
    }
}

fn run(requests: Receiver<Command>, events: Sender<Event>) {
    #[cfg(windows)]
    use std::io::Read;
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_ABOVE_NORMAL,
        };
        // Best effort, never elevate the UI or the rest of the process.
        unsafe {
            SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
        }
    }
    let mut port = None;
    let mut bytes = [0; 8192];
    loop {
        let request = if port.is_some() {
            match requests.try_recv() {
                Ok(request) => Some(request),
                Err(flume::TryRecvError::Empty) => None,
                Err(flume::TryRecvError::Disconnected) => return,
            }
        } else {
            match requests.recv() {
                Ok(request) => Some(request),
                Err(_) => return,
            }
        };

        if let Some(request) = request {
            if let Some(event) = command(request, &mut port, &events)
                && events.send(event).is_err()
            {
                return;
            }
        }

        if let Some(open) = port.as_mut() {
            if open
                .break_until
                .is_some_and(|deadline| Instant::now() >= deadline)
            {
                open.break_until = None;
                if let Err(error) = open.io.clear_break()
                    && events.send(Event::Notice(error.to_string())).is_err()
                {
                    return;
                }
            }
            #[cfg(windows)]
            let before = open.trace.as_ref().map(trace::Capture::now);
            // Some USB drivers round timeouts up to multiple scheduler ticks.
            // Cap burst reads too, so continuous traffic cannot delay input for
            // an entire 8 KiB read. Keep the full buffer for first-byte reads.
            #[cfg(windows)]
            let limit = if open.burst.as_ref().is_some_and(|b| b.active) {
                256
            } else {
                bytes.len()
            };
            #[cfg(not(windows))]
            let limit = bytes.len();
            let result = open.io.read(&mut bytes[..limit]);
            #[cfg(windows)]
            if let (Some(trace), Some(before)) = (&mut open.trace, before) {
                trace.record(before, &bytes[..result.as_ref().copied().unwrap_or(0)]);
            }
            #[cfg(windows)]
            if let Some(burst) = &mut open.burst
                && let Some(enable) =
                    burst.observe(Instant::now(), result.as_ref().copied().unwrap_or(0))
            {
                open.batch_reads(enable);
            }
            let event = match result {
                Ok(0) => None,
                Ok(count) => {
                    if open.options.assistant.is_some()
                        && events
                            .send(Event::Wire(
                                None,
                                bytes[..count].to_vec(),
                                chrono::Local::now().timestamp_millis(),
                                Instant::now(),
                            ))
                            .is_err()
                    {
                        return;
                    }
                    let output = open.output(&bytes[..count]);
                    (!output.is_empty()).then_some(Event::Read(output))
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    None
                }
                Err(error) => {
                    port = None;
                    Some(Event::Failed(error.to_string()))
                }
            };
            if let Some(event) = event
                && events.send(event).is_err()
            {
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn debugger_profile_round_trip() {
        let profile:crate::config::Profile=serde_json::from_str(r#"{"id":"raw","name":"Lab","kind":"serial","path":"COM3","baudRate":1500000,"assistant":{"hex":false,"presets":[{"name":"query","data":[0,255],"delay":20}]}}"#).unwrap();
        let json = serde_json::to_value(profile).unwrap();
        assert_eq!(
            json["assistant"]["presets"][0]["data"],
            serde_json::json!([0, 255])
        );
        assert_eq!(json["assistant"]["hex"], false);
        assert_eq!(json["assistant"]["interval"], 1000);
    }
    #[test]
    fn profile_serial_fields_match_the_legacy_format() {
        let fixture = r#"{"id":"id","name":"COM3","kind":"serial","path":"COM3","baudRate":1500000,"dataBits":5,"stopBits":1.5,"parity":"mark","flowControl":"hardware","newline":"CRLF","encoding":"gb18030","timestamp":"datetime","backspace":"BS","localEcho":true}"#;
        let profile: crate::config::Profile = serde_json::from_str(fixture).unwrap();
        let crate::pty::Target::Serial { options, .. } = &profile.target else {
            panic!("not serial");
        };
        assert!(options.validate());
        assert_eq!(options.stop_bits, 1.5);
        assert_eq!(options.backspace.code(false), 8);
        assert_eq!(options.backspace.code(true), 127);
        assert_eq!(serde_json::to_value(profile).unwrap()["newline"], "CRLF");
    }

    #[test]
    fn tab_is_preserved_for_device_completion() {
        for newline in [Newline::CR, Newline::LF, Newline::CrLf] {
            let input = normalize_newline("v4l2-sysfs\t", newline);
            assert_eq!(input.as_bytes(), b"v4l2-sysfs\x09");
            assert_eq!(
                encoding_rs::GB18030.encode(&input).0.as_ref(),
                input.as_bytes()
            );
        }
    }
    #[test]
    fn encoding_and_local_echo_preserve_stream_and_control_keys() {
        let bytes = encoding_rs::GB18030.encode("你好𠀀").0;
        let mut decoder = encoding_rs::GB18030.new_decoder_without_bom_handling();
        let result: Vec<_> = bytes
            .iter()
            .flat_map(|byte| decode_output(Some(&mut decoder), std::slice::from_ref(byte)))
            .collect();
        assert_eq!(result, "你好𠀀".as_bytes());
        assert_eq!(
            normalize_newline("a\r\nb\nc\rd", Newline::CrLf),
            "a\r\nb\r\nc\r\nd"
        );
        let mut length = 0;
        assert_eq!(echo_input("你好\x7f\r\n", &mut length), "你好\x08 \x08\r");
        assert_eq!(echo_input("\x1b[A", &mut length), "");
        assert_eq!(echo_input("\x08", &mut length), "");
    }

    #[test]
    fn timestamps_follow_crlf_and_chunk_boundaries() {
        let now = chrono::Local
            .with_ymd_and_hms(2026, 12, 3, 8, 0, 0)
            .single()
            .unwrap();
        let mut start = true;
        assert_eq!(
            show_timestamps(b"a".to_vec(), Timestamp::Time, &mut start, now),
            b"[08:00:00.000] a"
        );
        assert_eq!(
            show_timestamps(b"b\r\n\r\nc".to_vec(), Timestamp::Time, &mut start, now),
            b"b\r\n\r\n[08:00:00.000] c"
        );
    }
}
