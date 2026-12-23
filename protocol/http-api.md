# HTTP API (v1.1)

All JSON bodies are UTF-8. Request body limit for JSON: 1 MB.
"Auth" column: **room** = needs room authorization (see [concepts.md](concepts.md#authentication)); **none** = open.

## Common responses

| Status | When | Body |
| --- | --- | --- |
| `400` | Bad input, malformed JSON | `{ "error": string }` |
| `401` | Room auth missing / wrong | `{ "error": string, "needAuth": true, "publicMode": bool }` |
| `403` | A write from another website (see [concepts.md](concepts.md#requests-from-other-websites)) | `{ "error": string }` |
| `429` | Rate limited. Has `Retry-After` header (seconds) | `{ "error": string }` |
| `500` | Server error | `{ "error": string }` |

## Security headers (every response)

`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and a same-origin `Content-Security-Policy`.

---

## Health and bootstrap

### `GET /health` — auth: none
```json
{ "status": "ok", "protocol": "1.1", "version": "1.0.0", "mode": "local" | "public", "uptimeSec": 12, "activeRooms": 1 }
```
`version` is the host program's own version and may be missing.

### `GET /api/bootstrap` — auth: none
Safe metadata before login. Tells the client whether it is already authorized.
```json
{
  "publicMode": false,
  "defaultRoomId": "main" | null,
  "isAuthorized": true,
  "currentRoomId": "main" | null,
  "limits": { "maxFileSizeBytes": 0, "maxTotalStorageBytes": 0, "fileTtlMinutes": 0 }
}
```

## Rooms and auth

### `POST /api/rooms` — auth: none in public mode, any paired device in LAN mode; rate limited (room-create counter)
Body (optional): `{ "name": string }` (trimmed, max 40).
`201`, sets session cookie for the new room:
```json
{ "success": true, "room": { "id": "k3m9xq", "name": "Room K3M9XQ", "pin": "482913" } }
```

### `POST /api/auth/verify` — auth: none, rate limited (PIN counter)
Body: `{ "roomId": string, "pin": string }`. `roomId` defaults to `main` in LAN mode; it is trimmed and lowercased.

| Status | Body |
| --- | --- |
| `200` + session cookie | `{ "success": true, "roomId", "roomName", "pin" }` |
| `400` | Invalid room ID format |
| `401` | `{ "success": false, "error": "Incorrect Room Code or 6-digit PIN" }` (same for unknown room and wrong PIN) |
| `429` | `{ "success": false, "error": string }` |

### `POST /api/auth/logout` — auth: none
Clears the session cookie. `{ "success": true }`.

### `POST /api/auth/regenerate-pin` — auth: room
New PIN, `sessionVersion` + 1. Every other cookie for this room stops working. Every connected WebSocket in the room gets `pin_changed` and is de-authorized. Caller gets a fresh cookie.
```json
{ "success": true, "roomId": "k3m9xq", "pin": "193847" }
```

## Room info and QR

### `GET /api/info` — auth: room
```json
{
  "hostname": "MY-PC" | "Cloud Relay",
  "publicMode": false,
  "isLocalHostClient": true,
  "port": 5050,
  "primaryIp": "192.168.1.10",
  "baseUrl": "http://192.168.1.10:5050",
  "url": "<pairUrl>", "pairUrl": "<baseUrl>/[?room=id]#pin=123456", "plainUrl": "<baseUrl>/[?room=id]",
  "addresses": [ { "interface": "Wi-Fi", "ip": "192.168.1.10", "isPreferred": true } ],
  "qrCodeDataUrl": "data:image/png;base64,...",
  "room": { "id": "main", "name": "Main Local Room", "isDefault": true, "pin": "123456" },
  "devices": [ { "id": "uuid", "name": "Android Phone", "type": "phone", "joinedAt": 1734000000000 } ],
  "activeClients": 1,
  "saveDirectory": "C:\\...\\received_files" | null,
  "canOpenFolder": false,
  "limits": { "maxFileSizeBytes": 0, "maxTotalStorageBytes": 0, "fileTtlMinutes": 0 }
}
```
`addresses` is empty and `saveDirectory` is `null` in public mode. `canOpenFolder` is sent as `false` by hosts without `open-folder` (Android); when it is missing, a localhost client may use it.

### `GET /api/qr?ip=<ip>` — auth: room
QR for a different host interface. `ip` is used only if it is one of the host's own addresses (LAN mode).
`{ "qrCodeDataUrl": string, "pairUrl": string }`

## Files

File object (used in list, upload, events):
```json
{
  "name": "photo.jpg",
  "size": 123456,
  "formattedSize": "120.56 KB",
  "modifiedAt": 1734000000000,
  "isImage": true, "isVideo": false, "isAudio": false,
  "isPdf": false,
  "url": "/api/download/photo.jpg?room=main"
}
```
`isPdf` is present in list responses only.

### `GET /api/files` — auth: room
`{ "files": File[] }`, newest first. Hidden files (leading `.`) are not listed.

### `POST /api/upload` — auth: room
`multipart/form-data`, field name `files`, one or more files.

- Filenames are reduced to their base name. On collision the server renames to `name (1).ext`, `name (2).ext`, ...
- Original names are read as UTF-8. Characters and names that Windows cannot store are replaced (`what?.txt` becomes `what_.txt`), and invisible text-direction characters are removed.
- A file appears in lists only when it has arrived completely. A broken upload leaves nothing behind. When one file of a request fails, none of that request is kept.

| Status | Body |
| --- | --- |
| `200` | `{ "success": true, "message": string, "files": File[] }` and room gets `files_received` |
| `400` | No files, or too many files |
| `413` | A file is over `MAX_FILE_SIZE_MB` |
| `507` | Total storage limit reached, or the disk is full |

### `GET /api/download/:filename[?inline=true]` — auth: room
- Default: `Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename*=UTF-8''<name>`, `Content-Length`.
- `inline=true` **and** a safe media type (jpg, jpeg, png, gif, webp, bmp, mp4, webm, mp3, wav, ogg, m4a, flac, aac): real MIME type, `Content-Security-Policy: default-src 'none'; sandbox`. Any other type (HTML, SVG, ...) is still sent as an attachment.
- Resume: responses carry `Accept-Ranges: bytes` and an `ETag`. A single `Range` gives `206` with `Content-Range`; `If-Range` with an old `ETag` gives the whole file again with `200`; a range past the end gives `416`.
- `400` invalid name, `404` not found.

### `DELETE /api/files/:filename` — auth: room
`{ "success": true, "message": string }`, room gets `file_deleted`. `404` if missing.

### `POST /api/open-folder[?file=<name>]` — auth: room
Opens the room folder, with `file` selected if given, in the host's file manager. Only for a direct localhost request in LAN mode, else `403`.

## Clipboard

Item: `{ "id": "clip_<ms>_<hex>", "text": string, "sender": string, "timestamp": number }`

| Method and path | Body | Response | Event to room |
| --- | --- | --- | --- |
| `GET /api/clipboard` | | `{ "clipboard": Item[] }` newest first | |
| `POST /api/clipboard` | `{ "text": string, "sender"?: string }` | `{ "success": true, "item": Item }` (text trimmed, max 20 000 chars; sender max 40); `400` if text empty or not a string | `clipboard_update` |
| `DELETE /api/clipboard/:id` | | `{ "success": true }`; `404` | `clipboard_item_deleted` |
| `DELETE /api/clipboard` | | `{ "success": true }` | `clipboard_cleared` |

All clipboard routes need room auth.

## Web UI routes

`GET /` and `GET /r/:roomId` serve the web UI (`index.html`). Static assets are served from the web UI folder.
