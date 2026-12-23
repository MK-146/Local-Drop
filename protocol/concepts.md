# Concepts

## Host and join

- A **host** runs a LocalDrop server (desktop app, Android app, headless server).
- Every other device **joins** the host: a browser, or another app in join mode.
- A browser can only join. Two browsers alone cannot connect.
- All transfers go through the host.

## Rooms

- A room is an isolated space: its own files, clipboard, devices and PIN.
- Room ID: 3–24 chars, `[a-zA-Z0-9_-]`. Generated IDs are 6 chars from `abcdefghjkmnpqrstuvwxyz23456789`, lowercase.
- PIN: 6 digits (`100000`–`999999`).
- Room `main` exists only in **LAN mode** and stores files in the host's main received-files folder.
- Rooms are held in memory. Restarting the host drops all rooms except `main`. A host with a state file (`STATE_FILE`; both apps use one) keeps the PIN, cookie secret and session version of `main`, so paired devices stay paired. Without one, `main` gets a new PIN unless one is fixed in config.
- In LAN mode only a paired device may create a room.

## Devices

- Each open WebSocket that is authorized for a room is one **device** in that room.
- Device: `{ id, name, type, joinedAt }`. `type` is `phone`, `desktop` or `other`. `name` max 40 chars.
- `id` is assigned by the server per connection and changes on reconnect.

## Modes

| | LAN mode (default) | Public mode |
| --- | --- | --- |
| `main` room | Yes | No |
| Localhost trust (host PC needs no PIN) | Yes, if `LOCAL_DEV_TRUST` and the request comes straight from this machine, to a loopback host name, and not from another website. Android hosts never trust localhost, because every app on a phone shares it | Never |
| Default file size limit | None | 100 MB |
| Default total storage limit | None | 500 MB |
| Default file expiry | Off | 30 min |
| Idle room cleanup | Off | 120 min |

## Authentication

A request is authorized for a room by the **first** of these that succeeds:

1. **Session cookie** `localdrop_session`: HttpOnly, SameSite=Lax, 30 days when the host has a state file and 24 h otherwise, signed. Set by room creation, PIN verify, PIN regenerate. Valid only while the room's `sessionVersion` is unchanged.
2. **PIN header** `X-Session-PIN` (for non-browser clients), room chosen by `?room=` / `X-Room-Id` / body `roomId`, default `main` in LAN mode.
3. **Localhost trust** (LAN mode only, see above).

The room a request targets is taken from, in order: query `room`, header `X-Room-Id`, body `roomId`. A cookie for room A does not authorize a request that names room B.

### Requests from other websites

A browser says where a request comes from (`Sec-Fetch-Site`, `Origin`). A write to `/api/` from another website is refused with `403`, and localhost trust is not given to it. Clients that are not browsers send neither header and are not affected.

### Brute-force protection

Every way of presenting a PIN shares one counter per `(client IP, room)`:

- `POST /api/auth/verify`
- `X-Session-PIN` header on any endpoint
- WebSocket `auth` message with a `pin`

After `PIN_RATE_LIMIT_MAX` wrong PINs (default 8) within `PIN_RATE_LIMIT_WINDOW_MS` (default 5 min), further PIN attempts are refused until the window ends, **even with the correct PIN**. A correct PIN before lockout resets the counter.

Room creation has its own counter per client IP (`ROOM_CREATE_RATE_LIMIT_MAX`, defaults to the PIN limit).

### Pairing link

The QR code encodes `<baseUrl>/[?room=<id>]#pin=<pin>`. The PIN is in the URL fragment, so it is never sent to a server or written to logs. The `?room=` part is omitted for `main`.

## Limits

| Setting | Meaning |
| --- | --- |
| `MAX_FILE_SIZE_MB` | Per file. Over limit: `413` |
| `MAX_TOTAL_STORAGE_MB` | All rooms together, checked while streaming. Over limit, or disk full: `507` |
| `MAX_FILES_PER_UPLOAD` | Files per request (default 50). Over: `400` |
| `FILE_TTL_MINUTES` | Files older than this are deleted; devices get `file_deleted` |
| Clipboard | 50 items per room, newest first; text max 20 000 chars |
