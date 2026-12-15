# desktop (Tauri)

LocalDrop desktop app. It runs the Rust core server on this PC (LAN mode) and shows the shared web UI in a native window. Phones and other devices join by scanning the QR code in the window.

- Server port: 5050, or any free port if 5050 is taken.
- Received files: `Downloads/LocalDrop`.
- This PC is trusted as the host (window loads `http://localhost`), so it needs no PIN. Other devices need the PIN / QR code.

Depends on (by version / built files, never by source import):

- `localdrop-core` crate from `../core/`
- `../web-ui/` files, bundled as app resources

## Build and run (Windows)

Needs Rust (MSVC toolchain), Visual Studio Build Tools (C++ workload) and the WebView2 runtime (built into Windows 11).

```powershell
cargo build -p localdrop-desktop
.\target\debug\localdrop-desktop.exe
```

Windows Firewall asks once to allow LocalDrop on private networks: allow it, or phones cannot connect.

## Installer

Not set up yet. Needs the Tauri CLI (`cargo install tauri-cli --version "^2"`), then `cargo tauri build` from `desktop/src-tauri`.

## Not done yet

Tray icon, start on login, auto-update, code signing, real app icon (current one is a placeholder).
