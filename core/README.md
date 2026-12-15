# core (Rust)

Shared LocalDrop server logic, written once and used by every app. Implements protocol v1.0 ([`../protocol/`](../protocol/)) and passes all of [`../tests/contract/`](../tests/contract/).

| Crate | What | Status |
| --- | --- | --- |
| `localdrop-core` | Library: HTTP + WebSocket server (axum/tokio), rooms, PIN auth and rate limiting, uploads, QR codes | working |
| `localdrop-server` | Standalone headless server binary (PC, NAS, Raspberry Pi) | working |
| `localdrop-ffi` | uniffi bindings, built into an Android AAR for `../android/` | planned |

## Build and run

Needs Rust (stable). On Windows: the MSVC toolchain plus Visual Studio Build Tools with the C++ workload.

```powershell
cargo build -p localdrop-server
$env:WEB_UI_DIR = "web-ui"
.\target\debug\localdrop-server.exe
```

Run from the repo root (or set `WEB_UI_DIR` / `RECEIVED_DIR` to absolute paths). Settings use the same environment variables as `../legacy-node/.env.example`. Defaults: port 5050, LAN mode, files in `./received_files`.

## Test

```powershell
cargo test
cd tests/contract
npm run test:rust
```

## Embedding

```rust
let (app, state) = localdrop_core::build(localdrop_core::Config::from_env())?;
let listener = tokio::net::TcpListener::bind("0.0.0.0:5050").await?;
localdrop_core::serve(listener, app).await?;
```

`Config::from_map` builds settings without touching the process environment (for desktop/Android apps).
