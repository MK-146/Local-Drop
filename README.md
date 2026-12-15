# LocalDrop

Offline file and clipboard transfer between PC and phones over local Wi-Fi or hotspot. No internet, no cloud.

This is a monorepo. Each top-level folder builds and ships on its own, and depends on other folders only through versioned artifacts (crate version, AAR, built web-ui bundle), never by importing their source.

| Folder | What | Status |
| --- | --- | --- |
| [`protocol/`](protocol/) | HTTP + WebSocket API spec | v1.0 written |
| [`core/`](core/) | Rust server library, headless server, Android bindings | server + library working (46/46 contract tests); Android bindings planned |
| [`web-ui/`](web-ui/) | Shared browser front-end | working |
| [`desktop/`](desktop/) | Tauri desktop app | working (dev build); installer planned |
| [`android/`](android/) | Android app (host + client) | working prototype (Java) |
| [`website/`](website/) | Landing page and downloads | planned |
| [`tests/contract/`](tests/contract/) | API tests run against any server | 46 passing on legacy-node and Rust |
| [`legacy-node/`](legacy-node/) | Original Node.js server, reference until `core/` is ready | working |

## Run the current version

```powershell
cd legacy-node
npm install
npm start
```

## Releases

Each product is versioned and tagged separately, e.g. `core-v0.1.0`, `desktop-v0.1.0`, `android-v0.1.0`.
