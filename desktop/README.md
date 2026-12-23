# desktop (Tauri)

LocalDrop for Windows. It runs the Rust core server on this PC (LAN mode) and shows the shared web UI in its own window. Other devices join by scanning the QR code in the window.

- Port 5050, or a free one when 5050 is taken.
- Received files: `Downloads/LocalDrop`.
- This PC is the host and needs no PIN. Other devices need the PIN or QR code, and stay paired after a restart.
- Starting it twice brings the first window forward. Closing it during a transfer asks first. Windows does not go to sleep while files move.

Uses the `localdrop-core` crate from `../core/` and the files of `../web-ui/`, which are bundled in the app.

## Build

Needs Rust (MSVC toolchain), Visual Studio Build Tools (C++ workload), Node.js and WebView2 (part of Windows 11; the installer adds it when missing).

```powershell
cd desktop
npm install
npx tauri build --bundles nsis
```

The installer is written to `target/release/bundle/nsis/`. It installs for the current user and needs no administrator. It is not signed, so Windows SmartScreen shows a warning.

Windows Firewall asks once to allow LocalDrop. Allow it, or other devices cannot connect.

Test: [`../tests/desktop/`](../tests/desktop/). For tests, `LOCALDROP_RECEIVED_DIR` and `LOCALDROP_DATA_DIR` move its folders.

## Not done

Code signing, auto-update, tray icon, start on login. macOS and Linux builds are configured but have never been built or tested.
