# LocalDrop ⚡ (legacy Node server)

> Reference implementation. Will be replaced by the Rust server in `../core/` once it passes `../tests/contract/`. Serves the shared UI from `../web-ui/`.

### Ultra-fast, Offline Bidirectional File Transfer between Windows PC & Android Phone

Transfer files, folders, photos, 4K videos, and clipboard text between your **Windows PC** and **Android Phone** with **zero internet connection** and **zero app installation on Android**.

---

## 🌟 Key Highlights

- 📶 **100% Offline**: Works without internet, cellular data, or cloud servers.
- 📱 **Zero Install on Android**: Scan a QR code using your phone's camera, and the transfer portal opens directly in Chrome or any mobile browser.
- 🚀 **High Speed**: Directly utilizes your local Wi-Fi router or Phone Mobile Hotspot (transfer speeds up to 30–80 MB/s over 5GHz Wi-Fi).
- 🔄 **Bidirectional**:
  - **PC to Phone**: Drag & drop files onto the PC dashboard; phone downloads them with one tap.
  - **Phone to PC**: Tap "Select Files" or "Take Photo" on Android; files stream directly into your PC's `received_files/` folder.
- 📋 **Shared Clipboard**: Instant two-way text/link/note sharing between PC and Phone.
- 🛡️ **Safe & Private**: Files never leave your local Wi-Fi network.
- 🎨 **Modern Interface**: AirDrop/Quick Share inspired responsive UI with dark/light mode and image/video/audio preview.

---

## 🚀 Quick Start (Just Double-Click!)

1. Connect your **Windows PC** and **Android phone** to:
   - The **same Wi-Fi router** (even if the router has no internet connection!), **OR**
   - Turn ON **Mobile Hotspot on your Android Phone** and connect your Windows PC to it (no cellular mobile data required!).
2. Run `npm install` once in this folder, then double-click **`start.bat`** (or run `npm start`).
3. The browser will open automatically on your PC showing a **QR Code**.
4. On your **Android Phone**, open your Camera (or Google Lens / QR Scanner) and scan the QR code.
5. That's it! You can now send files in both directions freely.

---

## 📁 Where are files saved on PC?

All files received from your phone are automatically saved in:
```text
legacy-node\received_files\
```
You can also click the **"Open Downloads Folder"** button directly inside the LocalDrop web interface to open it in Windows File Explorer.

---

## 🛠️ Requirements

- **Windows PC**: Node.js v18+.
- **Android Phone**: Any modern web browser (Google Chrome, Samsung Internet, Firefox, etc.).
