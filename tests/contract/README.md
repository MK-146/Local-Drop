# tests/contract

Black-box tests for the LocalDrop protocol ([`../../protocol/`](../../protocol/)).
They talk to a server only over HTTP and WebSocket, so the same suite checks any server: Rust, Android and the old Node.js one.

Needs Node.js 22+.

## Run against the legacy Node server

```powershell
cd tests/contract
npm install
npm run test:legacy-node
```

This starts `../../legacy-node/server.js` as a separate process with the test profile, runs every spec, then stops it.

## Run against the Rust server

```powershell
cargo build -p localdrop-server   # from the repo root
cd tests/contract
npm run test:rust
```

## Run against the Android server

```powershell
cd android; .\gradlew :server:devServer
cd ..\tests\contract
npm run test:android
```

## Run against any other server

Start the server with the **test profile** below, then:

```powershell
$env:LOCALDROP_URL = "http://127.0.0.1:5099"
npm test
```

## Test profile

The server under test must be started with these settings (env var names as in `legacy-node`; other servers need the same behaviour):

| Setting | Value | Why |
| --- | --- | --- |
| `PUBLIC_MODE` | `true` | No localhost trust, so auth is really tested |
| `TRUST_PROXY` | `1` | Tests give each client its own IP via `X-Forwarded-For` |
| `PIN_RATE_LIMIT_MAX` | `3` | Brute-force tests (override with `LOCALDROP_PIN_LIMIT` if different) |
| `PIN_RATE_LIMIT_WINDOW_MS` | `60000` | |
| `ROOM_CREATE_RATE_LIMIT_MAX` | `100000` | Tests create many rooms |
| `MAX_FILE_SIZE_MB` | `2` | 413 test uploads 3 MB |
| `MAX_TOTAL_STORAGE_MB` | `0` | Off, so tests don't interfere |
| `FILE_TTL_MINUTES` | `0` | Off |

Never run a real deployment with `TRUST_PROXY=1` unless it really sits behind one proxy: clients could fake their IP and dodge the PIN rate limit.

## Specs

| File | Covers |
| --- | --- |
| `01-basics` | Health, bootstrap, security headers, 401s, web UI routes |
| `02-rooms-auth` | Room creation, PIN verify, cookie, header PIN, logout, PIN regenerate |
| `03-brute-force` | PIN lockout on verify, header and WebSocket, shared counter |
| `04-files` | Upload, download, rename on collision, UTF-8 names, traversal, safe preview, size limit, delete, room isolation |
| `05-clipboard` | Add, list, delete, clear, limits, isolation |
| `06-multi-device` | Origin check, 3+ devices, presence, live events, moving rooms, planned send-to-one (todo) |

LAN mode, broken connections, restarts and load are covered by [`../scenarios/`](../scenarios/). Not covered: storage quota and file expiry against a running server.
