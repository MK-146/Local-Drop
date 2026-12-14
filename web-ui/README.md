# web-ui

Shared LocalDrop front-end (`index.html`, `app.js`, `style.css`). Plain static files, no build step yet.

Used by:

- `../legacy-node/` serves it directly (override with `WEB_UI_DIR`).
- `../android/` keeps a copy in `app/src/main/assets/public/`.
- `../desktop/` will bundle it.

Works with any server that follows `../protocol/`.
