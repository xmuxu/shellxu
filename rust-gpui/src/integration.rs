use crate::{pty::Shell, serial::Event};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Write},
    path::Path,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub shell: Shell,
    pub cwd: String,
    pub command: String,
    pub timestamp: String,
    pub favorite: bool,
    pub accuracy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration: Option<u64>,
}
pub fn load(root: &Path) -> io::Result<Vec<Entry>> {
    let bytes = match std::fs::read(root.join("history.dat")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        other => other?,
    };
    Ok(serde_json::from_slice(&crate::credential::environment(
        &bytes, false,
    )?)?)
}
pub fn save(root: &Path, list: &[Entry]) -> io::Result<()> {
    std::fs::create_dir_all(root)?;
    let mut f = tempfile::NamedTempFile::new_in(root)?;
    f.write_all(&crate::credential::environment(
        &serde_json::to_vec(list)?,
        true,
    )?)?;
    f.persist(root.join("history.dat"))?;
    Ok(())
}
pub fn record(root: &Path, mut entry: Entry, limit: usize) -> io::Result<()> {
    let mut list = load(root)?;
    if let Some(last) = list.last()
        && last.shell == entry.shell
        && last.cwd == entry.cwd
        && last.command == entry.command
    {
        entry.id = last.id.clone();
        entry.favorite = last.favorite;
        list.pop();
    }
    list.push(entry);
    save(
        root,
        &list[list.len().saturating_sub(limit.clamp(100, 10000))..],
    )
}
const PS: &str = r#"
$global:sxuOld=$function:prompt
$global:sxuLast=0
function global:prompt {
 $good=$?
 $lastCode=$global:LASTEXITCODE
 $item=Get-History -Count 1
 $line=''
 $code=''
 if($item -and $item.Id -ne $global:sxuLast){
  $global:sxuLast=$item.Id
  $line=$item.CommandLine
  $code=if($good){0}elseif($lastCode){$lastCode}else{1}
 }
 $dir64=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pwd.Path))
 $cmd64=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($line))
 [Console]::Title="SXU_TOKEN;$dir64;$code;$cmd64"
 & $global:sxuOld
}
"#;
const BASH: &str = r#"
[[ -n $MSYSTEM ]] && source /etc/profile
source ~/.bashrc 2>/dev/null || :
__sxu_id=$(HISTTIMEFORMAT= builtin history 1 | awk '{print $1}')
__sxu_prompt(){
 local code=$? line='' dir="$PWD"
 local item id
 item=$(HISTTIMEFORMAT= builtin history 1)
 id=$(awk '{print $1}' <<< "$item")
 if [[ $id != "$__sxu_id" ]]; then
   line=$(sed 's/^ *[0-9]* *//' <<< "$item")
   __sxu_id=$id
 fi
 if [[ -n $MSYSTEM ]]; then dir=$(cygpath -w "$PWD"); fi
 printf -v __sxu_title '\033]0;SXU_TOKEN;%s;%s;%s\007' "$(printf %s "$dir"|base64 -w0)" "$code" "$(printf %s "$line"|base64 -w0)"
}
PROMPT_COMMAND=__sxu_prompt
PS1+="\\[\$__sxu_title\\]"
"#;
pub struct Hook {
    _file: Option<tempfile::NamedTempFile>,
    prefix: Vec<u8>,
    pending: Vec<u8>,
    cwd: String,
    shell: Shell,
    enabled: bool,
    typed: String,
    submitted: bool,
}
impl Hook {
    pub fn install(
        cmd: &mut portable_pty::CommandBuilder,
        shell: Shell,
        enabled: bool,
    ) -> io::Result<Self> {
        let token = format!("SXU_{}", uuid::Uuid::new_v4().simple());
        let mut file = None;
        match shell {
            Shell::PowerShell | Shell::PowerShell7 => {
                let bytes = PS
                    .replace("SXU_TOKEN", &token)
                    .encode_utf16()
                    .flat_map(u16::to_le_bytes)
                    .collect::<Vec<_>>();
                cmd.args(["-NoExit", "-EncodedCommand", &B64.encode(bytes)]);
            }
            Shell::Cmd => {
                cmd.env("PROMPT", format!("$E]0;{token};$T;$P;SXU_END$E\\$P$G"));
            }
            Shell::Wsl | Shell::GitBash => {
                let mut f = tempfile::Builder::new().suffix(".bash").tempfile()?;
                f.write_all(BASH.replace("SXU_TOKEN", &token).as_bytes())?;
                let mut path = f.path().to_string_lossy().replace('\\', "/");
                if shell == Shell::Wsl {
                    cmd.args(["--exec", "bash"]);
                    if path.as_bytes().get(1) == Some(&b':') {
                        path = format!("/mnt/{}{}", path[..1].to_ascii_lowercase(), &path[2..]);
                    }
                }
                cmd.args(["--rcfile", &path, "-i"]);
                file = Some(f);
            }
        }
        Ok(Self {
            _file: file,
            prefix: format!("\x1b]0;{token};").into_bytes(),
            pending: vec![],
            cwd: String::new(),
            shell,
            enabled,
            typed: String::new(),
            submitted: false,
        })
    }
    pub fn input(&mut self, b: &[u8]) {
        if !self.submitted && self.enabled && self.shell == Shell::Cmd && !b.starts_with(b"\x1b") {
            for c in String::from_utf8_lossy(b).chars() {
                match c {
                    '\r' | '\n' => {
                        self.submitted = true;
                        break;
                    }
                    '\x08' | '\x7f' => {
                        self.typed.pop();
                    }
                    '\x03' => self.typed.clear(),
                    c if !c.is_control() && self.typed.len() < 65536 => self.typed.push(c),
                    _ => {}
                }
            }
        }
    }
    fn parse(&mut self, body: &[u8]) -> Option<Event> {
        let body = std::str::from_utf8(body).ok()?;
        let decode = |s: &str| String::from_utf8(B64.decode(s).ok()?).ok();
        let (dir, code, line) = if self.shell == Shell::Cmd {
            // CMD appends the running command to the window title. Only a complete
            // prompt may consume the pending input and update the working directory.
            let body = body.strip_suffix(";SXU_END")?;
            self.submitted = false;
            (
                body.split_once(';')?.1.to_owned(),
                None,
                std::mem::take(&mut self.typed),
            )
        } else {
            let mut fields = body.split(';');
            (
                decode(fields.next()?)?,
                fields.next()?.parse().ok(),
                decode(fields.next()?)?,
            )
        };
        if dir.is_empty() {
            return None;
        }
        let previous = std::mem::replace(&mut self.cwd, dir.clone());
        let entry = (self.enabled
            && !previous.is_empty()
            && !line.trim().is_empty()
            && line.len() <= 65536)
            .then(|| Entry {
                id: uuid::Uuid::new_v4().to_string(),
                shell: self.shell,
                cwd: previous,
                command: line,
                timestamp: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                favorite: false,
                accuracy: if self.shell == Shell::Cmd {
                    "bestEffort"
                } else {
                    "exact"
                }
                .into(),
                exit_code: code,
                duration: None,
            });
        Some(Event::Local(dir, entry))
    }
    pub fn feed(&mut self, bytes: Vec<u8>, events: &flume::Sender<Event>) -> Vec<u8> {
        let mut data = std::mem::take(&mut self.pending);
        data.extend(bytes);
        let mut out = vec![];
        let mut rest = data.as_slice();
        while let Some(i) = rest.iter().position(|b| *b == 27) {
            out.extend_from_slice(&rest[..i]);
            rest = &rest[i..];
            if self.prefix.starts_with(rest) {
                self.pending.extend(rest);
                return out;
            }
            if rest.starts_with(&self.prefix) {
                let payload = &rest[self.prefix.len()..];
                if let Some(j) = payload.iter().position(|b| matches!(b, 7 | 27)) {
                    if payload[j] == 27 && j + 1 == payload.len() {
                        self.pending.extend(rest);
                        return out;
                    }
                    if let Some(e) = self.parse(&payload[..j]) {
                        let _ = events.send(e);
                    }
                    rest = &payload[j + if payload[j..].starts_with(b"\x1b\\") {
                        2
                    } else {
                        1
                    }..];
                    continue;
                } else if payload.len() < 131072 {
                    self.pending.extend(rest);
                    return out;
                }
            }
            out.push(27);
            rest = &rest[1..];
        }
        out.extend(rest);
        out
    }
}
