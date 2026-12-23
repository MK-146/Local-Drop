# web-ui

Shared LocalDrop front-end (`index.html`, `app.js`, `style.css`). Plain static files, no build step yet.

Used by:

- `../legacy-node/` serves it directly (override with `WEB_UI_DIR`).
- `../android/` keeps a copy in `app/src/main/assets/public/`.
- `../desktop/` bundles it.
- `../core/localdrop-server` serves it (`WEB_UI_DIR`).

After a change, copy the three files to the Android folder above. CI checks this. Tests: [`../tests/ui/`](../tests/ui/).

Works with any server that follows `../protocol/`.
