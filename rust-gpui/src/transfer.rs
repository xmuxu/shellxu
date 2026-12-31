use crate::serial::Event;
use std::{
    io::{self, Read, Write},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub struct Upload {
    pub path: PathBuf,
    pub y: bool,
    pub z: bool,
    pub cancel: Arc<AtomicBool>,
}
pub struct UploadStats {
    pub port: String,
    pub name: String,
    pub done: u64,
    pub total: u64,
    pub rate: u64,
    pub secs: u64,
    pub errors: u32,
    pub waiting: bool,
}
pub fn size_label(n: u64) -> String {
    if n < 1024 {
        return format!("{n} B");
    }
    let mut value = n as f64;
    for unit in ["KB", "MB", "GB", "TB", "PB", "EB"] {
        value /= 1024.;
        if value < 1024. {
            return format!("{value:.1} {unit}");
        }
    }
    unreachable!()
}
#[test]
fn upload_size_labels() {
    assert_eq!(size_label(0), "0 B");
    assert_eq!(size_label(204952), "200.1 KB");
    assert_eq!(size_label(1048576), "1.0 MB");
}
pub struct Progress {
    pub serial: Option<UploadStats>,
    pub text: String,
    pub fraction: f32,
    pub finished: bool,
}
const ACK: u8 = 6;
const NAK: u8 = 21;
const CAN: u8 = 24;
pub(crate) fn crc(data: &[u8]) -> u16 {
    let mut c = 0u16;
    for &b in data {
        c ^= (b as u16) << 8;
        for _ in 0..8 {
            c = if c & 0x8000 != 0 {
                (c << 1) ^ 0x1021
            } else {
                c << 1
            }
        }
    }
    c
}
fn packet(n: u8, data: &[u8], use_crc: bool) -> Vec<u8> {
    let mut p = vec![if data.len() == 128 { 1 } else { 2 }, n, !n];
    p.extend(data);
    if use_crc {
        p.extend(crc(data).to_be_bytes())
    } else {
        p.push(data.iter().fold(0u8, |s, b| s.wrapping_add(*b)))
    }
    p
}
struct Link<'a, T: ?Sized> {
    port: &'a mut T,
    cancel: &'a AtomicBool,
    errors: u32,
}
impl<T: Read + Write + ?Sized> Link<'_, T> {
    fn wait(&mut self, expected: &[u8], seconds: u64) -> io::Result<u8> {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        while Instant::now() < deadline {
            if self.cancel.load(Ordering::Acquire) {
                return Err(io::Error::other("已取消"));
            }
            let mut byte = [0];
            match self.port.read(&mut byte) {
                Ok(1) if byte[0] == CAN => return Err(io::Error::other("接收端取消")),
                Ok(1) if expected.contains(&byte[0]) => return Ok(byte[0]),
                Err(e)
                    if !matches!(
                        e.kind(),
                        io::ErrorKind::TimedOut
                            | io::ErrorKind::Interrupted
                            | io::ErrorKind::WouldBlock
                    ) =>
                {
                    return Err(e);
                }
                _ => {}
            }
        }
        Err(io::Error::new(io::ErrorKind::TimedOut, "等待接收端超时"))
    }
    fn block(&mut self, p: &[u8]) -> io::Result<()> {
        for _ in 0..10 {
            if self.cancel.load(Ordering::Acquire) {
                return Err(io::Error::other("已取消"));
            }
            self.port.write_all(p)?;
            match self.wait(&[ACK, NAK], 10) {
                Ok(ACK) => return Ok(()),
                Err(e) if e.kind() != io::ErrorKind::TimedOut => return Err(e),
                _ => self.errors += 1,
            }
        }
        Err(io::Error::other("重试次数已达上限"))
    }
}
impl Upload {
    pub fn run<T: Read + Write + ?Sized>(
        &self,
        port: &mut T,
        events: &flume::Sender<Event>,
    ) -> Event {
        let start = Instant::now();
        let mut last = start;
        let mut link = Link {
            port,
            cancel: &self.cancel,
            errors: 0,
        };
        let name = self.path.file_name().unwrap_or_default().to_string_lossy();
        let protocol = if self.y { "YMODEM" } else { "XMODEM" };
        let mut total = 0;
        let mut done = 0;
        let report = |state: &str, done: u64, total: u64, errors: u32, finished: bool| {
            let fraction = if total == 0 {
                if state == "完成" { 1. } else { 0. }
            } else {
                done as f32 / total as f32
            };
            let elapsed = start.elapsed();
            let secs = elapsed.as_secs();
            let rate = (done as f64 / elapsed.as_secs_f64().max(0.001)) as u64;
            Event::Transfer(Progress {
                serial: Some(UploadStats {
                    port: String::new(),
                    name: name.replace(char::is_control, "_"),
                    done,
                    total,
                    rate,
                    secs,
                    errors,
                    waiting: state == "等待接收端",
                }),
                finished,
                fraction,
                text: format!(
                    "{protocol} 上传{state}：{} | {:.0}% | {done} / {total} 字节 | {rate} 字节/秒 | {:02}:{:02}:{:02} | 错误 {errors}",
                    name.replace(char::is_control, "_"),
                    fraction * 100.,
                    secs / 3600,
                    secs / 60 % 60,
                    secs % 60
                ),
            })
        };
        let mut started = false;
        let result = (|| -> io::Result<()> {
            if !self.path.is_file() {
                return Err(io::Error::other("请选择普通文件"));
            }
            let mut file = std::fs::File::open(&self.path)?;
            total = file.metadata()?.len();
            let mut header = [0; 128];
            if self.y {
                let meta = format!("{name}\0{total}\0");
                if meta.len() > 128 {
                    return Err(io::Error::other("文件名过长"));
                }
                header[..meta.len()].copy_from_slice(meta.as_bytes());
            }
            let _ = events.send(report("等待接收端", 0, total, 0, false));
            let use_crc = link.wait(if self.y { b"C" } else { b"C\x15" }, 30)? == b'C';
            started = true;
            if self.y {
                link.block(&packet(0, &header, true))?;
                link.wait(b"C", 10)?;
            }
            let mut n = 1u8;
            while done < total {
                let mut buf = vec![26; if self.y { 1024 } else { 128 }];
                let size = (total - done).min(buf.len() as u64) as usize;
                file.read_exact(&mut buf[..size])?;
                link.block(&packet(n, &buf, use_crc))?;
                done += size as u64;
                n = n.wrapping_add(1);
                if last.elapsed() >= Duration::from_millis(80) {
                    let _ = events.try_send(report("中", done, total, link.errors, false));
                    last = Instant::now();
                }
            }
            link.block(&[4])?;
            if self.y {
                link.wait(b"C", 10)?;
                link.block(&packet(0, &[0; 128], true))?;
            }
            Ok(())
        })();
        let state = match result {
            Ok(()) => "完成".into(),
            Err(e) => {
                if started || self.cancel.load(Ordering::Acquire) {
                    let _ = link.port.write_all(&[CAN; 8]);
                }
                if self.cancel.load(Ordering::Acquire) {
                    "已取消".into()
                } else {
                    format!("失败 ({e})")
                }
            }
        };
        report(&state, done, total, link.errors, true)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Mock {
        rx: io::Cursor<Vec<u8>>,
        tx: Vec<u8>,
    }
    impl Read for Mock {
        fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
            self.rx.read(b)
        }
    }
    impl Write for Mock {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            self.tx.write(b)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    #[test]
    fn binary_upload_with_retry_and_cancel() {
        assert_eq!(crc(b"123456789"), 0x31c3);
        let mut f = tempfile::NamedTempFile::new().unwrap();
        f.write_all(&[0, 255, 13, 10]).unwrap();
        for y in [false, true] {
            let mut port = Mock {
                rx: io::Cursor::new(if y {
                    vec![67, ACK, 67, NAK, ACK, NAK, ACK, 67, ACK]
                } else {
                    vec![NAK, NAK, ACK, ACK]
                }),
                tx: vec![],
            };
            let u = Upload {
                path: f.path().into(),
                y,
                z: false,
                cancel: Arc::default(),
            };
            let (tx, _rx) = flume::unbounded();
            let Event::Transfer(p) = u.run(&mut port, &tx) else {
                panic!()
            };
            assert!(p.text.contains("完成"));
            let off = if y { 133 } else { 0 };
            assert_eq!(&port.tx[off + 3..off + 7], &[0, 255, 13, 10]);
            let len = if y { 1029 } else { 132 };
            assert_eq!(&port.tx[off..off + len], &port.tx[off + len..off + len * 2]);
            u.cancel.store(true, Ordering::Release);
            u.run(&mut port, &tx);
            assert!(port.tx.ends_with(&[CAN; 8]));
        }
    }
}
