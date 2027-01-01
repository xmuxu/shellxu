use crate::serial::Encoding;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::Write,
    path::PathBuf,
    time::{Duration, Instant},
};
pub const LIMIT: usize = 4 * 1024 * 1024;
pub const ROW_LIMIT: usize = 32768;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub view: usize,
    pub hex: bool,
    pub ending: usize,
    pub crc: bool,
    pub stamp: bool,
    pub interval: u64,
    pub framing: usize,
    pub gap: u64,
    pub width: usize,
    pub presets: Vec<Preset>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            view: 0,
            hex: false,
            ending: 3,
            crc: false,
            stamp: true,
            interval: 1000,
            framing: 0,
            gap: 20,
            width: 16,
            presets: vec![],
        }
    }
}
impl Settings {
    pub fn normalize(&mut self) {
        self.view = self.view.min(2);
        self.ending = self.ending.min(3);
        self.interval = self.interval.clamp(10, 3600000);
        self.framing = self.framing.min(2);
        self.width = self.width.clamp(1, 4096);
        self.gap = self.gap.clamp(1, 60000);
        self.presets.truncate(64);
        self.presets
            .retain(|p| !p.data.is_empty() && p.data.len() <= 65536 && p.name.len() <= 160);
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Preset {
    pub name: String,
    pub data: Vec<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<PacketFormat>,
}
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct PacketFormat {
    pub hex: bool,
    pub ending: usize,
    pub crc: bool,
}
impl PacketFormat {
    pub fn from_settings(s: &Settings) -> Self {
        Self {
            hex: s.hex,
            ending: s.ending,
            crc: s.crc,
        }
    }
    pub fn apply(self, s: &mut Settings) {
        s.hex = self.hex;
        s.ending = self.ending;
        s.crc = self.crc
    }
}
impl Preset {
    pub fn editor(&self, enc: Encoding) -> (String, PacketFormat) {
        let ending = if self.data.ends_with(b"\r\n") {
            3
        } else if self.data.ends_with(b"\r") {
            1
        } else if self.data.ends_with(b"\n") {
            2
        } else {
            0
        };
        let f = self.format.unwrap_or(PacketFormat {
            hex: false,
            ending,
            crc: false,
        });
        if let Some(&tail) = [0, 1, 1, 2].get(f.ending)
            && let Some(len) = self.data.len().checked_sub(tail + 2 * usize::from(f.crc))
        {
            let body = &self.data[..len];
            let val = if f.hex { hex(body) } else { text(body, enc) };
            let mut s = Settings::default();
            f.apply(&mut s);
            if (f.hex
                || !val
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\t')))
                && packet(&val, &s, enc).as_ref() == Ok(&self.data)
            {
                return (val, f);
            }
        }
        (
            hex(&self.data),
            PacketFormat {
                hex: true,
                ending: 0,
                crc: false,
            },
        )
    }
}
pub fn display_text(bytes: &[u8], enc: Encoding) -> String {
    struct Line(String, bool);
    impl vte::Perform for Line {
        fn print(&mut self, c: char) {
            if self.1 && !self.0.ends_with('\n') {
                self.0.push('\n')
            }
            self.1 = false;
            self.0.push(c)
        }
        fn execute(&mut self, b: u8) {
            match b {
                b'\r' => {
                    if self.1 {
                        self.0.push('\n')
                    }
                    self.1 = true;
                }
                b'\n' => {
                    self.0.push('\n');
                    self.1 = false;
                }
                b'\t' => {
                    self.print(' ');
                    self.0.push_str("   ")
                }
                _ => {}
            }
        }
    }
    let mut out = Line(String::new(), false);
    vte::Parser::new().advance(&mut out, text(bytes, enc).as_bytes());
    if out.0.ends_with('\n') {
        out.0.pop();
    }
    out.0
}
pub fn crc16(data: &[u8]) -> u16 {
    let mut crc = 0xffffu16;
    for &byte in data {
        crc ^= byte as u16;
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xa001
            } else {
                crc >> 1
            };
        }
    }
    crc
}
pub fn packet(s: &str, c: &Settings, encoding: Encoding) -> Result<Vec<u8>, &'static str> {
    if s.len() > 3 * 65536 {
        return Err("内容过长，请使用文件发送");
    }
    let mut v = if c.hex {
        let mut out = Vec::new();
        let mut hi = None;
        for x in s.chars().filter(|x| !x.is_whitespace()) {
            let digit = x.to_digit(16).ok_or("HEX 只能包含 0–9、A–F 和空格")? as u8;
            if let Some(h) = hi.take() {
                out.push((h << 4) | digit)
            } else {
                hi = Some(digit)
            }
        }
        if hi.is_some() {
            return Err("HEX 必须成对输入");
        }
        out
    } else if encoding == Encoding::Gb18030 {
        let (v, _, err) = encoding_rs::GB18030.encode(s);
        if err {
            return Err("无法编码");
        }
        v.into_owned()
    } else {
        s.as_bytes().to_vec()
    };
    if v.is_empty() {
        return Err("请输入发送内容");
    }
    if c.crc {
        v.extend_from_slice(&crc16(&v).to_le_bytes())
    }
    v.extend_from_slice([&b""[..], b"\r", b"\n", b"\r\n"][c.ending.min(3)]);
    if v.len() > 65536 {
        return Err("内容过长，请使用文件发送");
    }
    Ok(v)
}
pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 3);
    for b in bytes {
        if !s.is_empty() {
            s.push(' ')
        }
        let _ = write!(s, "{b:02X}");
    }
    s
}
pub fn text(bytes: &[u8], enc: Encoding) -> String {
    if enc == Encoding::Gb18030 {
        encoding_rs::GB18030.decode(bytes).0.into_owned()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}
#[derive(Clone)]
pub struct Row {
    matched: std::cell::Cell<Option<(u64, bool)>>,
    pub tx: bool,
    pub at: i64,
    pub data: Vec<u8>,
}
#[derive(Default)]
pub struct Search {
    id: u64,
    needle: String,
    bytes: Option<Vec<u8>>,
}
impl Search {
    pub fn new(value: &str) -> Self {
        static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let needle = value.trim().to_lowercase();
        let bytes = packet(
            &needle,
            &Settings {
                hex: true,
                ending: 0,
                ..Default::default()
            },
            Encoding::Utf8,
        )
        .ok();
        Self {
            id: GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            needle,
            bytes,
        }
    }
    pub fn is_empty(&self) -> bool {
        self.needle.is_empty()
    }
    pub fn matches(&self, row: &Row, enc: Encoding) -> bool {
        if self.is_empty() {
            return true;
        }
        if let Some((id, found)) = row.matched.get()
            && id == self.id
        {
            return found;
        }
        let found = self
            .bytes
            .as_ref()
            .is_some_and(|needle| row.data.windows(needle.len()).any(|w| w == needle))
            || display_text(&row.data, enc)
                .to_lowercase()
                .contains(&self.needle);
        row.matched.set(Some((self.id, found)));
        found
    }
}
pub struct History {
    pub rows: VecDeque<Row>,
    pub count: [u64; 2],
    pub lost: usize,
    used: usize,
    last: Option<Instant>,
    pub dirty: bool,
}
impl Default for History {
    fn default() -> Self {
        Self {
            rows: VecDeque::new(),
            count: [0; 2],
            lost: 0,
            used: 0,
            last: None,
            dirty: false,
        }
    }
}
impl History {
    pub fn boundary(&mut self) {
        self.last = None;
    }
    pub fn clear(&mut self) {
        self.rows.clear();
        self.used = 0;
        self.last = None;
        self.lost = 0;
        self.dirty = true
    }
    pub fn append(&mut self, tx: bool, data: &[u8], at: i64, now: Instant, c: &Settings) {
        self.count[tx as usize] += data.len() as u64;
        let limit = if !tx && c.framing == 2 {
            c.width.clamp(1, 4096)
        } else {
            4096
        };
        let mut fresh =
            tx || self.last.is_none_or(|t| {
                c.framing == 0 && now.saturating_duration_since(t) >= Duration::from_millis(c.gap)
            }) || self.rows.back().is_none_or(|r| {
                r.tx || r.data.len() >= limit || c.framing == 1 && r.data.last() == Some(&10)
            });
        let mut rest = data;
        while !rest.is_empty() {
            if fresh {
                self.rows.push_back(Row {
                    matched: Default::default(),
                    tx,
                    at,
                    data: vec![],
                })
            }
            let row = self.rows.back_mut().unwrap();
            let mut n = rest.len().min(limit - row.data.len());
            if !tx
                && c.framing == 1
                && let Some(i) = rest[..n].iter().position(|&x| x == 10)
            {
                n = i + 1
            }
            row.matched.set(None);
            row.data.extend_from_slice(&rest[..n]);
            rest = &rest[n..];
            self.used += n;
            fresh = true;
            while self.used > LIMIT || self.rows.len() > ROW_LIMIT {
                self.used -= self.rows.pop_front().unwrap().data.len();
                self.lost += 1;
            }
        }
        self.last = Some(now);
        self.dirty = true;
    }
}
// Disk I/O never runs in the serial read loop. A full queue stops recording with an explicit error.
pub struct Recorder {
    pub tx: flume::Sender<Vec<u8>>,
    pub done: flume::Receiver<std::io::Result<()>>,
}
impl Recorder {
    pub fn start(path: PathBuf) -> std::io::Result<Self> {
        let mut file = std::fs::File::create(path)?;
        let (tx, rx) = flume::bounded::<Vec<u8>>(512);
        let (finish, done) = flume::bounded(1);
        std::thread::Builder::new()
            .name("serial-bin".into())
            .spawn(move || {
                let _ = finish.send((|| {
                    for data in rx {
                        file.write_all(&data)?;
                    }
                    file.sync_data()
                })());
            })?;
        Ok(Self { tx, done })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn debugger_shell_text() {
        assert_eq!(
            display_text(b"one\r\n\r\ntwo\r\n", Encoding::Utf8),
            "one\n\ntwo"
        );
        assert_eq!(
            display_text(b"one\r\ntwo\n\nthree\rfour\n", Encoding::Utf8),
            "one\ntwo\n\nthree\nfour"
        );
        assert_eq!(display_text(b"ls\r\n", Encoding::Utf8), "ls");
        assert_eq!(
            display_text(
                b"ls\r\n\x1b[?2004l\r\x1b[34mbin\x1b[0m\tetc\r\n",
                Encoding::Utf8
            ),
            "ls\nbin    etc"
        );
    }
    #[test]
    fn edit_legacy_and_crc_presets() {
        let mut p: Preset =
            serde_json::from_str(r#"{"name":"list","data":[108,115,13,10],"delay":1000}"#).unwrap();
        let (v, f) = p.editor(Encoding::Utf8);
        assert_eq!(v, "ls");
        assert_eq!(f.ending, 3);
        assert!(!f.hex);
        let cfg = Settings {
            hex: true,
            crc: true,
            ending: 0,
            ..Default::default()
        };
        p.data = packet("00 FF", &cfg, Encoding::Utf8).unwrap();
        p.format = Some(PacketFormat::from_settings(&cfg));
        let (v, f) = p.editor(Encoding::Utf8);
        assert_eq!(v, "00 FF");
        assert!(f.crc && f.hex);
    }
    #[test]
    fn text_defaults_include_exactly_one_crlf() {
        let c = Settings::default();
        assert_eq!(c.view, 0);
        assert!(!c.hex);
        assert_eq!(packet("ls", &c, Encoding::Utf8).unwrap(), b"ls\r\n");
    }
    #[test]
    fn modbus_and_binary() {
        let mut c = Settings {
            hex: true,
            ending: 0,
            crc: true,
            ..Default::default()
        };
        assert_eq!(
            packet("0103 0000 0002", &c, Encoding::Utf8).unwrap(),
            [1, 3, 0, 0, 0, 2, 196, 11]
        );
        for bad in ["", "0", "a bb", "中文", "0x01"] {
            assert!(packet(bad, &c, Encoding::Utf8).is_err())
        }
        c.crc = false;
        assert_eq!(
            packet("00 FF 0a 80", &c, Encoding::Gb18030).unwrap(),
            [0, 255, 10, 128]
        );
        c.hex = false;
        c.ending = 3;
        assert_eq!(
            packet("中", &c, Encoding::Gb18030).unwrap(),
            [214, 208, 13, 10]
        );
    }
    #[test]
    fn framing_and_limits() {
        let mut h = History::default();
        let mut c = Settings::default();
        let t = Instant::now();
        h.append(false, b"12", 1, t, &c);
        h.append(false, b"3", 2, t, &c);
        h.append(false, b"4", 3, t + Duration::from_millis(21), &c);
        assert_eq!(h.rows.len(), 2);
        h.clear();
        c.framing = 1;
        h.append(false, b"a\nb", 4, t, &c);
        h.append(false, b"c\n", 5, t, &c);
        assert_eq!(h.rows[1].data, b"bc\n");
        h.clear();
        c.framing = 2;
        c.width = 2;
        h.append(false, b"abcde", 6, t, &c);
        assert_eq!(h.rows.len(), 3);
        c.width = 4096;
        h.append(false, &vec![8; LIMIT + 10], 7, t, &c);
        assert!(h.used <= LIMIT && h.lost > 0);
    }
    #[test]
    fn live_search_updates_when_row_grows() {
        let mut h = History::default();
        let t = Instant::now();
        let q = Search::new("AA FF");
        h.append(false, &[0xaa], 0, t, &Settings::default());
        assert!(!q.matches(&h.rows[0], Encoding::Utf8));
        h.append(false, &[0xff], 0, t, &Settings::default());
        assert!(q.matches(&h.rows[0], Encoding::Utf8));
    }
    #[test]
    fn binary_recording() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("raw.bin");
        let r = Recorder::start(p.clone()).unwrap();
        r.tx.send(vec![0, 255, 13, 10]).unwrap();
        drop(r.tx);
        r.done.recv().unwrap().unwrap();
        assert_eq!(std::fs::read(p).unwrap(), [0, 255, 13, 10]);
    }
}
