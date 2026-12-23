# LocalDrop

Send files and copied text between Windows PCs, Android phones and iPhones over local Wi-Fi or a phone hotspot. No internet, no cloud, no account.

| Host (runs LocalDrop) | Who can join |
| --- | --- |
| Windows app | Android (app or browser), iPhone (browser), other PCs (browser) |
| Android app | The same |

Many devices can join at once. Two iPhones alone cannot: one device has to be a host.

## Folders

Each folder builds and ships on its own.

| Folder | What |
| --- | --- |
| [`protocol/`](protocol/) | HTTP and WebSocket rules that every host follows (v1.1) |
| [`core/`](core/) | Rust server: library and headless program |
| [`web-ui/`](web-ui/) | The page that browsers and both apps show |
| [`desktop/`](desktop/) | Windows app and installer (Tauri) |
| [`android/`](android/) | Android app: host, or join another device |
| [`website/`](website/) | Download page |
| [`tests/`](tests/) | `contract` (protocol), `scenarios` (real-world trouble), `ui` (browser), `desktop` (Windows app) |
| [`legacy-node/`](legacy-node/) | The first version in Node.js, kept for reference. Protocol 1.0, without the later safety fixes: do not use it for real files |

## Security

A device needs the 6-digit PIN from the QR code. Guessing is blocked after 8 wrong tries. Traffic is plain HTTP and **not encrypted**: use a hotspot with a password when you do not trust the network.

## Release

1. Set the same version in `Cargo.toml` and `android/app/build.gradle.kts` (raise `versionCode` too).
2. Once: create the Android signing key ([how](android/README.md#release-apk)) and add the repository secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`.
3. Push a tag such as `v1.0.0`. GitHub tests everything, builds both apps and makes a draft release.
4. Try the files from the draft, then publish it.
5. Run the Website workflow in the Actions tab. It copies the new installers into the site, so the download buttons serve them directly.
