# LocalDrop for Android

One app, two roles, no internet needed:

- **Share from this phone**: the phone becomes the host. PCs, iPhones and other Android phones scan its QR code and use their browser, or this app.
- **Connect to a PC or phone**: scan the QR code (or type the address) shown by LocalDrop on another device.

Files other devices send here are saved in `Downloads/LocalDrop`. You can also send files from any app: Share, then LocalDrop.

Works on Android 8 and later. Phones without a shared Wi-Fi: turn on Mobile Hotspot on one of them (mobile data can stay off) and let the others join it.

## Layout

| Path | What |
| --- | --- |
| `server/` | The host server. Plain Java, no Android code, so it also runs on a PC for tests |
| `app/` | Screens, background service, saving to Downloads |
| `app/src/main/assets/public/` | Copy of `../web-ui/`. After changing `web-ui/`, copy its three files here; CI fails when they differ |

## Build

Needs the Android SDK (Android Studio installs it) and a JDK 17 or newer to start Gradle.

```powershell
cd android
.\gradlew :app:assembleDebug     # app\build\outputs\apk\debug\localdrop-debug.apk
.\gradlew :app:lintDebug
```

Install on a phone with USB debugging on: `adb install -r app\build\outputs\apk\debug\localdrop-debug.apk`

## Test the server on a PC

```powershell
.\gradlew :server:devServer
cd ..\tests\contract; npm run test:android
$env:LOCALDROP_SERVER = "android"
cd ..\scenarios; npm test
cd ..\ui; npm test
```

## Release APK

Create a signing key once and keep it safe: updates only install when they are signed with the same key.

```powershell
powershell -ExecutionPolicy Bypass -File android\create-key.ps1
```

Run it from the repository root. It asks for a password and writes `android/localdrop.jks` and `android/keystore.properties`, both ignored by git. Back up the key file and the password.

`keystore.properties` looks like this. The environment variables `LOCALDROP_STOREFILE`, `LOCALDROP_STOREPASSWORD`, `LOCALDROP_KEYALIAS`, `LOCALDROP_KEYPASSWORD` work too:

```properties
storeFile=localdrop.jks
storePassword=...
keyAlias=localdrop
keyPassword=...
```

Then `.\gradlew :app:assembleRelease`. Without a key the release APK is unsigned and cannot be installed. A phone that has the debug build must uninstall it first.

## Good to know

- A received file is kept twice: in the app, so other devices can download it, and in Downloads. Deleting it in the app frees the first copy.
- Traffic is plain HTTP on the local network, protected by the PIN but not encrypted.
