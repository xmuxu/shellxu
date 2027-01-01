#![cfg_attr(all(target_os = "windows", not(test)), windows_subsystem = "windows")]

mod agent;
mod agent_schema;
mod automation;
mod backdrop;
mod config;
mod credential;
mod debug_wire;
mod icons;
mod integration;
mod locale;
mod log;
mod pty;
mod serial;
mod simulation;
mod ssh;
mod terminal;
mod themes;
mod transfer;
mod workspace;
mod zmodem;

use gpui_kit::{AppContext, Bounds, TitlebarOptions, WindowBounds, WindowOptions, px, size};
use std::{path::PathBuf, time::Duration};
use workspace::Workspace;

#[derive(Clone, Default)]
pub struct LaunchOptions {
    simulate: bool,
    benchmark: Option<(Duration, PathBuf)>,
}

impl LaunchOptions {
    fn parse() -> Result<Self, &'static str> {
        let mut args = std::env::args_os().skip(1);
        match args.next().as_deref().and_then(|flag| flag.to_str()) {
            None => Ok(Self::default()),
            Some("--simulate") if args.next().is_none() => Ok(Self {
                simulate: true,
                benchmark: None,
            }),
            Some("--benchmark") => {
                let seconds = args
                    .next()
                    .and_then(|part| part.to_str()?.parse::<u64>().ok())
                    .filter(|value| *value >= 5)
                    .ok_or("Expected at least 5 seconds")?;
                let output = args
                    .next()
                    .map(PathBuf::from)
                    .ok_or("Expected benchmark report filename")?;
                if args.next().is_some() {
                    return Err("Unexpected benchmark arguments");
                }
                Ok(Self {
                    simulate: true,
                    benchmark: Some((Duration::from_secs(seconds), output)),
                })
            }
            _ => Err("Use --simulate or --benchmark SECONDS REPORT.txt"),
        }
    }
}

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|s| s == "--agent-mcp")
    {
        if crate::agent::stdio().is_err() {
            std::process::exit(1)
        }
        return;
    }

    let options = match LaunchOptions::parse() {
        Ok(options) => options,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    };
    gpui_kit::application().run(move |cx| {
        gpui_kit::init(cx);
        let background = std::env::var_os("SHELLXU_GPUI_BACKGROUND_TEST").is_some();
        let visible = !background || options.benchmark.is_none();
        let mut bounds = Bounds::centered(None, size(px(1280.), px(820.)), cx);
        let mut maximized = false;
        if background {
            bounds.origin.x = px(-5000.);
        } else if let Some([x, y, w, h, zoom]) =
            std::fs::read(workspace::data_directory().join("window.json"))
                .ok()
                .and_then(|data| serde_json::from_slice::<[f32; 5]>(&data).ok())
        {
            let saved = Bounds::new(gpui_kit::point(px(x), px(y)), size(px(w), px(h)));
            if w >= 950.
                && h >= 620.
                && cx
                    .displays()
                    .iter()
                    .any(|display| display.bounds().contains(&saved.center()))
            {
                bounds = saved;
                maximized = zoom > 0.;
            }
        }
        cx.open_window(
            WindowOptions {
                window_bounds: Some(if maximized {
                    WindowBounds::Maximized(bounds)
                } else {
                    WindowBounds::Windowed(bounds)
                }),
                window_min_size: Some(size(px(950.), px(620.))),
                show: visible,
                focus: !background,
                titlebar: Some(TitlebarOptions {
                    title: Some("ShellXu".into()),
                    appears_transparent: true,
                    traffic_light_position: None,
                }),
                ..Default::default()
            },
            move |window, cx| {
                let workspace = cx.new(|cx| Workspace::new(options, window, cx));
                cx.new(|cx| gpui_kit::component::Root::new(workspace, window, cx))
            },
        )
        .expect("Could not open the ShellXu window");
        if !background {
            cx.activate(true);
        }
        cx.on_window_closed(|cx, _| {
            if cx.windows().is_empty() {
                cx.quit();
            }
        })
        .detach();
    });
}
