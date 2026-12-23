# WebSocket (v1.1)

## Connecting

URL: `ws(s)://<host>/` or `ws(s)://<host>/?room=<roomId>`

- **Origin check:** if the client sends `Origin`, its host must equal the request `Host`, `PUBLIC_URL`'s host, `X-Forwarded-Host` (only when `TRUST_PROXY` > 0), or be listed in `ALLOWED_ORIGINS`. Otherwise the upgrade is refused with `403`. Clients without `Origin` (apps, CLI) are allowed.
- **Auto-auth on connect:** a valid session cookie (matching `?room=` if given), or localhost trust in LAN mode, authorizes the socket immediately. The server then sends `room_devices` and `client_count` to the room.
- Otherwise the socket is open but **not authorized**: it receives no room events until it sends `auth`.

Every message is JSON text: `{ "event": string, "data"?: object }`. Room broadcasts (`room_devices`, `client_count`, `files_*`, `file_*`, `clipboard_*`) also carry `"timestamp": number` (ms). Direct replies (`auth_success`, `auth_failed`, `pin_changed`, `pong`) do not.

## Client to server

| Event | Data | Notes |
| --- | --- | --- |
| `auth` | `{ "roomId"?: string, "pin"?: string, "deviceName"?: string, "deviceType"?: "phone"\|"desktop"\|"other" }` | Authorizes by cookie, then localhost trust, then PIN. `roomId` defaults to `main` in LAN mode. A PIN here uses the shared brute-force counter. Re-sending `auth` for a different room moves the device. |
| `set_device` | `{ "deviceName"?: string, "deviceType"?: string }` | Only when authorized. Renames this device. |
| `ping` | | Server replies `pong`. |

Unknown events and invalid JSON are ignored.

## Server to client

| Event | Data | Sent when |
| --- | --- | --- |
| `auth_success` | `{ "roomId": string }` | `auth` accepted |
| `auth_failed` | `{ "error": string, "rateLimited"?: true, "retryAfterSec"?: number }` | `auth` refused. Socket stays open, unauthorized |
| `room_devices` | `{ "count": number, "devices": Device[] }` | Any device joins, leaves or renames |
| `client_count` | `{ "count": number }` | Same as above (kept for older clients) |
| `files_received` | `{ "files": File[] }` | Upload finished in this room |
| `file_deleted` | `{ "name": string }` | File deleted or expired |
| `clipboard_update` | `{ "item": Item }` | Clipboard item added |
| `clipboard_item_deleted` | `{ "id": string }` | Item removed |
| `clipboard_cleared` | `{}` | Clipboard cleared |
| `pin_changed` | `{ "roomId": string }` | PIN regenerated; this socket is now unauthorized and must re-auth |
| `pong` | | Reply to `ping` |

Types `Device`, `File`, `Item`: see [http-api.md](http-api.md).

Room events go **only** to authorized sockets of that room.

## Slow devices

A device that stops reading is disconnected when 256 messages wait for it. It reconnects and reloads the lists, so it misses nothing.

## Keep-alive

The server sends a WebSocket protocol ping every 30 s. A socket that has not answered the previous ping is closed. Clients should reconnect (the web UI waits 3 s) and re-send `auth`.
