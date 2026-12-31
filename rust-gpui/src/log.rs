use crate::config::Settings;
use chrono::{DateTime, Local, NaiveDate};
use flume::Sender;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
};
use vte::{Parser, Perform};

enum Entry {
    Bytes(Vec<u8>),
    Rename(String),
}
impl Entry {
    fn len(&self) -> usize {
        match self {
            Self::Bytes(b) => b.len(),
            Self::Rename(_) => 65536,
        }
    }
}
fn safe_name(name: &str) -> String {
    name.chars()
        .take(100)
        .map(|c| {
            if c.is_control() || r#"\/:*?"<>|"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect()
}
pub struct Logger {
    input: Option<Sender<(DateTime<Local>, Entry)>>,
    worker: Option<thread::JoinHandle<()>>,
    error: Arc<Mutex<Option<String>>>,
}

impl Drop for Logger {
    fn drop(&mut self) {
        self.input.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
impl Logger {
    pub fn start(name: &str, settings: &Settings) -> io::Result<Self> {
        let folder = if settings.log_directory.as_os_str().is_empty() {
            downloads()
        } else {
            settings.log_directory.clone()
        };
        let name = safe_name(name);
        let rotation = settings.log_daily_rotation;
        let blanks = settings.log_print_empty_lines;
        let (input, chunks) = flume::bounded::<(DateTime<Local>, Entry)>(256);
        let error = Arc::new(Mutex::new(None));
        let status = error.clone();
        let worker = thread::Builder::new()
            .name("shellxu-session-log".into())
            .spawn(move || {
                let mut writer = LogWriter::new(folder, name, rotation, blanks);
                let result = (|| -> io::Result<()> {
                    let mut batch = Vec::new();
                    while let Ok((now, chunk)) = chunks.recv() {
                        let deadline =
                            std::time::Instant::now() + std::time::Duration::from_millis(25);
                        let mut size = chunk.len();
                        batch.push((now, chunk));
                        while batch.len() < 256
                            && size < 65536
                            && std::time::Instant::now() < deadline
                        {
                            let Ok((time, data)) = chunks.recv_deadline(deadline) else {
                                break;
                            };
                            size += data.len();
                            batch.push((time, data));
                        }
                        // Check once per batch, not once per character or line.
                        writer.check_destination();
                        for (time, data) in batch.drain(..) {
                            writer.process(data, time)?;
                        }
                        writer.flush_pending(Local::now())?;
                    }
                    writer.finish(Local::now())
                })();
                if let Err(e) = result {
                    *status.lock().expect("log status") = Some(e.to_string());
                }
            })?;
        Ok(Self {
            input: Some(input),
            worker: Some(worker),
            error,
        })
    }

    pub fn push(&self, input: &[u8]) -> Result<(), String> {
        self.enqueue(Entry::Bytes(input.to_vec()))
    }
    pub fn rename(&self, name: &str) -> Result<(), String> {
        self.enqueue(Entry::Rename(safe_name(name)))
    }
    fn enqueue(&self, entry: Entry) -> Result<(), String> {
        if let Some(error) = self.error.lock().expect("log status").clone() {
            return Err(error);
        }
        self.input
            .as_ref()
            .unwrap()
            .send((Local::now(), entry))
            .map_err(|_| {
                self.error
                    .lock()
                    .unwrap()
                    .clone()
                    .unwrap_or_else(|| "Log writer stopped".into())
            })
    }
}

pub fn downloads() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Downloads")
}

#[derive(Default)]
struct Text {
    line: String,
    complete: Vec<String>,
    after_cr: bool,
}

impl Perform for Text {
    fn print(&mut self, c: char) {
        self.after_cr = false;
        self.line.push(c);
    }
    fn execute(&mut self, byte: u8) {
        if byte == b'\n' && self.after_cr {
            self.after_cr = false;
            return;
        }
        self.after_cr = byte == b'\r';
        match byte {
            b'\n' | b'\r' => self.complete.push(std::mem::take(&mut self.line)),
            b'\t' => self.line.push('\t'),
            8 => {
                self.line.pop();
            }
            _ => {}
        }
    }
}

struct LogWriter {
    folder: PathBuf,
    name: String,
    rotation: bool,
    blanks: bool,
    parser: Parser,
    text: Text,
    file: Option<io::BufWriter<File>>,
    file_date: Option<NaiveDate>,
    path: PathBuf,
    written: u64,
    partial: bool,
}

impl LogWriter {
    fn new(folder: PathBuf, name: String, rotation: bool, blanks: bool) -> Self {
        Self {
            folder,
            name,
            rotation,
            blanks,
            parser: Parser::new(),
            text: Text::default(),
            file: None,
            file_date: None,
            path: PathBuf::new(),
            written: 0,
            partial: false,
        }
    }

    fn check_destination(&mut self) {
        let Some(writer) = &self.file else { return };
        if !still_current(writer.get_ref(), &self.path, self.written) {
            // Close a delete-pending handle before reserving the next filename.
            self.file = None;
            self.partial = false;
            self.written = 0;
        }
    }
    fn process(&mut self, entry: Entry, now: DateTime<Local>) -> io::Result<()> {
        match entry {
            Entry::Bytes(data) => self.ingest(&data, now),
            Entry::Rename(name) => {
                if name == self.name {
                    return Ok(());
                }
                self.sync()?;
                self.check_destination();
                self.name = name;
                if let Some(file) = self.file.as_ref() {
                    if self.rotation && self.file_date != Some(now.date_naive())
                        || unique(&self.folder, &self.name, now, |path| {
                            rename_open_file(file.get_ref(), path)?;
                            self.path = path.to_owned();
                            Ok(())
                        })
                        .is_err()
                    {
                        // Keep the previous file intact. The next line will open a fresh file.
                        self.file = None;
                        self.partial = false;
                    }
                }
                Ok(())
            }
        }
    }
    fn ingest(&mut self, bytes: &[u8], now: DateTime<Local>) -> io::Result<()> {
        self.parser.advance(&mut self.text, bytes);
        let complete = std::mem::take(&mut self.text.complete);
        for line in complete {
            self.write_piece(&line, now, true)?;
        }
        if self.text.line.len() > 65536 {
            self.flush_pending(now)?;
        } else if let Some(file) = &mut self.file {
            file.flush()?;
        }
        Ok(())
    }

    // Persist unterminated prompts at the normal sync deadline. A later
    // continuation must not acquire a second timestamp or a synthetic newline.
    fn flush_pending(&mut self, now: DateTime<Local>) -> io::Result<()> {
        if !self.text.line.is_empty() {
            let tail = std::mem::take(&mut self.text.line);
            self.write_piece(&tail, now, false)?;
        }
        self.sync()
    }
    fn finish(&mut self, now: DateTime<Local>) -> io::Result<()> {
        if !self.text.line.is_empty() || self.partial {
            let tail = std::mem::take(&mut self.text.line);
            self.write_piece(&tail, now, true)?;
        }
        self.sync()
    }
    fn sync(&mut self) -> io::Result<()> {
        if let Some(file) = &mut self.file {
            file.flush()?;
            file.get_ref().sync_data()?;
        }
        Ok(())
    }

    fn write_piece(&mut self, line: &str, now: DateTime<Local>, complete: bool) -> io::Result<()> {
        if !self.partial && !self.blanks && line.trim().is_empty() {
            return Ok(());
        }
        if self.file.is_none() || self.rotation && self.file_date != Some(now.date_naive()) {
            self.sync()?;
            self.file = Some(io::BufWriter::with_capacity(
                65536,
                open_unique(&self.folder, &self.name, now, &mut self.path)?,
            ));
            self.written = 0;
            self.file_date = Some(now.date_naive());
            self.partial = false;
        }
        let file = self.file.as_mut().expect("log file");
        if !self.partial && !line.is_empty() {
            write!(file, "[{}] ", now.format("%Y-%m-%d %H:%M:%S%.3f"))?;
            self.written += "[0000-00-00 00:00:00.000] ".len() as u64;
        }
        file.write_all(line.as_bytes())?;
        if complete {
            file.write_all(b"\n")?;
        }
        self.written += line.len() as u64 + u64::from(complete);
        self.partial = !complete;
        Ok(())
    }
}

// A path can exist but point to a different file after an external rotation.
// Query identity with metadata-only access so readers need not share data access.
fn still_current(file: &File, path: &Path, written: u64) -> bool {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    fn info(file: &File) -> Option<BY_HANDLE_FILE_INFORMATION> {
        let mut value = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns a live handle and value is writable for the call.
        (unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut value) } != 0)
            .then_some(value)
    }
    let candidate = match OpenOptions::new().access_mode(0).open(path) {
        Ok(f) => f,
        Err(e) => return !matches!(e.raw_os_error(), Some(2 | 3 | 5 | 303)),
    };
    let (Some(a), Some(b)) = (info(file), info(&candidate)) else {
        return true;
    };
    let identity = |i: &BY_HANDLE_FILE_INFORMATION| {
        (i.dwVolumeSerialNumber, i.nFileIndexHigh, i.nFileIndexLow)
    };
    let len = ((a.nFileSizeHigh as u64) << 32) | a.nFileSizeLow as u64;
    identity(&a) == identity(&b) && len >= written
}

fn open_unique(
    folder: &Path,
    name: &str,
    now: DateTime<Local>,
    current: &mut PathBuf,
) -> io::Result<File> {
    fs::create_dir_all(folder)?;
    unique(folder, name, now, |path| {
        let f = OpenOptions::new()
            .append(true)
            .create_new(true)
            .open(path)?;
        *current = path.to_owned();
        Ok(f)
    })
}

fn unique<T>(
    folder: &Path,
    name: &str,
    now: DateTime<Local>,
    mut attempt: impl FnMut(&Path) -> io::Result<T>,
) -> io::Result<T> {
    let stem = format!("{name}-{}", now.format("%Y%m%d-%H%M%S"));
    for i in 1..=10000 {
        let leaf = if i == 1 {
            format!("{stem}.log")
        } else {
            format!("{stem}-{i}.log")
        };
        match attempt(&folder.join(leaf)) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            result => return result,
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "No unique log filename available",
    ))
}

// Rename the actual open file, even if the original path has been replaced.
fn rename_open_file(file: &File, path: &Path) -> io::Result<()> {
    use std::os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    };
    use windows_sys::Win32::{Foundation::INVALID_HANDLE_VALUE, Storage::FileSystem::*};
    let path = std::path::absolute(path)?;
    let name: Vec<u16> = path.as_os_str().encode_wide().collect();
    let bytes = name.len() * 2;
    let size = std::mem::size_of::<FILE_RENAME_INFO>() + bytes;
    // Zero flags prohibit replacement. Allocate aligned space for the variable length UTF-16 name.
    let mut storage = vec![0usize; size.div_ceil(std::mem::size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFO>();
    // SAFETY: file is live, the new handle is owned below, and storage contains
    // the header plus the entire filename for the duration of the synchronous call.
    unsafe {
        let h = ReOpenFile(
            file.as_raw_handle(),
            DELETE,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            0,
        );
        if h == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let handle = OwnedHandle::from_raw_handle(h);
        (*info).FileNameLength = bytes as u32;
        std::ptr::copy_nonoverlapping(
            name.as_ptr(),
            std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
            name.len(),
        );
        if SetFileInformationByHandle(
            handle.as_raw_handle(),
            FileRenameInfo,
            info.cast(),
            size as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn sync_partial_prompts_and_split_crlf() {
        let dir = tempfile::tempdir().unwrap();
        let now = Local::now();
        let mut w = LogWriter::new(dir.path().into(), "serial".into(), true, false);
        w.ingest(b"prompt> ", now).unwrap();
        w.flush_pending(now).unwrap();
        let path = fs::read_dir(dir.path())
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(fs::read_to_string(&path).unwrap().ends_with("prompt> "));
        w.ingest(b"status\r", now).unwrap();
        w.ingest(b"\n10%\r20%\r\nnext", now).unwrap();
        w.flush_pending(now).unwrap();
        w.ingest(b"\n", now).unwrap();
        w.finish(now).unwrap();
        let s = fs::read_to_string(path).unwrap();
        assert_eq!(
            s.lines()
                .map(|l| l.split_once("] ").unwrap().1)
                .collect::<Vec<_>>(),
            ["prompt> status", "10%", "20%", "next"]
        );
    }
    #[test]
    fn empty_lines_are_kept_by_default_and_can_be_removed() {
        assert!(Settings::default().log_print_empty_lines);
        for keep in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let settings = Settings {
                log_directory: dir.path().into(),
                log_daily_rotation: false,
                log_print_empty_lines: keep,
                ..Settings::default()
            };
            let log = Logger::start("lines", &settings).unwrap();
            log.push(b"first\r\n\r\nlast\r\n").unwrap();
            drop(log);
            let text = fs::read_to_string(
                fs::read_dir(dir.path())
                    .unwrap()
                    .next()
                    .unwrap()
                    .unwrap()
                    .path(),
            )
            .unwrap();
            assert_eq!(text.lines().count(), if keep { 3 } else { 2 });
            assert!(text.lines().last().unwrap().ends_with("last"));
        }
    }
    #[test]
    fn repeated_external_rotation_never_writes_to_replacements() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("logs");
        let mut w = LogWriter::new(folder.clone(), "COM3".into(), true, true);
        let now = Local::now();
        for i in 0..40 {
            w.check_destination();
            w.ingest(format!("row_{i}\n").as_bytes(), now).unwrap();
            w.flush_pending(now).unwrap();
            let path = w.path.clone();
            let expected = fs::read_to_string(&path).unwrap();
            assert!(expected.ends_with(&format!("row_{i}\n")));
            let moved = dir.path().join(format!("old{i}"));
            match i % 4 {
                0 => fs::remove_file(&path).unwrap(),
                1 => {
                    fs::rename(&path, &moved).unwrap();
                    fs::write(&path, b"foreign").unwrap();
                }
                2 => fs::write(&path, b"").unwrap(),
                _ => {
                    fs::rename(&path, &moved).unwrap();
                    fs::rename(&folder, dir.path().join(format!("dir{i}"))).unwrap();
                }
            }
            w.check_destination();
            assert!(w.file.is_none());
            if i % 4 == 1 {
                w.process(Entry::Rename(format!("COM{i}")), now).unwrap();
                assert_eq!(fs::read(&path).unwrap(), b"foreign");
                assert_eq!(fs::read_to_string(moved).unwrap(), expected);
            }
        }
    }
    #[test]
    fn logger_recovers_after_external_delete_without_tab_change() {
        let dir = tempfile::tempdir().unwrap();
        let log = Logger::start(
            "COM3",
            &Settings {
                log_directory: dir.path().into(),
                ..Default::default()
            },
        )
        .unwrap();
        for i in 0..8 {
            log.push(format!("batch{i}\n").as_bytes()).unwrap();
            let until = std::time::Instant::now() + std::time::Duration::from_secs(3);
            loop {
                if let Some(file) = fs::read_dir(dir.path()).unwrap().flatten().find(|e| {
                    fs::read_to_string(e.path())
                        .unwrap_or_default()
                        .ends_with(&format!("batch{i}\n"))
                }) {
                    fs::remove_file(file.path()).unwrap();
                    break;
                }
                assert!(std::time::Instant::now() < until, "batch {i}");
                thread::sleep(std::time::Duration::from_millis(5));
            }
        }
        log.push(b"recovered\n").unwrap();
        drop(log);
        assert!(fs::read_dir(dir.path()).unwrap().flatten().any(|e| {
            fs::read_to_string(e.path())
                .unwrap()
                .ends_with("recovered\n")
        }));
    }
    #[test]
    fn rename_preserves_data_and_collision() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = LogWriter::new(dir.path().into(), "old".into(), true, true);
        let now = Local
            .with_ymd_and_hms(2026, 12, 2, 12, 1, 2)
            .single()
            .unwrap();
        let existing = dir.path().join("新名-20261202-120102.log");
        fs::write(&existing, b"reserved").unwrap();
        w.ingest(b"first\n\xe4", now).unwrap();
        w.process(Entry::Rename("新名".into()), now).unwrap();
        w.ingest(b"\xb8\xad\n", now).unwrap();
        w.finish(now).unwrap();
        assert_eq!(fs::read(existing).unwrap(), b"reserved");
        let text = fs::read_to_string(dir.path().join("新名-20261202-120102-2.log")).unwrap();
        assert!(text.contains("] first\n") && text.ends_with("] 中\n"));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
    #[test]
    fn rename_after_delete_or_lock_continues() {
        use std::os::windows::fs::OpenOptionsExt;
        for deleted in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let mut w = LogWriter::new(dir.path().into(), "old".into(), true, true);
            let now = Local::now();
            w.ingest(b"first\n", now).unwrap();
            let path = fs::read_dir(dir.path())
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            let _guard = if deleted {
                fs::remove_file(path).unwrap();
                None
            } else {
                Some(
                    OpenOptions::new()
                        .read(true)
                        .share_mode(3)
                        .open(path)
                        .unwrap(),
                )
            };
            w.process(Entry::Rename("next".into()), now).unwrap();
            w.ingest(b"second\n", now).unwrap();
            w.finish(now).unwrap();
            assert!(
                fs::read_dir(dir.path()).unwrap().flatten().any(|e| e
                    .file_name()
                    .to_string_lossy()
                    .starts_with("next-")
                    && fs::read_to_string(e.path()).unwrap().ends_with("second\n"))
            );
        }
    }
    #[test]
    fn queued_output_drains_on_close() {
        let dir = tempfile::tempdir().unwrap();
        let settings = Settings {
            log_directory: dir.path().into(),
            log_daily_rotation: false,
            ..Settings::default()
        };
        let log = Logger::start("burst", &settings).unwrap();
        for i in 0..20000 {
            if i == 10000 {
                log.rename("中:文").unwrap();
            }
            log.push(format!("row_{i}\n").as_bytes()).unwrap();
        }
        log.push("中文尾行".as_bytes()).unwrap();
        drop(log);
        let data = fs::read_to_string(
            fs::read_dir(dir.path())
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path(),
        )
        .unwrap();
        let mut rows = data.lines();
        for i in 0..20000 {
            assert!(rows.next().unwrap().ends_with(&format!(" row_{i}")));
        }
        assert!(rows.next().unwrap().ends_with("中文尾行"));
        assert!(rows.next().is_none());
    }
    #[test]
    fn renaming_after_midnight_never_moves_yesterdays_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = LogWriter::new(dir.path().into(), "yesterday".into(), true, true);
        let before = Local
            .with_ymd_and_hms(2026, 12, 2, 23, 59, 59)
            .single()
            .unwrap();
        let after = before + chrono::Duration::seconds(2);
        w.ingest(b"before\n", before).unwrap();
        w.process(Entry::Rename("today".into()), after).unwrap();
        w.ingest(b"after\n", after).unwrap();
        w.finish(after).unwrap();
        assert!(
            fs::read_to_string(dir.path().join("yesterday-20261202-235959.log"))
                .unwrap()
                .ends_with("before\n")
        );
        assert!(
            fs::read_to_string(dir.path().join("today-20261203-000001.log"))
                .unwrap()
                .ends_with("after\n")
        );
    }
    #[test]
    fn midnight_and_split_sequences_are_handled() {
        let directory = tempfile::tempdir().unwrap();
        let mut log = LogWriter::new(directory.path().into(), "session".into(), true, false);
        let before = Local
            .with_ymd_and_hms(2026, 12, 2, 23, 59, 59)
            .single()
            .unwrap();
        let after = Local
            .with_ymd_and_hms(2026, 12, 3, 0, 0, 1)
            .single()
            .unwrap();
        log.ingest(b"\x1b[3", before).unwrap();
        log.ingest(b"1mfirst\r\n\r\n", before).unwrap();
        log.ingest("第二行\n".as_bytes(), after).unwrap();
        let mut legacy: Vec<_> = fs::read_dir(directory.path())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        legacy.sort();
        assert_eq!(legacy.len(), 2);
        assert_eq!(
            fs::read_to_string(&legacy[0]).unwrap(),
            "[2026-12-02 23:59:59.000] first\n"
        );
        assert_eq!(
            fs::read_to_string(&legacy[1]).unwrap(),
            "[2026-12-03 00:00:01.000] 第二行\n"
        );
    }
}
