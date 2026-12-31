use crate::{
    serial::Event,
    transfer::{Progress, crc},
};
use flume::{Receiver, Sender};
use std::{
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
type Result<T> = io::Result<T>;
const ESC: u8 = 24;
fn err(s: &str) -> io::Error {
    io::Error::other(s)
}
fn hex(kind: u8, pos: u32) -> Vec<u8> {
    let mut raw = vec![kind];
    raw.extend(pos.to_le_bytes());
    raw.extend(crc(&raw).to_be_bytes());
    let mut h = b"**\x18B".to_vec();
    for b in raw {
        write!(h, "{b:02x}").unwrap()
    }
    h.extend(b"\r\n");
    if !matches!(kind, 3 | 8) {
        h.push(17)
    }
    h
}
fn escape(dst: &mut Vec<u8>, bytes: &[u8]) {
    for &b in bytes {
        if matches!(b & 127, 16 | 17 | 19 | 24 | 13) {
            dst.extend([ESC, b ^ 64])
        } else {
            dst.push(b)
        }
    }
}
fn binary(kind: u8, pos: u32) -> Vec<u8> {
    let mut raw = vec![kind];
    raw.extend(pos.to_le_bytes());
    raw.extend(crc(&raw).to_be_bytes());
    let mut h = vec![42, ESC, b'A'];
    escape(&mut h, &raw);
    h
}
fn packet(data: &[u8], end: u8) -> Vec<u8> {
    let mut p = vec![];
    escape(&mut p, data);
    p.extend([ESC, end]);
    let mut raw = data.to_vec();
    raw.push(end);
    escape(&mut p, &crc(&raw).to_be_bytes());
    p
}
fn digit(b: u8) -> Result<u8> {
    (b as char)
        .to_digit(16)
        .map(|n| n as u8)
        .ok_or_else(|| err("invalid hex"))
}
fn header_kind(data: &[u8]) -> Option<u8> {
    if data.len() < 18 || !data.starts_with(b"**\x18B") {
        return None;
    }
    let mut raw = [0; 7];
    for (b, p) in raw.iter_mut().zip(data[4..].chunks_exact(2)) {
        *b = digit(p[0]).ok()? * 16 + digit(p[1]).ok()?
    }
    (crc(&raw) == 0).then_some(raw[0])
}
// A remote sz may send "rz" and the first header in separate SSH packets.
// Buffer only a plausible prefix; never swallow a normal line ending in rz.
pub fn partial_header(data: &[u8]) -> usize {
    let prefix = b"**\x18B";
    for n in (1..=data.len().min(20)).rev() {
        let tail = &data[data.len() - n..];
        let body = tail.strip_prefix(b"rz\r").unwrap_or(tail);
        if b"rz\r".starts_with(tail)
            || prefix.starts_with(body)
            || (body.len() < 18
                && body.starts_with(prefix)
                && body[4..].iter().all(u8::is_ascii_hexdigit))
        {
            return n;
        }
    }
    0
}
#[test]
fn split_header_retains_only_candidate_bytes() {
    let mut stream = b"rz\r".to_vec();
    stream.extend(hex(0, 0));
    for split in 1..21 {
        let mut first = b"prompt\r\n".to_vec();
        first.extend(&stream[..split]);
        assert_eq!(partial_header(&first), split);
        let mut next = first.split_off(first.len() - split);
        next.extend(&stream[split..]);
        assert_eq!(detect(&next), Some((3, false)));
    }
    assert_eq!(partial_header(b"**\x18Bxyz"), 0);
    assert_eq!(partial_header(b"normal rz\r\n"), 0);
}
pub fn detect(data: &[u8]) -> Option<(usize, bool)> {
    data.windows(18)
        .enumerate()
        .find_map(|(i, p)| match header_kind(p) {
            Some(0) => Some((i, false)),
            Some(1) => Some((i, true)),
            _ => None,
        })
}
struct Link<'a, R, W> {
    reader: R,
    writer: W,
    progress: &'a mut dyn FnMut(&str, u64, u64),
}
impl<R: Read, W: Write> Link<'_, R, W> {
    fn byte(&mut self) -> Result<u8> {
        let mut b = [0];
        self.reader.read_exact(&mut b)?;
        Ok(b[0])
    }
    fn decoded(&mut self) -> Result<(u8, bool)> {
        loop {
            let b = self.byte()?;
            if matches!(b, 17 | 19 | 145 | 147) {
                continue;
            }
            if b != ESC {
                return Ok((b, false));
            }
            let c = self.byte()?;
            return match c {
                104..=107 => Ok((c, true)),
                108 => Ok((127, false)),
                109 => Ok((255, false)),
                ESC => Err(err("cancelled")),
                _ => Ok((c ^ 64, false)),
            };
        }
    }
    fn header(&mut self) -> Result<(u8, u32)> {
        let mut stars = 0;
        loop {
            let b = self.byte()?;
            if b == 42 {
                stars += 1;
                continue;
            }
            if b != ESC || stars == 0 {
                stars = 0;
                continue;
            }
            let kind = self.byte()?;
            let mut raw = [0; 7];
            match kind {
                b'B' => {
                    for v in &mut raw {
                        *v = digit(self.byte()?)? * 16 + digit(self.byte()?)?
                    }
                    let b = self.byte()?;
                    if b & 127 == 13 {
                        self.byte()?;
                    }
                }
                b'A' => {
                    for v in &mut raw {
                        *v = self.decoded()?.0
                    }
                }
                _ => return Err(err("unsupported header")),
            }
            if crc(&raw) != 0 {
                return Err(err("header CRC"));
            }
            return Ok((raw[0], u32::from_le_bytes(raw[1..5].try_into().unwrap())));
        }
    }
    fn frame(&mut self) -> Result<(Vec<u8>, u8)> {
        let mut data = Vec::new();
        loop {
            let (b, end) = self.decoded()?;
            data.push(b);
            if end {
                let check = [self.decoded()?.0, self.decoded()?.0];
                if crc(&data) != u16::from_be_bytes(check) {
                    return Err(err("data CRC"));
                }
                data.pop();
                return Ok((data, b));
            }
            if data.len() > 65536 {
                return Err(err("frame too large"));
            }
        }
    }
    fn write(&mut self, data: &[u8]) -> Result<()> {
        self.writer.write_all(data)?;
        self.writer.flush()
    }
    fn upload(&mut self, files: &[PathBuf]) -> Result<()> {
        if self.header()?.0 != 1 {
            return Err(err("expected ZRINIT"));
        }
        for path in files {
            if !path.is_file() {
                return Err(err("not a file"));
            }
            let mut f = File::open(path)?;
            let size = u32::try_from(f.metadata()?.len()).map_err(|_| err("4 GiB limit"))?;
            let name = path.file_name().unwrap().to_string_lossy();
            let info = format!("{name}\0{size} 0 0 0 1 {size}\0");
            self.write(&binary(4, 1 << 24))?;
            self.write(&packet(info.as_bytes(), 107))?;
            loop {
                match self.header()? {
                    (9, 0) => break,
                    (1, _) => continue,
                    (5, _) => return Err(err("file skipped")),
                    _ => return Err(err("expected ZRPOS")),
                }
            }
            self.write(&binary(10, 0))?;
            let mut pos = 0;
            loop {
                let len = (size - pos).min(1024);
                let mut buf = [0; 1024];
                let block = &mut buf[..len as usize];
                f.read_exact(block)?;
                pos += len;
                self.write(&packet(block, if pos == size { 104 } else { 105 }))?;
                (self.progress)(&name, pos as u64, size as u64);
                if pos == size {
                    break;
                }
            }
            self.write(&binary(11, pos))?;
            if self.header()?.0 != 1 {
                return Err(err("file not acknowledged"));
            }
        }
        self.write(&hex(8, 0))?;
        if self.header()?.0 != 8 {
            return Err(err("expected ZFIN"));
        }
        self.write(b"OO")
    }
    fn download(&mut self, folder: &Path) -> Result<()> {
        let init = hex(1, 3 << 24);
        let mut count = 0;
        loop {
            match self.header()? {
                (0, _) => self.write(&init)?,
                (2, _) => {
                    self.frame()?;
                    self.write(&hex(3, 1))?
                }
                (4, _) => {
                    let (meta, _) = self.frame()?;
                    let mut fields = meta.split(|b| *b == 0);
                    let name = std::str::from_utf8(fields.next().unwrap())
                        .map_err(|_| err("invalid filename"))?;
                    if !safe_name(name) {
                        return Err(err("unsafe filename"));
                    }
                    let size = std::str::from_utf8(fields.next().unwrap_or_default())
                        .ok()
                        .and_then(|s| s.split_whitespace().next()?.parse::<u32>().ok())
                        .ok_or_else(|| err("invalid size"))?;
                    let path = folder.join(name);
                    if path.exists() {
                        return Err(err("文件已存在"));
                    }
                    let mut temp = tempfile::NamedTempFile::new_in(folder)?;
                    let mut pos = 0;
                    self.write(&hex(9, 0))?;
                    loop {
                        match self.header()? {
                            (10, p) if p == pos => loop {
                                let (data, end) = self.frame()?;
                                if data.len() as u64 + pos as u64 > size as u64 {
                                    return Err(err("size mismatch"));
                                }
                                temp.write_all(&data)?;
                                pos += data.len() as u32;
                                (self.progress)(name, pos as u64, size as u64);
                                if matches!(end, 106 | 107) {
                                    self.write(&hex(3, pos))?
                                }
                                if matches!(end, 104 | 107) {
                                    break;
                                }
                            },
                            (11, p) if p == pos && pos == size => break,
                            _ => return Err(err("unexpected position")),
                        }
                    }
                    temp.as_file().sync_all()?;
                    temp.persist_noclobber(path)?;
                    count += 1;
                    self.write(&init)?;
                }
                (8, _) => {
                    self.write(&hex(8, 0))?;
                    if self.byte()? != b'O' || self.byte()? != b'O' {
                        return Err(err("expected OO"));
                    }
                    return if count > 0 {
                        Ok(())
                    } else {
                        Err(err("no files"))
                    };
                }
                _ => return Err(err("unexpected ZMODEM header")),
            }
        }
    }
}
fn safe_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    !name.is_empty()
        && !name.ends_with(['.', ' '])
        && !name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        && !name.chars().any(char::is_control)
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !["COM", "LPT"].iter().any(|p| {
            stem.strip_prefix(p)
                .is_some_and(|v| v.len() == 1 && v.as_bytes()[0].is_ascii_digit())
        })
}
pub struct Offer {
    pub upload: bool,
    pub response: Sender<Vec<PathBuf>>,
    pub cancel: Arc<AtomicBool>,
}
struct Stream<'a> {
    rx: &'a Receiver<Vec<u8>>,
    pending: io::Cursor<Vec<u8>>,
    cancel: Arc<AtomicBool>,
}
impl Read for Stream<'_> {
    fn read(&mut self, dst: &mut [u8]) -> Result<usize> {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            if self.cancel.load(Ordering::Acquire) {
                return Err(err("取消"));
            }
            let n = self.pending.read(dst)?;
            if n > 0 {
                return Ok(n);
            }
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(chunk) => self.pending = io::Cursor::new(chunk),
                Err(flume::RecvTimeoutError::Timeout) if Instant::now() < end => {}
                _ => return Err(err("接收超时")),
            }
        }
    }
}
struct CancelWriter<'a, W>(&'a mut W, &'a AtomicBool);
impl<W: Write> Write for CancelWriter<'_, W> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.1.load(Ordering::Acquire) {
            return Err(err("已取消"));
        }
        self.0.write(data)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}
pub fn run(
    upload: bool,
    first: Vec<u8>,
    rx: &Receiver<Vec<u8>>,
    writer: &mut impl Write,
    events: &Sender<Event>,
) -> Vec<u8> {
    let (response, paths) = flume::bounded(1);
    let cancel = Arc::new(AtomicBool::new(false));
    let mut reader = Stream {
        rx,
        pending: io::Cursor::new(first),
        cancel: cancel.clone(),
    };
    let start = Instant::now();
    let mut last = start;
    let mut total = 0u64;
    let mut files = 0;
    let mut progress = |name: &str, n: u64, size: u64| {
        if n == size {
            total += size;
            files += 1
        }
        if last.elapsed() > Duration::from_millis(80) || n == size {
            let _ = events.try_send(Event::Transfer(Progress {
                serial: None,
                fraction: n as f32 / size.max(1) as f32,
                finished: false,
                text: format!("ZMODEM {name} | {n} / {size}"),
            }));
            last = Instant::now();
        }
    };
    let result = (|| -> Result<()> {
        events
            .send(Event::Offer(Offer {
                upload,
                response,
                cancel: cancel.clone(),
            }))
            .map_err(|_| err("closed"))?;
        let paths = loop {
            if cancel.load(Ordering::Acquire) {
                return Err(err("已取消"));
            }
            match paths.recv_timeout(Duration::from_millis(100)) {
                Ok(v) => break v,
                Err(flume::RecvTimeoutError::Timeout)
                    if start.elapsed() < Duration::from_secs(90) =>
                {
                    continue;
                }
                _ => return Err(err("取消")),
            }
        };
        if paths.is_empty() {
            return Err(err("已取消"));
        }
        let mut link = Link {
            reader: &mut reader,
            writer: CancelWriter(writer, &cancel),
            progress: &mut progress,
        };
        if upload {
            link.upload(&paths)
        } else {
            link.download(&paths[0])
        }
    })();
    let text = match &result {
        Ok(()) => format!(
            "ZMODEM {}完成 | {files} | {total} 字节 | {:.1} 秒 | 错误 0",
            if upload { "上传" } else { "下载" },
            start.elapsed().as_secs_f64()
        ),
        Err(e) => {
            let _ = writer.write_all(&[24; 8]);
            format!("ZMODEM 失败: {e}")
        }
    };
    let _ = events.send(Event::Transfer(Progress {
        serial: None,
        fraction: 1.,
        finished: true,
        text,
    }));
    if result.is_err() {
        return Vec::new();
    }
    reader.pending.get_ref()[reader.pending.position() as usize..].to_vec()
}
pub fn serial_upload(
    u: &crate::transfer::Upload,
    port: &mut dyn serialport::SerialPort,
    events: &Sender<Event>,
) -> Event {
    struct In<'a, 'b>(
        &'a std::cell::RefCell<&'b mut dyn serialport::SerialPort>,
        &'a AtomicBool,
    );
    impl Read for In<'_, '_> {
        fn read(&mut self, b: &mut [u8]) -> Result<usize> {
            let until = Instant::now() + Duration::from_secs(30);
            loop {
                if self.1.load(Ordering::Acquire) {
                    return Err(err("已取消"));
                }
                match self.0.borrow_mut().read(b) {
                    Ok(0) => {}
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => {}
                    res => return res,
                }
                if Instant::now() >= until {
                    return Err(err("等待超时"));
                }
            }
        }
    }
    struct Out<'a, 'b>(
        &'a std::cell::RefCell<&'b mut dyn serialport::SerialPort>,
        &'a AtomicBool,
    );
    impl Write for Out<'_, '_> {
        fn write(&mut self, b: &[u8]) -> Result<usize> {
            if self.1.load(Ordering::Acquire) {
                return Err(err("已取消"));
            }
            self.0.borrow_mut().write(b)
        }
        fn flush(&mut self) -> Result<()> {
            self.0.borrow_mut().flush()
        }
    }
    let port = std::cell::RefCell::new(port);
    let start = Instant::now();
    let mut last = start;
    let mut sent = 0;
    let _ = events.send(Event::Transfer(Progress {
        serial: None,
        fraction: 0.,
        finished: false,
        text: "ZMODEM 等待接收端…".into(),
    }));
    let res = Link {
        reader: In(&port, &u.cancel),
        writer: Out(&port, &u.cancel),
        progress: &mut |name, n, size| {
            sent = n;
            if last.elapsed() > Duration::from_millis(80) {
                let _ = events.try_send(Event::Transfer(Progress {
                    serial: None,
                    fraction: n as f32 / size.max(1) as f32,
                    finished: false,
                    text: format!("ZMODEM {name} | {n} / {size}"),
                }));
                last = Instant::now();
            }
        },
    }
    .upload(std::slice::from_ref(&u.path));
    let state = match res {
        Ok(()) => "完成".into(),
        Err(e) => {
            let _ = port.borrow_mut().write_all(&[24; 8]);
            format!("失败 {e}")
        }
    };
    Event::Transfer(Progress {
        serial: None,
        fraction: 1.,
        finished: true,
        text: format!(
            "ZMODEM 上传{state} | {sent} 字节 | {:.1} 秒",
            start.elapsed().as_secs_f64()
        ),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths() {
        for n in [
            "..", "../a", "x\\y", "C:a", "nul.txt", "CON", "COM1.zip", "x.",
        ] {
            assert!(!safe_name(n))
        }
        assert!(safe_name("测试.bin"))
    }
    #[test]
    #[ignore = "requires WSL lrzsz"]
    fn lrzsz() {
        use std::{
            os::windows::process::CommandExt,
            process::{Command, Stdio},
        };
        let src = tempfile::tempdir().unwrap();
        let dst = tempfile::tempdir().unwrap();
        let data: Vec<u8> = (0..12401).map(|n| n as u8).collect();
        let paths: Vec<_> = ["first.bin", "second.bin"]
            .map(|name| {
                let p = src.path().join(name);
                std::fs::write(&p, &data).unwrap();
                p
            })
            .to_vec();
        for upload in [false, true] {
            let more = tempfile::tempdir_in(r"\\wsl.localhost\Ubuntu\tmp").unwrap();
            let dst = if upload { &more } else { &dst };
            let cwd = if upload { dst.path() } else { src.path() };
            let mut child = Command::new("wsl.exe")
                .current_dir(cwd)
                .creation_flags(0x08000000)
                .args(if upload {
                    vec!["rz", "-b"]
                } else {
                    vec!["sz", "-b", "first.bin", "second.bin"]
                })
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::inherit())
                .spawn()
                .unwrap();
            let reader = io::BufReader::new(child.stdout.take().unwrap());
            let writer = child.stdin.take().unwrap();
            let mut link = Link {
                reader,
                writer,
                progress: &mut |_, _, _| {},
            };
            let r = if upload {
                link.upload(&paths)
            } else {
                link.download(dst.path())
            };
            drop(link);
            if r.is_err() {
                let _ = child.kill();
            }
            let status = child.wait().unwrap();
            r.unwrap();
            assert!(status.success());
            for p in &paths {
                let path = dst.path().join(p.file_name().unwrap());
                assert_eq!(std::fs::read(&path).unwrap(), data);
                std::fs::remove_file(path).unwrap();
            }
        }
    }
}
