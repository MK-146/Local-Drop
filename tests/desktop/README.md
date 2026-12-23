# Desktop app test

Starts the real Windows app, pairs a "phone", sends a file, starts the app a second time, closes it during a transfer and restarts it. Received files go to a temp folder. Close LocalDrop before running it.

```powershell
cd desktop; npm install; npx tauri build --bundles nsis; cd ..
node --test tests/desktop/desktop.test.js
```

Set `LOCALDROP_APP` to test an installed copy instead of `target/release/localdrop-desktop.exe`. Needs `npm install` in `tests/scenarios` and `tests/ui`.
