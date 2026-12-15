// No console window in release builds on Windows
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! LocalDrop desktop: runs the Rust core server on this PC (LAN mode) and shows the
//! shared web UI in a native window. Phones join through the QR code shown there.

use std::collections::HashMap;

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

const PREFERRED_PORT: u16 = 5050;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // Prefer the usual port so saved phone links keep working; fall back to any free port
            let listener = std::net::TcpListener::bind(("0.0.0.0", PREFERRED_PORT))
                .or_else(|_| std::net::TcpListener::bind(("0.0.0.0", 0)))?;
            listener.set_nonblocking(true)?;
            let port = listener.local_addr()?.port();

            let web_ui = app.path().resource_dir()?.join("web-ui");
            let received = app.path().download_dir()?.join("LocalDrop");
            let settings = HashMap::from([
                ("PORT".to_string(), port.to_string()),
                ("WEB_UI_DIR".to_string(), web_ui.to_string_lossy().into_owned()),
                ("RECEIVED_DIR".to_string(), received.to_string_lossy().into_owned()),
            ]);
            let config = localdrop_core::Config::from_map(&settings);

            let (router, _state) = tauri::async_runtime::block_on(async { localdrop_core::build(config) })?;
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

            // Loaded over localhost, so this PC is trusted as the host (no PIN needed here)
            let url = format!("http://localhost:{port}/").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("LocalDrop")
                .inner_size(1100.0, 780.0)
                .min_inner_size(400.0, 500.0)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running LocalDrop");
}
