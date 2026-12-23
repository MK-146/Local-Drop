// No console window in release builds on Windows
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! LocalDrop desktop: runs the Rust core server on this PC (LAN mode) and shows the
//! shared web UI in a native window. Phones join through the QR code shown there.

use std::collections::HashMap;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::Duration;

use localdrop_core::SharedState;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

const PREFERRED_PORT: u16 = 5050;

fn main() {
    let result = tauri::Builder::default()
        // Must be the first plugin. A second start only brings the first window forward.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            if let Err(e) = start(app) {
                app.dialog()
                    .message(format!("LocalDrop could not start.\n\n{e}"))
                    .title("LocalDrop")
                    .kind(MessageDialogKind::Error)
                    .blocking_show();
                std::process::exit(1);
            }
            Ok(())
        })
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("LocalDrop could not start: {e}");
        std::process::exit(1);
    }
}

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn start(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let listener = bind()?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();

    let web_ui = app.path().resource_dir()?.join("web-ui");
    let received = match env_dir("LOCALDROP_RECEIVED_DIR") {
        Some(dir) => dir,
        // Some PCs have no Downloads folder (moved to a drive that is not connected)
        None => app
            .path()
            .download_dir()
            .or_else(|_| app.path().home_dir())?
            .join("LocalDrop"),
    };
    let data = match env_dir("LOCALDROP_DATA_DIR") {
        Some(dir) => dir,
        None => app.path().app_local_data_dir()?,
    };
    let text = |p: PathBuf| p.to_string_lossy().into_owned();
    let settings = HashMap::from([
        ("PORT".to_string(), port.to_string()),
        ("WEB_UI_DIR".to_string(), text(web_ui)),
        ("RECEIVED_DIR".to_string(), text(received.clone())),
        ("STATE_FILE".to_string(), text(data.join("pairing.json"))),
    ]);
    let config = localdrop_core::Config::from_map(&settings);

    let (router, state) =
        tauri::async_runtime::block_on(async { localdrop_core::build(config) })
            .map_err(|e| format!("Cannot use the folder {}: {e}", received.display()))?;
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => {
                if let Err(e) = localdrop_core::serve(l, router).await {
                    eprintln!("LocalDrop server stopped: {e}");
                }
            }
            Err(e) => eprintln!("LocalDrop server could not start: {e}"),
        }
    });
    keep_awake_while_transferring(state.clone());

    // Loaded over localhost, so this PC is trusted as the host (no PIN needed here)
    let home: tauri::Url = format!("http://localhost:{port}/").parse()?;
    let own_origin = home.origin();
    let opener = app.handle().clone();
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(home))
        .title("LocalDrop")
        .inner_size(1100.0, 780.0)
        .min_inner_size(400.0, 500.0)
        // Tauri's own drop handling would keep dropped files away from the page
        .disable_drag_drop_handler()
        .on_navigation(move |url| url.origin() == own_origin)
        // Shared links open in the normal browser
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .build()?;

    let handle = app.handle().clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if state.active_transfers.load(Ordering::SeqCst) == 0 {
                return;
            }
            api.prevent_close();
            let app = handle.clone();
            handle
                .dialog()
                .message("Files are still being transferred. Closing LocalDrop stops them.")
                .title("Close LocalDrop?")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom(
                    "Close anyway".into(),
                    "Keep open".into(),
                ))
                .show(move |close| {
                    if close {
                        app.exit(0);
                    }
                });
        }
    });
    Ok(())
}

/// Prefer the usual port so saved phone links keep working; else any free port.
fn bind() -> std::io::Result<TcpListener> {
    // Windows lets us bind 0.0.0.0 while another program owns 127.0.0.1 on the same port;
    // our own window would then show that program.
    let local = SocketAddr::from(([127, 0, 0, 1], PREFERRED_PORT));
    let taken = TcpStream::connect_timeout(&local, Duration::from_millis(300)).is_ok();
    if !taken {
        if let Ok(l) = TcpListener::bind(("0.0.0.0", PREFERRED_PORT)) {
            return Ok(l);
        }
    }
    TcpListener::bind(("0.0.0.0", 0))
}

/// Windows must not go to sleep in the middle of a long transfer.
fn keep_awake_while_transferring(state: SharedState) {
    #[cfg(windows)]
    std::thread::spawn(move || {
        use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_SYSTEM_REQUIRED};
        loop {
            if state.active_transfers.load(Ordering::SeqCst) > 0 {
                // Restarts the idle timer; the screen may still turn off
                unsafe { SetThreadExecutionState(ES_SYSTEM_REQUIRED) };
            }
            std::thread::sleep(Duration::from_secs(20));
        }
    });
    #[cfg(not(windows))]
    drop(state);
}
