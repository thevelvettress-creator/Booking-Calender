# THE VELVET TRESS - Update Bundle

Included files:
1. `styles-patch.css` — Append to the bottom of your existing `styles.css`.
   - Rotates the central logo anticlockwise (`-360deg`) at the same speed as your circular tabs (replace `28s` with your circular ring's exact duration).
   - Shifts the bottom tabs one step up (`bottom: 16px`) and reduces `body` `padding-bottom` to `120px` after removing the middle logo.
2. `import-json-handler.js` — Copy the HTML button/input next to **Export JSON Backup** in `app.js` and call `attachImportJsonHandler()` after rendering **Sync & Settings**.
3. `manifest.json` — Ready-to-upload `manifest.json` pointing to `./vt-logo.png` at the repo root (fixes the `assets/vt-logo.png` manifest error).

## Manual cleanup step
- In `app.js` or `index.html`, delete the extra `<img src="vt-logo.png" ...>` placed **between** the circular tabs and the bottom navigation bar (keep the central hub logo and header logo intact).
- After uploading to GitHub Pages, bump the Service Worker cache version in `sw.js` (e.g., `v12`) and reload with `?v=12`.
