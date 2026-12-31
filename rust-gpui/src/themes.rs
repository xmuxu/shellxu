pub const BUILTINS: &str = r##"[
  {
    "id": "githubLight",
    "name": "GitHub Light",
    "terminal": {
      "background": "#ffffff",
      "foreground": "#21262b",
      "black": "#24292f",
      "red": "#94230c",
      "green": "#105b26",
      "yellow": "#6f5623",
      "blue": "#054aa0",
      "magenta": "#784acd",
      "cyan": "#10626b",
      "white": "#21262b",
      "brightBlack": "#505862",
      "brightRed": "#841f0c",
      "brightGreen": "#0d4e21",
      "brightYellow": "#634c1f",
      "brightBlue": "#044189",
      "brightMagenta": "#673db2",
      "brightCyan": "#0d575f",
      "brightWhite": "#21262b",
      "selectionBackground": "#cce0f5",
      "selectionForeground": "#21262b",
      "cursor": "#0969da",
      "cursorAccent": "#ffffff"
    },
    "ui": {
      "bg": "#ffffff",
      "panel": "#f6f8fa",
      "raised": "#ffffff",
      "header": "#f6f8fa",
      "border": "#d0d7de",
      "text": "#1f2328",
      "muted": "#424a53",
      "input": "#ffffff",
      "accent": "#0969da",
      "menu": "#1f2328",
      "error": "#a12c39",
      "buttonText": "#ffffff"
    }
  },
  {
    "id": "solarizedLight",
    "name": "Solarized Light",
    "terminal": {
      "background": "#fdf6e3",
      "foreground": "#51656c",
      "black": "#073642",
      "red": "#a5231c",
      "green": "#516200",
      "yellow": "#765800",
      "blue": "#155984",
      "magenta": "#9a2b5f",
      "cyan": "#076e66",
      "white": "#51656c",
      "brightBlack": "#51656c",
      "brightRed": "#961f19",
      "brightGreen": "#4b5c00",
      "brightYellow": "#6d5100",
      "brightBlue": "#12537b",
      "brightMagenta": "#8c2656",
      "brightCyan": "#076860",
      "brightWhite": "#51656c",
      "selectionBackground": "#d8e4db",
      "selectionForeground": "#51656c",
      "cursor": "#657b83",
      "cursorAccent": "#fdf6e3"
    },
    "ui": {
      "bg": "#fdf6e3",
      "panel": "#eee8d5",
      "raised": "#fffcf2",
      "header": "#eee8d5",
      "border": "#c5bda8",
      "text": "#26383d",
      "muted": "#45575b",
      "input": "#fffdf5",
      "accent": "#187568",
      "menu": "#26383d",
      "error": "#a12c39",
      "buttonText": "#ffffff"
    }
  },
  {
    "id": "mint",
    "name": "淡绿护眼",
    "terminal": {
      "background": "#dce8d8",
      "foreground": "#233129",
      "black": "#26352d",
      "red": "#942929",
      "green": "#325721",
      "yellow": "#6d4d00",
      "blue": "#21567a",
      "magenta": "#77386c",
      "cyan": "#125e55",
      "white": "#233129",
      "brightBlack": "#4c5a51",
      "brightRed": "#852323",
      "brightGreen": "#2d501d",
      "brightYellow": "#614500",
      "brightBlue": "#1d4d6d",
      "brightMagenta": "#6b3262",
      "brightCyan": "#11544c",
      "brightWhite": "#233129",
      "selectionBackground": "#c7ddca",
      "selectionForeground": "#233129",
      "cursor": "#3b7558",
      "cursorAccent": "#dce8d8"
    },
    "ui": {
      "bg": "#dce8d8",
      "panel": "#cfdecc",
      "raised": "#e7efe3",
      "header": "#cfdecc",
      "border": "#9fb59f",
      "text": "#26352d",
      "muted": "#405148",
      "input": "#e7efe3",
      "accent": "#2f6248",
      "menu": "#26352d",
      "error": "#a12c39",
      "buttonText": "#ffffff"
    }
  },
  {
    "id": "gray",
    "name": "中性灰",
    "terminal": {
      "background": "#808080",
      "foreground": "#080808",
      "black": "#080808",
      "red": "#700000",
      "green": "#004000",
      "yellow": "#403000",
      "blue": "#000099",
      "magenta": "#600060",
      "cyan": "#003a3a",
      "white": "#101010",
      "brightBlack": "#171717",
      "brightRed": "#700000",
      "brightGreen": "#004000",
      "brightYellow": "#403000",
      "brightBlue": "#000099",
      "brightMagenta": "#600060",
      "brightCyan": "#003a3a",
      "brightWhite": "#121212",
      "selectionBackground": "#b6ccd8",
      "selectionForeground": "#080808",
      "cursor": "#080808",
      "cursorAccent": "#d0d0d0"
    },
    "ui": {
      "bg": "#808080",
      "panel": "#999999",
      "raised": "#a6a6a6",
      "header": "#919191",
      "border": "#484848",
      "text": "#080808",
      "muted": "#171717",
      "input": "#b5b5b5",
      "accent": "#001828",
      "menu": "#080808",
      "error": "#45000b",
      "buttonText": "#ffffff"
    }
  },
  {
    "id": "oneMonokai",
    "name": "One Monokai",
    "terminal": {
      "background": "#282c34",
      "foreground": "#c6c9ce",
      "black": "#282c34",
      "red": "#eb597d",
      "green": "#9bca6d",
      "yellow": "#ebc75e",
      "blue": "#6ecad5",
      "magenta": "#9d90df",
      "cyan": "#6ecad5",
      "white": "#c6c9ce",
      "brightBlack": "#696e7c",
      "brightRed": "#eb7187",
      "brightGreen": "#aad580",
      "brightYellow": "#ebcf7f",
      "brightBlue": "#81d3dc",
      "brightMagenta": "#afa4e3",
      "brightCyan": "#81d3dc",
      "brightWhite": "#ebebeb",
      "selectionBackground": "#414957",
      "selectionForeground": "#c6c9ce",
      "cursor": "#98c379",
      "cursorAccent": "#282c34"
    },
    "ui": {
      "bg": "#282c34",
      "panel": "#22262d",
      "raised": "#343a46",
      "header": "#20242b",
      "border": "#454c59",
      "text": "#d7dae0",
      "muted": "#aeb5c2",
      "input": "#20242b",
      "accent": "#a9dc76",
      "menu": "#d7dae0",
      "error": "#f28b82",
      "buttonText": "#101b16"
    }
  },
  {
    "id": "monokaiPro",
    "name": "Monokai Pro",
    "terminal": {
      "background": "#2d2a2e",
      "foreground": "#fcfcfa",
      "black": "#2d2a2e",
      "red": "#ff6188",
      "green": "#a9dc76",
      "yellow": "#ffd866",
      "blue": "#fc9867",
      "magenta": "#ab9df2",
      "cyan": "#78dce8",
      "white": "#fcfcfa",
      "brightBlack": "#969296",
      "brightRed": "#ff6188",
      "brightGreen": "#a9dc76",
      "brightYellow": "#ffd866",
      "brightBlue": "#fc9867",
      "brightMagenta": "#ab9df2",
      "brightCyan": "#78dce8",
      "brightWhite": "#fcfcfa",
      "selectionBackground": "#5b595c",
      "selectionForeground": "#fcfcfa",
      "cursor": "#c1c0c0",
      "cursorAccent": "#2d2a2e"
    },
    "ui": {
      "bg": "#2d2a2e",
      "panel": "#252326",
      "raised": "#403e41",
      "header": "#242225",
      "border": "#514e52",
      "text": "#fcfcfa",
      "muted": "#c5c3c6",
      "input": "#242225",
      "accent": "#ffd866",
      "menu": "#fcfcfa",
      "error": "#f28b82",
      "buttonText": "#101b16"
    }
  },
  {
    "id": "sublimeClassic",
    "name": "Sublime Classic",
    "terminal": {
      "background": "#272822",
      "foreground": "#fdfff1",
      "black": "#272822",
      "red": "#f92672",
      "green": "#a6e22e",
      "yellow": "#e6db74",
      "blue": "#fd971f",
      "magenta": "#ae81ff",
      "cyan": "#66d9ef",
      "white": "#fdfff1",
      "brightBlack": "#939084",
      "brightRed": "#f92672",
      "brightGreen": "#a6e22e",
      "brightYellow": "#e6db74",
      "brightBlue": "#fd971f",
      "brightMagenta": "#ae81ff",
      "brightCyan": "#66d9ef",
      "brightWhite": "#fdfff1",
      "selectionBackground": "#57584f",
      "selectionForeground": "#fdfff1",
      "cursor": "#c0c1b5",
      "cursorAccent": "#272822"
    },
    "ui": {
      "bg": "#272822",
      "panel": "#22231e",
      "raised": "#34352d",
      "header": "#1f201b",
      "border": "#55564b",
      "text": "#fdfff1",
      "muted": "#c7c9bb",
      "input": "#1f201b",
      "accent": "#a6e22e",
      "menu": "#fdfff1",
      "error": "#f28b82",
      "buttonText": "#101b16"
    }
  },
  {
    "id": "solarizedDark",
    "name": "Solarized Dark",
    "terminal": {
      "background": "#002b36",
      "foreground": "#79888a",
      "black": "#073642",
      "red": "#ca2e2b",
      "green": "#7a8d00",
      "yellow": "#a77e00",
      "blue": "#2380c1",
      "magenta": "#c23278",
      "cyan": "#27948c",
      "white": "#dbd5c4",
      "brightBlack": "#51656c",
      "brightRed": "#bb4514",
      "brightGreen": "#51656c",
      "brightYellow": "#5d7179",
      "brightBlue": "#79888a",
      "brightMagenta": "#6368b4",
      "brightCyan": "#879494",
      "brightWhite": "#e9e2d1",
      "selectionBackground": "#073642",
      "selectionForeground": "#79888a",
      "cursor": "#93a1a1",
      "cursorAccent": "#002b36"
    },
    "ui": {
      "bg": "#002b36",
      "panel": "#073642",
      "raised": "#0b424f",
      "header": "#00252e",
      "border": "#24505a",
      "text": "#93a1a1",
      "muted": "#a4b8b8",
      "input": "#00252e",
      "accent": "#2aa198",
      "menu": "#93a1a1",
      "error": "#f28b82",
      "buttonText": "#101b16"
    }
  },
  {
    "id": "sublimeSpectrum",
    "name": "Sublime Spectrum",
    "terminal": {
      "background": "#222222",
      "foreground": "#f7f1ff",
      "black": "#222222",
      "red": "#fc618d",
      "green": "#7bd88f",
      "yellow": "#fce566",
      "blue": "#fd9353",
      "magenta": "#948ae3",
      "cyan": "#5ad4e6",
      "white": "#f7f1ff",
      "brightBlack": "#8f8a93",
      "brightRed": "#fc618d",
      "brightGreen": "#7bd88f",
      "brightYellow": "#fce566",
      "brightBlue": "#fd9353",
      "brightMagenta": "#948ae3",
      "brightCyan": "#5ad4e6",
      "brightWhite": "#f7f1ff",
      "selectionBackground": "#525053",
      "selectionForeground": "#f7f1ff",
      "cursor": "#bab6c0",
      "cursorAccent": "#222222"
    },
    "ui": {
      "bg": "#222222",
      "panel": "#292929",
      "raised": "#333234",
      "header": "#1d1d1d",
      "border": "#555158",
      "text": "#f7f1ff",
      "muted": "#c3bbc8",
      "input": "#191919",
      "accent": "#7bd88f",
      "menu": "#f7f1ff",
      "error": "#f28b82",
      "buttonText": "#101b16"
    }
  },
  {
    "id": "crtClassic",
    "name": "经典灰",
    "terminal": {
      "background": "#1e1f1a",
      "foreground": "#839396",
      "black": "#1e1f1a",
      "red": "#ef6b65",
      "green": "#559650",
      "yellow": "#a0a000",
      "blue": "#0099dd",
      "magenta": "#ce62ce",
      "cyan": "#509a98",
      "white": "#839396",
      "brightBlack": "#8c8c8c",
      "brightRed": "#ff5f56",
      "brightGreen": "#5d9d58",
      "brightYellow": "#ffff00",
      "brightBlue": "#d39351",
      "brightMagenta": "#ff00ff",
      "brightCyan": "#5eaaa6",
      "brightWhite": "#ffffff",
      "selectionBackground": "#49524a",
      "selectionForeground": "#ffffff",
      "cursor": "#ffffff",
      "cursorAccent": "#1e1f1a"
    },
    "ui": {
      "bg": "#1e1f1a",
      "panel": "#42433f",
      "raised": "#454640",
      "header": "#535353",
      "border": "#777b70",
      "text": "#e6e9e4",
      "muted": "#d2d7cd",
      "input": "#262722",
      "accent": "#ffd18a",
      "menu": "#e6e9e4",
      "error": "#f28b82",
      "buttonText": "#101b16"
    }
  }
]"##;
use crate::config::Settings;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
#[derive(Clone, Default, Debug, PartialEq, Deserialize, Serialize)]
#[serde(default)]
pub struct Colors {
    pub terminal: BTreeMap<String, String>,
    pub ui: BTreeMap<String, String>,
}
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Custom {
    pub id: String,
    pub name: String,
    pub base: String,
    pub colors: Colors,
}
#[derive(Deserialize)]
pub struct Theme {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub colors: Colors,
}
pub fn builtins() -> &'static [Theme] {
    static DATA: std::sync::OnceLock<Vec<Theme>> = std::sync::OnceLock::new();
    DATA.get_or_init(|| serde_json::from_str(BUILTINS).unwrap())
}
pub fn parse(hex: &str) -> Option<u32> {
    let s = hex.strip_prefix('#')?;
    if s.len() != 6 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    u32::from_str_radix(s, 16).ok()
}
pub fn parse_rgb(s: &str) -> Option<u32> {
    let mut parts = s.split(',').map(str::trim);
    let mut value = 0;
    for _ in 0..3 {
        let p = parts.next()?;
        if p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        value = (value << 8) | u32::from(p.parse::<u8>().ok()?);
    }
    parts.next().is_none().then_some(value)
}
pub fn rgb_text(n: u32) -> String {
    let [_, r, g, b] = n.to_be_bytes();
    format!("{r}, {g}, {b}")
}
#[test]
fn color_entry() {
    for n in [0, 1, 0x00ffff, 0xffffff, 0x123456] {
        assert_eq!(parse_rgb(&rgb_text(n)), Some(n));
        assert_eq!(parse(&format!("#{n:06X}")), Some(n));
    }
    assert_eq!(parse_rgb(" 0, 123 ,255 "), Some(0x007bff));
    for s in [
        "256,1,0", "1,-2,3", "1,2", "1,2,3,4", "1,,3", "+1,2,3", "1,2,0000",
    ] {
        assert_eq!(parse_rgb(s), None);
    }
    for s in ["#+00000", "#12ff", "abcdef", "#ffzzff"] {
        assert_eq!(parse(s), None);
    }
}
impl Settings {
    pub fn appearance(&self) -> Colors {
        let custom = self
            .custom_themes
            .iter()
            .find(|t| t.id == self.terminal_theme);
        let id = custom.map_or(&self.terminal_theme, |t| &t.base);
        let theme = builtins().iter().find(|t| &t.id == id).unwrap_or_else(|| {
            builtins()
                .iter()
                .find(|t| t.id == "sublimeClassic")
                .unwrap()
        });
        let mut result = theme.colors.clone();
        if let Some(c) = custom
            .map(|t| &t.colors)
            .or_else(|| self.theme_overrides.get(id))
        {
            for (map, overrides) in [(&mut result.ui, &c.ui), (&mut result.terminal, &c.terminal)] {
                for (k, v) in overrides {
                    if parse(v).is_some() {
                        map.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        result
    }
    pub fn edit_colors(&mut self) -> &mut Colors {
        if let Some(c) = self
            .custom_themes
            .iter_mut()
            .find(|t| t.id == self.terminal_theme)
        {
            &mut c.colors
        } else {
            self.theme_overrides
                .entry(self.terminal_theme.clone())
                .or_default()
        }
    }
}
pub fn palette(c: &Colors) -> gpui_xterm::ColorPalette {
    let color = |k: &str| parse(&c.terminal[k]).unwrap().to_be_bytes();
    let mut b = gpui_xterm::ColorPalette::builder();
    let [_, r, g, v] = color("background");
    b = b.background(r, g, v);
    let [_, r, g, v] = color("foreground");
    b = b.foreground(r, g, v);
    let [_, r, g, v] = color("black");
    b = b.black(r, g, v);
    let [_, r, g, v] = color("red");
    b = b.red(r, g, v);
    let [_, r, g, v] = color("green");
    b = b.green(r, g, v);
    let [_, r, g, v] = color("yellow");
    b = b.yellow(r, g, v);
    let [_, r, g, v] = color("blue");
    b = b.blue(r, g, v);
    let [_, r, g, v] = color("magenta");
    b = b.magenta(r, g, v);
    let [_, r, g, v] = color("cyan");
    b = b.cyan(r, g, v);
    let [_, r, g, v] = color("white");
    b = b.white(r, g, v);
    let [_, r, g, v] = color("brightBlack");
    b = b.bright_black(r, g, v);
    let [_, r, g, v] = color("brightRed");
    b = b.bright_red(r, g, v);
    let [_, r, g, v] = color("brightGreen");
    b = b.bright_green(r, g, v);
    let [_, r, g, v] = color("brightYellow");
    b = b.bright_yellow(r, g, v);
    let [_, r, g, v] = color("brightBlue");
    b = b.bright_blue(r, g, v);
    let [_, r, g, v] = color("brightMagenta");
    b = b.bright_magenta(r, g, v);
    let [_, r, g, v] = color("brightCyan");
    b = b.bright_cyan(r, g, v);
    let [_, r, g, v] = color("brightWhite");
    b = b.bright_white(r, g, v);
    let [_, r, g, v] = color("cursor");
    b = b.cursor(r, g, v);
    b.build()
}
#[test]
fn palettes() {
    assert_eq!(builtins().len(), 10);
    for t in builtins() {
        palette(&t.colors);
    }
}

thread_local! {static UI:std::cell::RefCell<BTreeMap<u32,u32>>=Default::default();}
fn luminance(n: u32) -> f64 {
    let linear = |v: u8| {
        let v = v as f64 / 255.;
        if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    };
    let [_, r, g, b] = n.to_be_bytes();
    0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}
pub fn ratio(a: u32, b: u32) -> f64 {
    let a = luminance(a) + 0.05;
    let b = luminance(b) + 0.05;
    a.max(b) / a.min(b)
}
pub(crate) fn readable(ink: u32, surface: u32) -> u32 {
    if ratio(ink, surface) >= 4.5 {
        return ink;
    }
    let end = if ratio(0, surface) > ratio(0xffffff, surface) {
        0
    } else {
        255
    };
    for i in 1..=32 {
        let mixed = u32::from_be_bytes(
            ink.to_be_bytes()
                .map(|v| ((v as u32 * (32 - i) + end * i) / 32) as u8),
        ) & 0xffffff;
        if ratio(mixed, surface) >= 4.5 {
            return mixed;
        }
    }
    unreachable!()
}
// Blend toward a readable accent, stopping once the tab stands out from the strip.
pub(crate) fn selected_tab(strip: u32, accent: u32) -> u32 {
    let target = readable(accent, strip);
    for weight in 1..32 {
        let channel = |shift: u32| {
            let a = (strip >> shift) & 255;
            let b = (target >> shift) & 255;
            (a * (32 - weight) + b * weight) / 32
        };
        let fill = channel(16) << 16 | channel(8) << 8 | channel(0);
        if ratio(fill, strip) >= 2.1 {
            return fill;
        }
    }
    target
}

#[test]
fn ui_contrast() {
    for t in builtins() {
        let s = Settings {
            terminal_theme: t.id.clone(),
            ..Default::default()
        };
        activate(&s);
        let panel = color(0x22231e);
        let button = selected_tab(panel, color(0xa6e22e));
        assert!(ratio(button, panel) >= 2.1, "{}", t.id);
        assert!(ratio(readable(color(0xfdfff1), button), button) >= 4.5);
        let strip = color(0x1f201b);
        let accent = color(0xa6e22e);
        for tint in [accent, strip, 0x808080, 0, 0xffffff] {
            let fill = selected_tab(strip, tint);
            assert!(ratio(strip, fill) >= 2.1, "{}", t.id);
            for label in [color(0xfdfff1), accent, tint] {
                assert!(ratio(readable(label, fill), fill) >= 4.5);
            }
        }
        for ink in [0xfdfff1, 0xc7c9bb, 0xffaa80, 0x68ddbd] {
            for bg in [0x272822, 0x22231e, 0x34352d, 0x1f201b, 0x1c2533, 0x28364a] {
                assert!(
                    ratio(color(ink), color(bg)) >= 4.5,
                    "{} {ink:x} {bg:x}",
                    t.id
                );
            }
        }
        assert!(ratio(color(0x20211c), color(0xa6e22e)) >= 4.5);
    }
}
pub fn activate(s: &Settings) {
    thread_local! {static LAST:std::cell::RefCell<BTreeMap<String,String>>=Default::default();}
    let c = s.appearance();
    if LAST.with_borrow(|last| *last == c.ui) {
        return;
    }
    LAST.with_borrow_mut(|last| last.clone_from(&c.ui));
    UI.with_borrow_mut(|m| {
        m.clear();
        let bg = parse(&c.ui["bg"]).unwrap_or_default();
        let [_, r, g, b] = bg.to_be_bytes();
        if 299 * r as u32 + 587 * g as u32 + 114 * b as u32 >= 125000 {
            for old in [
                0x171e29, 0x1d2634, 0x203d38, 0x234039, 0x28364a, 0x344158, 0x3d4d23,
                0x463c27, 0x374221, 0x202a39, 0x303d50,
            ] {
                m.insert(old, parse(&c.ui["panel"]).unwrap_or(bg));
            }
            for old in [0x68ddbd, 0x70e0c3, 0x9cbaff, 0xeaca79, 0x9bafc8, 0xdbe6f8] {
                m.insert(old, parse(&c.ui["text"]).unwrap_or(0));
            }
            m.insert(0x303c51, parse(&c.ui["border"]).unwrap_or(0));
        }
        for (key, old) in [
            ("bg", 0x272822),
            ("panel", 0x22231e),
            ("raised", 0x34352d),
            ("header", 0x1f201b),
            ("border", 0x55564b),
            ("text", 0xfdfff1),
            ("muted", 0xc7c9bb),
            ("accent", 0xa6e22e),
        ] {
            m.insert(old, c.ui.get(key).and_then(|s| parse(s)).unwrap_or(old));
        }
        let text = m[&0xfdfff1];
        let ink = readable(text, bg);
        for key in [
            0x22231e, 0x34352d, 0x1f201b, 0x1c2533, 0x28364a, 0x121821, 0x1d2634, 0x41463a,
            0x424439, 0x203d38, 0x234039, 0x303d50, 0x202a39, 0x374221, 0x241820, 0x3d4d23,
        ] {
            let surface = m.get(&key).copied().unwrap_or(key);
            if ratio(ink, surface) < 4.5 {
                m.insert(key, bg);
            }
        }
        m.insert(0xfdfff1, ink);
        for key in [
            0xc7c9bb, 0xffaa80, 0xffaf91, 0x68ddbd, 0x70e0c3, 0x72e2c4, 0x9cbaff, 0xeaca79,
            0x9bafc8, 0xdbe6f8, 0x8894a4, 0x798596, 0xf0a0a9, 0xf07178, 0xe66f7c, 0x5cd6b8,
        ] {
            let mut candidate = m.get(&key).copied().unwrap_or(key);
            for base in [
                0x272822, 0x22231e, 0x34352d, 0x1f201b, 0x1c2533, 0x28364a, 0x1d2634,
            ] {
                candidate = readable(candidate, m.get(&base).copied().unwrap_or(base));
            }
            if [
                0x272822, 0x22231e, 0x34352d, 0x1f201b, 0x1c2533, 0x28364a, 0x1d2634,
            ]
            .iter()
            .any(|base| ratio(candidate, m.get(base).copied().unwrap_or(*base)) < 4.5)
            {
                candidate = ink;
            }
            m.insert(key, candidate);
        }
        let button = readable(parse(&c.ui["buttonText"]).unwrap_or(ink), m[&0xa6e22e]);
        for k in [0x20211c, 0x142117] {
            m.insert(k, button);
        }
    });
}
pub fn color(n: u32) -> u32 {
    UI.with_borrow(|m| m.get(&n).copied().unwrap_or(n))
}
pub fn rgb(n: u32) -> gpui_kit::Rgba {
    gpui_kit::rgb(color(n))
}
