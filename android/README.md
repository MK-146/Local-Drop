# LocalDrop Android Host App (Pure Java 17)

Turn any Android phone into a portable **offline LocalDrop server** so two phones (Android ↔ Android or Android ↔ iPhone) can transfer files in a no-internet zone without a PC.

---

## 📱 How It Works
1. Install the built APK on **Phone 1**.
2. Turn ON **Mobile Hotspot** on Phone 1 (mobile data can be completely OFF).
3. Open **LocalDrop Host** and tap **Start Offline Server**.
4. **Phone 2** (Android or iPhone — **zero app install needed**) connects to Phone 1's Hotspot and scans the QR code on Phone 1's screen.
5. Transfer files and clipboard text in both directions! Incoming files on Phone 1 are automatically saved to `Downloads/LocalDrop`.

---

## 🛠️ How to Open & Build the APK in Android Studio

1. Download & open **Android Studio** on your PC.
2. Click **Open** and select this folder:
   ```text
   the `android/` folder of this repo
   ```
3. Wait for Android Studio to sync Gradle & download dependencies (`androidx.appcompat`, `material`, `zxing:core`).
4. To test on your phone or build an installable APK:
   - **Direct Run**: Plug in your Android phone via USB (with USB Debugging enabled) and click **Run ▶**.
   - **Build APK file**: Go to **Build ➔ Build Bundle(s) / APK(s) ➔ Build APK(s)**.
   - Your APK will be created at:
     `android/app/build/outputs/apk/debug/app-debug.apk`

---

## 🔄 Syncing Web UI Updates
The web UI inside `app/src/main/assets/public/` is copied from the repo's `web-ui/` folder (`index.html`, `style.css`, `app.js`). If you edit `web-ui/` later, copy those files into `android/app/src/main/assets/public/` before rebuilding the APK.
