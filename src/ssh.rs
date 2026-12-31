use crate::{
    pty::Target,
    serial::{Command, Event},
};
use flume::{Receiver, Sender};
use portable_pty::PtySize;
use russh::{ChannelMsg, client, keys};
use std::{
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
struct Host {
    host: String,
    port: u16,
    file: PathBuf,
    tx: Sender<Event>,
    rx: Receiver<Command>,
    size: Arc<std::sync::Mutex<PtySize>>,
}
impl Host {
    async fn prompt(&self, msg: String) -> Option<String> {
        self.tx
            .send_async(Event::Read(msg.into_bytes()))
            .await
            .ok()?;
        let mut line = Vec::new();
        loop {
            match self.rx.recv_async().await.ok()? {
                Command::Input(bytes) => {
                    for b in bytes {
                        match b {
                            13 | 10 => {
                                self.tx
                                    .send_async(Event::Read(b"\r\n".to_vec()))
                                    .await
                                    .ok()?;
                                return String::from_utf8(line).ok();
                            }
                            8 | 127 => {
                                line.pop();
                            }
                            3 => return None,
                            _ if line.len() < 8192 => line.push(b),
                            _ => return None,
                        }
                    }
                }
                Command::Resize { columns, rows } => {
                    let mut size = self.size.lock().unwrap();
                    size.cols = columns;
                    size.rows = rows;
                }
                Command::Disconnect => return None,
                _ => {}
            }
        }
    }
}
impl client::Handler for Host {
    type Error = russh::Error;
    async fn check_server_key(
        &mut self,
        k: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } = k else {
            return Ok(false);
        };
        match keys::check_known_hosts_path(&self.host, self.port, key, &self.file) {
            Ok(true) => Ok(true),
            Err(_) => Ok(false),
            Ok(false) => {
                let msg = format!(
                    "{}:{} SSH fingerprint {}\r\nTrust host (yes/no)? ",
                    self.host,
                    self.port,
                    key.fingerprint(keys::HashAlg::Sha256)
                );
                if self.prompt(msg).await.as_deref() != Some("yes") {
                    return Ok(false);
                }
                Ok(keys::known_hosts::learn_known_hosts_path(
                    &self.host, self.port, key, &self.file,
                )
                .is_ok())
            }
        }
    }
}
pub struct Writer<'a> {
    runtime: &'a tokio::runtime::Runtime,
    channel: russh::ChannelWriteHalf<client::Msg>,
}
impl Write for Writer<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.runtime
            .block_on(self.channel.data(data))
            .map_err(io::Error::other)?;
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl Writer<'_> {
    pub fn resize(&self, s: &PtySize) -> Result<(), String> {
        self.runtime
            .block_on(
                self.channel
                    .window_change(s.cols.into(), s.rows.into(), 0, 0),
            )
            .map_err(|e| e.to_string())
    }
}
pub fn run(
    target: &Target,
    data: &Path,
    requests: &Receiver<Command>,
    events: &Sender<Event>,
    size: &mut PtySize,
) -> Result<bool, String> {
    let Target::Ssh {
        host,
        port,
        username,
        key,
        ssh,
    } = target
    else {
        unreachable!()
    };
    if host.is_empty()
        || username.is_empty()
        || *port == 0
        || host
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '@')
        || username
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err("SSH host, port or username is invalid".into());
    }
    std::fs::create_dir_all(data).map_err(|e| e.to_string())?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let dimensions = Arc::new(std::sync::Mutex::new(*size));
    let handler = || Host {
        host: host.clone(),
        port: *port,
        file: data.join("ssh-known-hosts"),
        tx: events.clone(),
        rx: requests.clone(),
        size: dimensions.clone(),
    };
    let mut secret = match &ssh.credential_id {
        Some(id) => crate::credential::read(id).map_err(|e| e.to_string())?,
        None => ssh.secret.0.clone(),
    };
    let mut cfg = client::Config::default();
    cfg.keepalive_interval = ssh
        .keep_alive
        .then(|| Duration::from_secs(ssh.keep_alive_interval.max(1).into()));
    let (session, channel) = rt
        .block_on(async {
            let mut session = tokio::time::timeout(
                Duration::from_secs(ssh.timeout.max(1).into()),
                client::connect(Arc::new(cfg), (host.as_str(), *port), handler()),
            )
            .await
            .map_err(|_| "SSH timeout")??;
            let auth = if key.as_os_str().is_empty() {
                if secret.is_empty() {
                    secret = handler()
                        .prompt(format!("{username}@{host} password: "))
                        .await
                        .ok_or("Cancelled")?;
                }
                session
                    .authenticate_password(username.clone(), secret)
                    .await?
            } else {
                let private = match keys::load_secret_key(
                    key,
                    (!secret.is_empty()).then_some(secret.as_str()),
                ) {
                    Err(_) if secret.is_empty() => {
                        let pass = handler()
                            .prompt("Private key passphrase: ".into())
                            .await
                            .ok_or("Cancelled")?;
                        keys::load_secret_key(key, Some(&pass))?
                    }
                    other => other?,
                };
                let hash = session.best_supported_rsa_hash().await?.flatten();
                session
                    .authenticate_publickey(
                        username.clone(),
                        keys::PrivateKeyWithHashAlg::new(Arc::new(private), hash),
                    )
                    .await?
            };
            if !auth.success() {
                return Err("SSH authentication failed".into());
            }
            let channel = session.channel_open_session().await?;
            *size = *dimensions.lock().unwrap();
            channel
                .request_pty(
                    true,
                    "xterm-256color",
                    size.cols.into(),
                    size.rows.into(),
                    0,
                    0,
                    &[],
                )
                .await?;
            channel.request_shell(true).await?;
            Ok::<_, Box<dyn std::error::Error>>((session, channel))
        })
        .map_err(|e| e.to_string())?;
    events.send(Event::Connected).map_err(|_| "closed")?;
    let (mut reader, channel) = channel.split();
    let (tx, rx) = flume::bounded(32);
    rt.spawn(async move {
        while let Some(msg) = reader.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    if tx.send_async(data.to_vec()).await.is_err() {
                        break;
                    }
                }
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
    });
    let result = crate::pty::ssh_io(
        Writer {
            runtime: &rt,
            channel,
        },
        rx,
        requests,
        events,
        ssh.encoding == crate::serial::Encoding::Gb18030,
        size,
    );
    drop(session);
    result
}
