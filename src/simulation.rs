use crate::serial::{Command, Event};
use flume::{Receiver, RecvTimeoutError, Sender};
use std::{
    fmt::Write,
    io, thread,
    time::{Duration, Instant},
};

pub const SESSIONS: usize = 5;
const PERIOD: Duration = Duration::from_millis(50);
const LINES_PER_TICK: usize = 5;

pub fn spawn(slot: usize) -> io::Result<(Sender<Command>, Receiver<Event>)> {
    let (commands, requests) = flume::bounded(64);
    let (events, updates) = flume::bounded(64);
    thread::Builder::new()
        .name(format!("shellxu-simulation-{slot}"))
        .spawn(move || run(slot, requests, events))?;
    Ok((commands, updates))
}

fn batch(slot: usize, sequence: &mut u64) -> Vec<u8> {
    // Keep this workload in sync with scripts/soak-test.ts.
    let mut text = String::with_capacity(700);
    for _ in 0..LINES_PER_TICK {
        *sequence += 1;
        let level = if sequence.is_multiple_of(20) {
            "\x1b[33mWARN\x1b[0m"
        } else {
            "INFO"
        };
        let _ = write!(
            text,
            "S{slot} {sequence:010} {level} device 0123456789 abcdefghijklmnopqrstuvwxyz 中文日志持续压力测试 status=OK\r\n"
        );
    }
    text.into_bytes()
}

fn run(slot: usize, requests: Receiver<Command>, events: Sender<Event>) {
    let mut sequence = 0;
    let mut next = Instant::now() + PERIOD;
    let mut input = Vec::new();
    if events.send(Event::Connected).is_err() {
        return;
    }
    loop {
        if Instant::now() >= next {
            if events
                .send(Event::Read(batch(slot, &mut sequence)))
                .is_err()
            {
                return;
            }
            next += PERIOD;
            // Resume at the nominal rate after a long suspend.
            if next + Duration::from_secs(1) < Instant::now() {
                next = Instant::now() + PERIOD;
            }
        }
        match requests.recv_timeout(next.saturating_duration_since(Instant::now())) {
            Ok(Command::Input(bytes)) => {
                for byte in bytes {
                    if byte == b'\r' {
                        let text = String::from_utf8_lossy(&input);
                        let reply =
                            if let Some(probe) = text.strip_prefix(&format!("SOAK_CMD_{slot}_")) {
                                format!("\r\nSOAK_ACK_{slot}_{probe}\r\n")
                            } else {
                                let printable: String =
                                    text.chars().filter(|ch| !ch.is_control()).collect();
                                format!("\r\n输入回显：{printable}\r\n")
                            };
                        if events.send(Event::Read(reply.into_bytes())).is_err() {
                            return;
                        }
                        input.clear();
                    } else if byte == 127 || byte == 8 {
                        input.pop();
                    } else if input.len() < 4096 {
                        input.push(byte);
                    }
                }
            }
            Ok(Command::Upload(file)) => {
                let tx = events.clone();
                thread::spawn(move || {
                    let protocol = if file.z {
                        "ZMODEM"
                    } else if file.y {
                        "YMODEM"
                    } else {
                        "XMODEM"
                    };
                    for i in 0..=100 {
                        let cancelled = file.cancel.load(std::sync::atomic::Ordering::Acquire);
                        let finished = cancelled || i == 100;
                        let state = if cancelled {
                            "已取消"
                        } else if finished {
                            "完成"
                        } else {
                            "中"
                        };
                        if tx
                            .send(Event::Transfer(crate::transfer::Progress {
                                serial: Some(crate::transfer::UploadStats {
                                    port: String::new(),
                                    name: file
                                        .path
                                        .file_name()
                                        .unwrap_or_default()
                                        .to_string_lossy()
                                        .into_owned(),
                                    done: i * 2048,
                                    total: 204800,
                                    rate: 6826,
                                    secs: i * 3 / 10,
                                    errors: 0,
                                    waiting: false,
                                }),
                                fraction: i as f32 / 100.,
                                finished,
                                text: format!(
                                    "{protocol} 模拟上传{state} · {} · {i}% · 错误 0",
                                    file.path.file_name().unwrap_or_default().to_string_lossy()
                                ),
                            }))
                            .is_err()
                            || finished
                        {
                            break;
                        }
                        thread::sleep(Duration::from_millis(300));
                    }
                });
            }
            Ok(
                Command::Monitor(_)
                | Command::Packet(..)
                | Command::Checked(_)
                | Command::Connect(_)
                | Command::RetrySsh(_)
                | Command::Start
                | Command::Resize { .. }
                | Command::Break,
            ) => {}
            Ok(Command::Disconnect) | Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_preserves_sequence_colors_and_utf8() {
        let mut sequence = 17;
        let bytes = batch(2, &mut sequence);
        let text = std::str::from_utf8(&bytes).unwrap();
        assert_eq!(sequence, 22);
        assert_eq!(text.lines().count(), 5);
        assert!(text.starts_with("S2 0000000018 INFO"));
        assert!(text.contains("S2 0000000020 \x1b[33mWARN\x1b[0m"));
        assert!(text.contains("中文日志持续压力测试"));
    }

    #[test]
    fn simulated_transport_routes_probes_and_echoes_utf8() {
        let (commands, events) = spawn(2).unwrap();
        assert!(matches!(
            events.recv_timeout(Duration::from_secs(1)),
            Ok(Event::Connected)
        ));
        commands
            .send(Command::Input(b"SOAK_CMD_2_9\r".to_vec()))
            .unwrap();
        assert!(next_reply(&events, "SOAK_ACK_2_9"));
        commands
            .send(Command::Input("你好\r".as_bytes().to_vec()))
            .unwrap();
        assert!(next_reply(&events, "输入回显：你好"));
        commands.send(Command::Disconnect).unwrap();
    }

    fn next_reply(events: &Receiver<Event>, expected: &str) -> bool {
        let deadline = Instant::now() + Duration::from_secs(1);
        while let Ok(event) = events.recv_deadline(deadline) {
            if let Event::Read(bytes) = event
                && String::from_utf8_lossy(&bytes)
                    .lines()
                    .any(|line| line == expected)
            {
                return true;
            }
        }
        false
    }
}
