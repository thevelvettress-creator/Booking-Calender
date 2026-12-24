# THE VELVET TRESS — v11 Dashboard Patch (3 Exact Changes Only)

Everything else in your v11 UI, IndexedDB, Sync Queue, and Apps Script /exec logic stays 100% untouched.

1. Append `styles-v11-patch.css` to the bottom of your existing `v11` `styles.css`.
   - Adjust `28s` only if your v11 circular tabs ring uses a different duration.
2. Add the HTML button/input and `attachImportJsonHandler()` from `import-json-v11-patch.js` into your existing `v11` `app.js` right next to Export JSON Backup.
3. Delete only the standalone `<img src="vt-logo.png" ...>` sitting between the circular tabs and the bottom nav bar in your existing `v11` `index.html` or `app.js`.
4. Bump your `sw.js` cache version (e.g., `v12`) and reload with `?v=12`.
