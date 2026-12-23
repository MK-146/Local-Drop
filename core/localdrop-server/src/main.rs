//! Headless LocalDrop server: run it on a PC, NAS or Raspberry Pi and join from any browser.
//! Configured with the same environment variables as legacy-node (see core/README.md).

use std::net::SocketAddr;

use localdrop_core::net::{network_addresses, qr_terminal};
use localdrop_core::rooms::DEFAULT_ROOM_ID;
use localdrop_core::storage::format_bytes;
use localdrop_core::Config;

#[tokio::main]
async fn main() {
    let config = Config::from_env();
    let port = config.port;
    let public_mode = config.public_mode;

    let (app, state) = match localdrop_core::build(config) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("Failed to start: {e}");
            std::process::exit(1);
        }
    };

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = match tokio::net::TcpListener::bind(addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Cannot listen on port {port}: {e}");
            std::process::exit(1);
        }
    };

    println!("\n========================================================");
    println!(
        "   LocalDrop server (Rust) - {}",
        if public_mode {
            "Public Multi-Room Mode"
        } else {
            "Offline LAN Mode"
        }
    );
    println!("========================================================");

    if public_mode {
        println!("Listening on port:  {port}");
        println!("Localhost bypass:   DISABLED (Public Mode)");
        println!(
            "Max file size:      {}",
            format_bytes(state.config.max_file_size_bytes)
        );
        println!(
            "File auto-delete:   {} minutes",
            state.config.file_ttl_ms / 60_000
        );
    } else {
        let (pin, dir) = {
            let rooms = state.rooms.lock().unwrap();
            let main = rooms
                .get(DEFAULT_ROOM_ID)
                .expect("LAN mode always has the main room");
            (main.pin.clone(), main.dir.clone())
        };
        let addresses = network_addresses();
        let primary = addresses
            .first()
            .map(|a| a.ip.clone())
            .unwrap_or_else(|| "127.0.0.1".into());
        let pair_url = format!("http://{primary}:{port}/#pin={pin}");

        println!("Files saved in:     {}", dir.display());
        println!("\nOn this computer:   http://localhost:{port}");
        println!("On your phone:      {pair_url}");
        println!("\nSecurity PIN:       [  {pin}  ]  (Room: {DEFAULT_ROOM_ID})");
        for a in addresses.iter().skip(1) {
            println!("   - {}: http://{}:{port}/#pin={pin}", a.interface, a.ip);
        }
        if let Some(qr) = qr_terminal(&pair_url) {
            println!("\nScan this QR code with your phone camera:\n{qr}");
        }
    }
    println!("Web UI folder:      {}", state.config.web_ui_dir.display());
    println!("========================================================\n");

    let shutdown = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let server = localdrop_core::serve(listener, app);
    tokio::select! {
        res = server => {
            if let Err(e) = res {
                eprintln!("Server error: {e}");
                std::process::exit(1);
            }
        }
        _ = shutdown => {}
    }
}
