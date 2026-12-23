# protocol

The rulebook every LocalDrop server and client follows. If code and this folder disagree, this folder wins (or gets fixed in the same change).

| File | Covers |
| --- | --- |
| [concepts.md](concepts.md) | Host / join, rooms, devices, auth methods, modes, limits |
| [http-api.md](http-api.md) | Every HTTP endpoint: request, response, status codes |
| [websocket.md](websocket.md) | Live connection: messages client to server and server to client |
| [planned.md](planned.md) | Agreed next additions (targeted send, discovery). Not implemented yet |

Protocol version: **1.1**. The Rust core and the Android host implement it. `legacy-node/` stays at 1.0.

New in 1.1: downloads can be resumed, pairing survives a restart, requests from other websites are refused, a home server needs a paired device to open a private room, `507` when the disk is full.

Conformance is checked by [`../tests/contract/`](../tests/contract/), which runs against any server URL.

## Change rules

- Adding a field to a response or a new event: minor version bump. Clients must ignore unknown fields and events.
- Removing or renaming anything, or changing a status code: major version bump.
- Every change here comes with a contract test change in the same commit.
