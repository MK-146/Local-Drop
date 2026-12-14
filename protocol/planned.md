# Planned additions (not implemented)

Agreed direction. Each item moves into the main spec, with contract tests, when it is built.

## 1. Send to one device (v1.1)

Goal: in a room with many devices, send a file or clipboard item to one device instead of everyone.

- Each socket learns its own id: `auth_success` data gains `"deviceId": string`.
- Upload: optional form field or header `X-Target-Device: <deviceId>`.
- Clipboard: optional body field `"to": "<deviceId>"`.
- File and clipboard objects gain `"from": deviceId | null` and `"to": deviceId | null` (`null` = everyone).
- `files_received` / `clipboard_update` go only to the target and the sender when `to` is set.
- `GET /api/files` and `GET /api/clipboard` hide items addressed to other devices.

Note: this is a convenience filter, not a security boundary. Everyone in a room shares the PIN.

## 2. Host discovery (v1.1)

Apps in join mode find hosts on the same network without a QR code.

- Host advertises mDNS / DNS-SD service `_localdrop._tcp.local` with TXT records: `v=1`, `name=<hostname>`, `mode=local`.
- `GET /api/hello` (auth: none) returns `{ "app": "localdrop", "protocol": "1.1", "name": string }` so a client can confirm a host before showing it.
- Browsers cannot browse mDNS: they keep using the QR code.

## 3. Transfer progress per device

Room event `transfer_progress` `{ "from": deviceId, "to": deviceId | null, "name": string, "bytes": number, "total": number }`, so every device can show who is sending what.

## 4. Encryption on the local network

Traffic is plain HTTP today. Direction: a key in the QR code / pairing link fragment, used to encrypt file and clipboard payloads end to end. Design to be written before implementation.
