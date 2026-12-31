use crate::pty::Target;
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub group: String,
    #[serde(flatten)]
    pub target: Target,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickCommand {
    pub id: String,
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub script: bool,
    #[serde(default = "enabled")]
    pub send_enter: bool,
    #[serde(default = "default_group")]
    pub group: String,
}

fn enabled() -> bool {
    true
}
fn default_group() -> String {
    "default".into()
}

#[derive(Clone, Copy, Default, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Language {
    #[default]
    #[serde(rename = "system")]
    System,
    #[serde(rename = "zh-CN")]
    Chinese,
    #[serde(rename = "en")]
    English,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    pub id: String,
    pub pattern: String,
    pub color: String,
    pub regex: bool,
    pub case_sensitive: bool,
    pub enabled: bool,
}
impl Rule {
    pub fn compile(&self) -> Result<regex::Regex, regex::Error> {
        let pattern = if self.regex {
            self.pattern.clone()
        } else {
            regex::escape(&self.pattern)
        };
        regex::RegexBuilder::new(&pattern)
            .case_insensitive(!self.case_sensitive)
            .size_limit(1024 * 1024)
            .build()
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub keyword_rules: Vec<Rule>,
    pub terminal_theme: String,
    pub theme_overrides: std::collections::BTreeMap<String, crate::themes::Colors>,
    pub custom_themes: Vec<crate::themes::Custom>,
    pub wallpaper_path: String,
    pub wallpaper_opacity: u8,
    pub zmodem_upload_directory: String,
    pub zmodem_download_directory: String,
    pub font_family: String,
    pub font_size: u16,
    pub scrollback_lines: usize,
    pub local_history_enabled: bool,
    pub local_history_limit: usize,
    pub ui_language: Language,
    pub menu_bar_visible: bool,
    pub sidebar_width: u16,
    pub recent_local_directories: Vec<String>,
    pub favorite_local_directories: Vec<String>,
    pub command_window_visible: bool,
    #[serde(deserialize_with = "read_command_height")]
    pub command_window_height: u16,
    pub quick_commands_visible: bool,
    pub copy_on_select: bool,
    pub quick_commands: Vec<QuickCommand>,
    pub quick_command_groups: Vec<String>,
    pub agent_enabled: bool,
    pub agent_config_format: String,
    pub logging_enabled: bool,
    pub script_interval: u64,
    pub automation_last_script: String,
    pub sidebar_collapsed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub split_layout: Option<serde_json::Value>,
    pub script_files: Vec<PathBuf>,
    pub script_log: Option<PathBuf>,
    pub python: PathBuf,
    pub log_directory: PathBuf,
    pub log_print_empty_lines: bool,
    pub log_daily_rotation: bool,
}

impl Settings {
    pub fn resolve_script(&self, name: &str) -> Option<PathBuf> {
        let path = Path::new(name);
        if path.is_absolute() {
            return Some(path.to_owned());
        }
        let file = path.file_name()?.to_str()?;
        if file != name {
            return None;
        }
        let mut found = self.script_files.iter().filter(|p| {
            p.is_absolute()
                && p.file_name()
                    .and_then(|s| s.to_str())
                    .is_some_and(|s| s.eq_ignore_ascii_case(file))
                && p.is_file()
        });
        let first = found.next()?;
        found.next().is_none().then(|| first.clone())
    }
    pub fn reorder_quick(&mut self, source: &str, target: Option<(&str, bool)>) -> bool {
        let items = &mut self.quick_commands;
        let Some(from) = items.iter().position(|q| q.id == source) else {
            return false;
        };
        let slots: Vec<_> = items
            .iter()
            .enumerate()
            .filter_map(|(i, q)| (q.group == items[from].group).then_some(i))
            .collect();
        let start = slots.iter().position(|i| *i == from).unwrap();
        let insertion = match target {
            Some((id, after)) => {
                let Some(pos) = slots.iter().position(|&i| items[i].id == id) else {
                    return false;
                };
                pos + usize::from(after)
            }
            None => slots.len(),
        };
        let end = insertion - usize::from(insertion > start);
        if start == end {
            return false;
        }
        let mut prev = from;
        for step in 1..=start.abs_diff(end) {
            let slot = slots[if start < end {
                start + step
            } else {
                start - step
            }];
            items.swap(prev, slot);
            prev = slot;
        }
        true
    }
    pub fn groups(&self) -> Vec<String> {
        let mut groups = vec![default_group()];
        for name in self
            .quick_command_groups
            .iter()
            .chain(self.quick_commands.iter().map(|q| &q.group))
        {
            if !groups.contains(name) && !name.is_empty() {
                groups.push(name.clone())
            }
        }
        groups
    }
    pub fn add_group(&mut self, name: &str) -> Result<(), &'static str> {
        let name = name.trim();
        let mut groups = self.groups();
        if name.is_empty() || name.chars().count() > 40 {
            return Err("分组名称应为 1 至 40 个字符");
        }
        if groups.contains(&name.to_string()) {
            return Err("该分组已存在");
        }
        if groups.len() >= 20 {
            return Err("最多支持 20 个分组");
        }
        groups.push(name.to_string());
        self.quick_command_groups = groups;
        Ok(())
    }
    pub fn delete_group(&mut self, name: &str) {
        if name == "default" {
            return;
        }
        self.quick_command_groups = self.groups().into_iter().filter(|g| g != name).collect();
        for q in &mut self.quick_commands {
            if q.group == name {
                q.group = default_group();
            }
        }
    }
}
#[test]
fn quick_reordering_preserves_other_groups() {
    let mut s = Settings::default();
    for (id, group) in [
        ("A", "default"),
        ("X", "other"),
        ("B", "default"),
        ("C", "default"),
    ] {
        s.quick_commands.push(QuickCommand {
            script: false,
            id: id.into(),
            name: id.into(),
            command: id.into(),
            group: group.into(),
            send_enter: false,
        });
    }
    assert!(!s.reorder_quick("A", Some(("X", true))));
    assert!(s.reorder_quick("A", Some(("C", true))));
    assert_eq!(
        s.quick_commands
            .iter()
            .map(|q| q.id.as_str())
            .collect::<Vec<_>>(),
        ["B", "X", "C", "A"]
    );
    assert!(s.reorder_quick("A", Some(("B", false))));
    assert_eq!(s.quick_commands[0].id, "A");
    assert!(s.reorder_quick("A", Some(("C", false))));
    assert_eq!(s.quick_commands[2].id, "A");
    assert!(s.reorder_quick("A", None));
    assert_eq!(s.quick_commands[3].id, "A");
    assert!(s.reorder_quick("A", Some(("B", true))));
    assert_eq!(s.quick_commands[2].id, "A");
    assert_eq!(s.quick_commands[1].id, "X");
    assert!(!s.reorder_quick("A", Some(("A", false))));
}
#[test]
fn group_roundtrip_and_removal() {
    let mut s = Settings::default();
    s.add_group(" 空组 ").unwrap();
    assert!(s.add_group("空组").is_err());
    let mut s: Settings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
    assert_eq!(s.groups(), ["default", "空组"]);
    s.quick_commands.push(QuickCommand {
        script: false,
        id: "id".into(),
        name: "test".into(),
        command: "echo ok".into(),
        group: "legacy".into(),
        send_enter: true,
    });
    assert_eq!(s.groups().len(), 3);
    s.delete_group("legacy");
    assert_eq!(s.quick_commands[0].group, "default");
    assert_eq!(s.quick_commands[0].command, "echo ok");
    for i in 0..18 {
        s.add_group(&i.to_string()).unwrap()
    }
    assert!(s.add_group("21").is_err());
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            keyword_rules: [
                (r"\b(ERROR|FAIL|FAILED|FATAL)\b", "#ff6b7a"),
                (r"\b(WARN|WARNING)\b", "#e8c982"),
                (r"\b(SUCCESS|PASS|OK)\b", "#6ed6a5"),
            ]
            .into_iter()
            .map(|(pattern, color)| Rule {
                id: uuid::Uuid::new_v4().to_string(),
                pattern: pattern.into(),
                color: color.into(),
                regex: true,
                case_sensitive: false,
                enabled: true,
            })
            .collect(),
            terminal_theme: "sublimeClassic".into(),
            theme_overrides: Default::default(),
            custom_themes: vec![],
            wallpaper_path: String::new(),
            wallpaper_opacity: 25,
            zmodem_upload_directory: String::new(),
            zmodem_download_directory: String::new(),
            font_family: "Courier New, monospace".into(),
            font_size: 17,
            scrollback_lines: crate::terminal::HISTORY_LINES,
            local_history_enabled: true,
            local_history_limit: 10000,
            ui_language: Language::default(),
            menu_bar_visible: true,
            sidebar_width: 260,
            recent_local_directories: vec![],
            favorite_local_directories: vec![],
            command_window_visible: true,
            command_window_height: 64,
            quick_commands_visible: true,
            copy_on_select: true,
            quick_commands: Vec::new(),
            quick_command_groups: vec![default_group()],
            agent_enabled: false,
            agent_config_format: "codex".into(),
            logging_enabled: false,
            script_interval: 100,
            automation_last_script: String::new(),
            sidebar_collapsed: false,
            split_layout: None,
            script_files: vec![],
            script_log: None,
            python: PathBuf::new(),
            log_directory: PathBuf::new(),
            log_print_empty_lines: true,
            log_daily_rotation: true,
        }
    }
}

pub fn command_rows(height: u16) -> usize {
    1 + usize::from((height.clamp(36, 480) - 36) / 22)
}

fn read_command_height<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u16, D::Error> {
    Ok(u16::deserialize(deserializer)?.clamp(36, 480))
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Config {
    #[serde(default = "version")]
    pub version: u8,
    #[serde(default)]
    pub profiles: Vec<Profile>,
    #[serde(default, rename = "sessionGroups")]
    pub session_groups: Vec<String>,
    #[serde(default)]
    pub settings: Settings,
}

fn version() -> u8 {
    1
}

impl Default for Config {
    fn default() -> Self {
        Self {
            version: version(),
            profiles: Vec::new(),
            session_groups: Vec::new(),
            settings: Settings::default(),
        }
    }
}

impl Config {
    pub fn profile_groups(&self) -> Vec<String> {
        let mut groups = self.session_groups.clone();
        groups.extend(
            self.profiles
                .iter()
                .map(|p| p.group.clone())
                .filter(|g| !g.is_empty()),
        );
        groups.sort();
        groups.dedup();
        groups
    }
    pub fn add_profile_group(&mut self, name: &str) -> Result<(), &'static str> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 60 || name.chars().any(char::is_control) {
            return Err("请输入 1 到 60 个字符的分组名称");
        }
        if name == "默认分组"
            || name.eq_ignore_ascii_case("Default group")
            || self
                .profile_groups()
                .iter()
                .any(|g| g.eq_ignore_ascii_case(name))
        {
            return Err("分组已存在");
        }
        self.session_groups.push(name.to_string());
        Ok(())
    }
    fn read(path: &Path, portable: bool) -> io::Result<Self> {
        use std::io::Read;
        let mut bytes = Vec::new();
        if portable {
            const LIMIT: u64 = 5 * 1024 * 1024;
            fs::File::open(path)?
                .take(LIMIT + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 > LIMIT {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    crate::locale::tr("配置文件过大，最多支持 5 MB").to_owned(),
                ));
            }
        } else {
            bytes = fs::read(path)?;
        }
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        let mut raw: serde_json::Value = serde_json::from_slice(bytes)?;
        if portable {
            if raw["format"] != "shellxu-config"
                || raw["version"] != 1
                || !raw["profiles"].is_array()
                || !raw["settings"].is_object()
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    crate::locale::tr("无效的 ShellXu 配置文件").to_owned(),
                ));
            }
            let settings = &mut raw["settings"];
            match settings["terminalTheme"].as_str() {
                Some("oneLight" | "light") => settings["terminalTheme"] = "githubLight".into(),
                Some(
                    "shellxu" | "shellhub" | "dracula" | "oneDark" | "nord" | "gruvboxDark"
                    | "tokyoNight",
                ) => settings["terminalTheme"] = "oneMonokai".into(),
                _ => {}
            }
            if settings["agentConfigFormat"] == "fields" {
                settings["agentConfigFormat"] = "codex".into();
            }

            if settings["fontFamily"] == "SimHei, NSimSun, monospace" {
                settings["fontFamily"] = "Courier New, monospace".into();
            }
            if let Some(profiles) = raw.get_mut("profiles").and_then(|p| p.as_array_mut()) {
                for profile in profiles {
                    if profile["kind"] == "ssh" && profile["auth"] == "password" {
                        profile["privateKeyPath"] = "".into();
                    }
                }
            }
            let settings = &mut raw["settings"];
            if settings["automationCommandIntervalMs"].is_number() {
                settings["scriptInterval"] = settings["automationCommandIntervalMs"].take();
            }
            if settings["automationSaveOutput"].is_boolean() {
                settings["scriptLog"] = if settings["automationSaveOutput"] == true {
                    let dir = settings["automationOutputDirectory"]
                        .as_str()
                        .unwrap_or_default();
                    if dir.is_empty() {
                        serde_json::json!(crate::workspace::data_directory().join("script-logs"))
                    } else {
                        dir.into()
                    }
                } else {
                    serde_json::Value::Null
                };
            }
            if let Some(buttons) = settings
                .get_mut("quickCommands")
                .and_then(serde_json::Value::as_array_mut)
            {
                for button in buttons {
                    if button["action"] == "script" {
                        let script = &button["script"];
                        let name = script["name"].as_str().unwrap_or_default();
                        let ext = match script["language"].as_str() {
                            Some("python") => "py",
                            Some("powershell") => "ps1",
                            _ => {
                                return Err(io::Error::new(
                                    io::ErrorKind::InvalidData,
                                    "Invalid script language",
                                ));
                            }
                        };
                        if name.trim().is_empty() || name.contains(['/', '\\', ':']) {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "Invalid script name",
                            ));
                        }
                        button["command"] = format!("{name}.{ext}").into();
                        button["script"] = true.into();
                    }
                }
            }
        }
        if let Some(profiles) = raw["profiles"].as_array_mut() {
            for p in profiles {
                if p["kind"] == "local" {
                    p["environment"] = serde_json::json!({});
                    if !portable
                        && let Some(encrypted) = p
                            .as_object_mut()
                            .and_then(|p| p.remove("protectedEnvironment"))
                    {
                        let data: Vec<u8> = serde_json::from_value(encrypted)?;
                        p["environment"] =
                            serde_json::from_slice(&crate::credential::environment(&data, false)?)?;
                    }
                }
            }
        }
        let config: Self = serde_json::from_value(raw)?;
        if config.version != version() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unsupported configuration version",
            ));
        }
        if config.profiles.len() > 500 || config.settings.quick_commands.len() > 30 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Too many profiles or quick commands",
            ));
        }
        let mut ids = std::collections::HashSet::new();
        if config
            .profiles
            .iter()
            .any(|profile| profile.name.trim().is_empty() || !ids.insert(&profile.id))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Missing profile name or duplicate ID",
            ));
        }
        Ok(config)
    }

    pub fn load(directory: &Path) -> io::Result<Self> {
        match Self::read(&directory.join("config.json"), false) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            result => result,
        }
    }

    pub fn save(&self, directory: &Path) -> io::Result<()> {
        self.write(&directory.join("config.json"), false)
    }

    #[cfg(test)]
    fn import(&mut self, path: &Path) -> io::Result<()> {
        self.merge(Self::portable(path)?)
    }
    pub fn portable(path: &Path) -> io::Result<Self> {
        Self::read(path, true)
    }
    pub fn merge(&mut self, mut imported: Self) -> io::Result<()> {
        // Only resolve a shortcut against this PC's known scripts. Never run a relative path.
        for q in imported
            .settings
            .quick_commands
            .iter_mut()
            .filter(|q| q.script)
        {
            if let Some(file) = self.settings.resolve_script(&q.command) {
                q.command = file.display().to_string();
            }
        }
        imported.settings.script_files = self.settings.script_files.clone();
        let last = &imported.settings.automation_last_script;
        if !last.is_empty() {
            let name = if last.to_ascii_lowercase().ends_with(".py") {
                last.clone()
            } else {
                format!("{last}.ps1")
            };
            if let Some(file) = self.settings.resolve_script(&name)
                && let Some(i) = imported
                    .settings
                    .script_files
                    .iter()
                    .position(|p| p == &file)
            {
                imported.settings.script_files[..=i].rotate_right(1);
            }
        }

        let mut profiles = self.profiles.clone();
        for mut profile in imported.profiles {
            if let Target::Ssh { ssh, .. } = &mut profile.target {
                ssh.credential_id = None;
            }
            if let Some(current) = profiles.iter_mut().find(|current| current.id == profile.id) {
                *current = profile;
            } else {
                profiles.push(profile);
            }
        }
        if profiles.len() > 500 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Too many profiles",
            ));
        }
        self.profiles = profiles;
        for name in imported.session_groups {
            let _ = self.add_profile_group(&name);
        }
        let enabled = self.settings.agent_enabled;
        let python = self.settings.python.clone();
        self.settings = imported.settings;
        self.settings.agent_enabled = enabled;
        self.settings.python = python;
        Ok(())
    }

    pub fn export(&self, path: &Path) -> io::Result<()> {
        self.write(path, true)
    }

    fn write(&self, path: &Path, portable: bool) -> io::Result<()> {
        let directory = path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(directory)?;
        let mut value = serde_json::to_value(self)?;
        if portable {
            value["settings"]["agentEnabled"] = serde_json::json!(false);
            value["settings"]["python"] = serde_json::json!("");
            value["settings"]["scriptFiles"] = serde_json::json!([]);
            let settings = &mut value["settings"];
            settings["automationCommandIntervalMs"] = self.settings.script_interval.into();
            settings["automationSaveOutput"] = self.settings.script_log.is_some().into();
            settings["automationOutputDirectory"] =
                serde_json::json!(self.settings.script_log.as_deref().unwrap_or(Path::new("")));
            if let Some(buttons) = settings["quickCommands"].as_array_mut() {
                for button in buttons {
                    if button["script"] == true {
                        let path = Path::new(button["command"].as_str().unwrap_or_default());
                        let language = if path
                            .extension()
                            .is_some_and(|e| e.eq_ignore_ascii_case("py"))
                        {
                            "python"
                        } else {
                            "powershell"
                        };
                        button["script"] = serde_json::json!({"name":path.file_stem().unwrap_or_default().to_string_lossy(),"language":language});
                        button["action"] = "script".into();
                        button.as_object_mut().unwrap().remove("command");
                    } else {
                        button.as_object_mut().unwrap().remove("script");
                    }
                }
            }
        }
        for p in value["profiles"]
            .as_array_mut()
            .expect("serialized profiles")
        {
            if p["kind"] == "local" {
                if !portable && p["environment"].as_object().is_some_and(|e| !e.is_empty()) {
                    p["protectedEnvironment"] =
                        serde_json::to_value(crate::credential::environment(
                            &serde_json::to_vec(&p["environment"])?,
                            true,
                        )?)?;
                }
                p["environment"] = serde_json::json!({});
            }
        }
        if portable {
            value["format"] = "shellxu-config".into();
            for profile in value["profiles"]
                .as_array_mut()
                .expect("serialized profiles")
            {
                if profile["kind"] == "ssh" {
                    profile.as_object_mut().unwrap().remove("credentialId");
                    profile["auth"] = if profile["privateKeyPath"]
                        .as_str()
                        .is_some_and(|text| !text.is_empty())
                    {
                        "key"
                    } else {
                        "password"
                    }
                    .into();
                }
            }
        }
        let temp = tempfile::NamedTempFile::new_in(directory)?;
        serde_json::to_writer_pretty(temp.as_file(), &value)?;
        temp.as_file().sync_all()?;
        temp.persist(path).map_err(|error| error.error)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn master_portable_roundtrip() {
        let temp = tempfile::tempdir().unwrap();
        let fixture=std::env::var_os("SHELLXU_MASTER_FIXTURE").map(PathBuf::from).unwrap_or_else(||{
let file=temp.path().join("portable.json");
fs::write(&file,r#"{"version":1,"format":"shellxu-config","profiles":[{"id":"a","kind":"serial","path":"COM3","name":"Board","baudRate":1500000},{"id":"b","kind":"local","shell":"cmd","name":"Local"},{"id":"c","kind":"ssh","name":"Linux","auth":"password","host":"test","username":"test","port":22}],"settings":{"quickCommands":[{"id":"1","name":"cmd","command":"echo ok"},{"id":"2","name":"py","action":"script","script":{"name":"串口测试","language":"python"}},{"id":"3","name":"ps","action":"script","script":{"name":"probe","language":"powershell"}}],"automationCommandIntervalMs":237,"automationSaveOutput":true,"logPrintEmptyLines":false,"customThemes":[{"id":"theme","name":"test","base":"sublimeClassic","colors":{"terminal":{},"ui":{}}}]}}"#).unwrap();
file
});
        let path = fixture.as_path();
        let mut c = Config::default();
        c.import(path).unwrap();
        assert_eq!(c.profiles.len(), 3);
        assert_eq!(c.settings.script_interval, 237);
        assert!(c.settings.quick_commands[1].script);
        assert_eq!(c.settings.quick_commands[1].command, "串口测试.py");
        assert_eq!(c.settings.quick_commands[2].command, "probe.ps1");
        assert_eq!(c.settings.custom_themes.len(), 1);
        assert!(!c.settings.log_print_empty_lines);
        assert!(c.settings.script_log.is_some());
        c.export(&path.with_extension("gpui.json")).unwrap();
    }
    #[test]
    fn duplicate_script_names_and_old_settings() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("demo.py");
        let b = root.path().join("other/demo.py");
        fs::create_dir(b.parent().unwrap()).unwrap();
        for f in [&a, &b] {
            fs::write(f, "pass").unwrap();
        }
        let mut c = Config::default();
        c.settings.script_files = vec![a.clone(), b.clone()];
        assert!(c.settings.resolve_script("demo.py").is_none());
        assert!(c.settings.resolve_script("../demo.py").is_none());
        c.settings.script_files.pop();
        assert_eq!(c.settings.resolve_script("DEMO.PY"), Some(a.clone()));
        let file = root.path().join("old.json");
        fs::write(&file,serde_json::to_vec(&serde_json::json!({"version":1,"format":"shellxu-config","profiles":[],"settings":{"terminalTheme":"oneLight","scriptInterval":153,"quickCommands":[{"id":"a","name":"demo","command":a,"script":true}]}})).unwrap()).unwrap();
        c.import(&file).unwrap();
        assert_eq!(c.settings.script_interval, 153);
        assert_eq!(c.settings.terminal_theme, "githubLight");
        assert_eq!(
            c.settings.quick_commands[0].command,
            a.display().to_string()
        );
    }
    #[test]
    fn portable_script_mapping_and_limits() {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("demo.py");
        fs::write(&script, "pass").unwrap();
        let file = root.path().join("portable.json");
        let mut c = Config::default();
        c.settings.script_interval = 456;
        c.settings.script_log = Some(root.path().join("logs"));
        c.settings.quick_commands.push(QuickCommand {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Demo".into(),
            group: "default".into(),
            command: script.display().to_string(),
            script: true,
            send_enter: false,
        });
        c.export(&file).unwrap();
        let raw: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        assert_eq!(
            raw["settings"]["quickCommands"][0]["script"]["name"],
            "demo"
        );
        assert_eq!(raw["settings"]["automationCommandIntervalMs"], 456);
        let mut target = Config::default();
        target.settings.script_files.push(script.clone());
        target.import(&file).unwrap();
        assert_eq!(target.settings.script_log, c.settings.script_log);
        assert_eq!(
            target.settings.quick_commands[0].command,
            script.display().to_string()
        );
        fs::write(&file, "{}").unwrap();
        assert!(target.import(&file).is_err());
        fs::File::create(&file).unwrap().set_len(5242881).unwrap();
        assert!(target.import(&file).is_err());
    }
    #[test]
    fn appearance_preferences_survive_restart_and_portable_export() {
        let root = tempfile::tempdir().unwrap();
        let mut config = Config::default();
        config.settings.font_family = "Consolas, monospace".into();
        config.settings.font_size = 22;
        config.settings.scrollback_lines = 0;
        config.save(root.path()).unwrap();
        let reopened = Config::load(root.path()).unwrap();
        assert_eq!(reopened.settings.font_family, "Consolas, monospace");
        assert_eq!(reopened.settings.font_size, 22);
        assert_eq!(reopened.settings.scrollback_lines, 0);
        let file = root.path().join("portable.json");
        reopened.export(&file).unwrap();
        let mut imported = Config::default();
        imported.import(&file).unwrap();
        assert_eq!(imported.settings.font_size, 22);
        assert_eq!(imported.settings.scrollback_lines, 0);
    }

    #[test]
    fn empty_session_groups_survive_restart_and_import() {
        let tmp = tempfile::tempdir().unwrap();
        let mut config = Config::default();
        config.add_profile_group("  设备测试  ").unwrap();
        assert!(config.add_profile_group("设备测试").is_err());
        assert!(config.add_profile_group("默认分组").is_err());
        assert!(config.add_profile_group(" ").is_err());
        config.save(tmp.path()).unwrap();
        let cfg = Config::load(tmp.path()).unwrap();
        assert_eq!(cfg.profile_groups(), vec!["设备测试"]);
        let path = tmp.path().join("export.json");
        cfg.export(&path).unwrap();
        let mut merged = Config::default();
        merged.add_profile_group("A").unwrap();
        merged.import(&path).unwrap();
        merged.import(&path).unwrap();
        assert_eq!(merged.profile_groups(), vec!["A", "设备测试"]);
    }
    #[test]
    fn command_panel_defaults_to_two_rows_and_keeps_the_saved_height() {
        let root = tempfile::tempdir().unwrap();
        let mut config = Config::load(root.path()).unwrap();
        assert_eq!(command_rows(config.settings.command_window_height), 2);
        config.settings.command_window_height = 36;
        config.save(root.path()).unwrap();
        let reopened = Config::load(root.path()).unwrap();
        assert_eq!(reopened.settings.command_window_height, 36);
        assert_eq!(command_rows(reopened.settings.command_window_height), 1);
    }

    #[test]
    fn local_environment_is_protected_and_excluded_from_exports() {
        let root = tempfile::tempdir().unwrap();
        let mut config = Config::default();
        config.profiles.push(serde_json::from_str(r#"{"id":"local","name":"local","kind":"local","shell":"cmd","environment":{"PROBE":"sensitive-test"}}"#).unwrap());
        config.save(root.path()).unwrap();
        let restored = Config::load(root.path()).unwrap();
        let Target::Local { local, .. } = &restored.profiles[0].target else {
            panic!()
        };
        assert_eq!(local.environment["PROBE"], "sensitive-test");
        assert!(
            !fs::read_to_string(root.path().join("config.json"))
                .unwrap()
                .contains("sensitive-test")
        );
        let path = root.path().join("export.json");
        restored.export(&path).unwrap();
        let text = fs::read_to_string(path).unwrap();
        assert!(!text.contains("protectedEnvironment") && !text.contains("sensitive-test"));
    }

    #[test]
    fn portable_import_merges_profiles_and_excludes_credentials() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("import.json");
        fs::write(&source, r#"{"format":"shellxu-config","version":1,"profiles":[{"id":"test-1","name":"Host","kind":"ssh","host":"test.local","port":22,"username":"test","auth":"password","password":"not-a-real-secret"}],"settings":{"uiLanguage":"en","logDailyRotation":false}}"#).unwrap();
        let mut config = Config::load(root.path()).unwrap();
        config.import(&source).unwrap();
        config.import(&source).unwrap();
        assert_eq!(config.profiles.len(), 1);
        assert_eq!(config.settings.ui_language, Language::English);
        assert!(!config.settings.log_daily_rotation);
        config.save(root.path()).unwrap();
        let output = root.path().join("export.json");
        config.export(&output).unwrap();
        let exported = fs::read_to_string(output).unwrap();
        assert!(!exported.contains("not-a-real-secret"));
        assert!(exported.contains("shellxu-config"));
        assert_eq!(Config::load(root.path()).unwrap().profiles.len(), 1);
    }
}
