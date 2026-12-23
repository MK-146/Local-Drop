# core (Rust)

Shared LocalDrop server logic, written once and used by every app. Implements protocol v1.1 ([`../protocol/`](../protocol/)) and passes [`../tests/`](../tests/).

| Crate | What | Status |
| --- | --- | --- |
| `localdrop-core` | Library: HTTP + WebSocket server (axum/tokio), rooms, PIN auth and rate limiting, uploads, QR codes | working |
| `localdrop-server` | Standalone headless server binary (PC, NAS, Raspberry Pi) | working |

The Android app has its own small Java server (`../android/server/`), checked by the same tests.

## Build and run

Needs Rust (stable). On Windows: the MSVC toolchain plus Visual Studio Build Tools with the C++ workload.

```powershell
cargo build -p localdrop-server
$env:WEB_UI_DIR = "web-ui"
.\target\debug\localdrop-server.exe
```

Run from the repo root (or set `WEB_UI_DIR` / `RECEIVED_DIR` to absolute paths). Settings use the same environment variables as `../legacy-node/.env.example`, plus `STATE_FILE`: a file that keeps the PIN and paired devices over a restart (keep it private). Defaults: port 5050, LAN mode, files in `./received_files`.

## Test

```powershell
cargo test
cd tests/contract
npm run test:rust
cd ../scenarios
npm test
```

## Embedding

```rust
let (app, state) = localdrop_core::build(localdrop_core::Config::from_env())?;
let listener = tokio::net::TcpListener::bind("0.0.0.0:5050").await?;
localdrop_core::serve(listener, app).await?;
```

`Config::from_map` builds settings without touching the process environment (for desktop/Android apps).
