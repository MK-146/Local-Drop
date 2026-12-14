# core (Rust)

Shared LocalDrop server logic, written once and used by every app.

Planned crates:

- `localdrop-core`: library with the HTTP/WebSocket server, rooms, PIN auth, storage, QR codes.
- `localdrop-server`: standalone headless server binary (PC, NAS, Raspberry Pi, Docker).
- `localdrop-ffi`: uniffi bindings, built into an Android AAR for `../android/`.

Depends on: `../protocol/` only.
Status: not started. `../legacy-node/` is the reference implementation until this passes `../tests/contract/`.
