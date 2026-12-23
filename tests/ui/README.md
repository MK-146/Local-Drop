# UI tests

Drives the real web UI in the Edge or Chrome already installed on this machine, as a PC and as a phone, against the Rust server.

```powershell
cargo build -p localdrop-server
cd tests/scenarios; npm install
cd ../ui; npm install; npm test
```

Set `UI_BROWSER` to `chrome` or `msedge` to choose the browser.
