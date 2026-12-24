// === 2. Import .json Backup Option (Add to your existing v11 app.js) ===
// HTML to place next to your existing "Export JSON Backup" button in Sync & Settings:
/*
<button type="button" id="btn-import-json" class="btn-secondary">
  Import JSON Backup
</button>
<input
  type="file"
  id="input-import-json"
  accept=".json,application/json"
  style="display:none"
/>
*/

function attachImportJsonHandler() {
  const importBtn = document.getElementById('btn-import-json');
  const importInput = document.getElementById('input-import-json');
  if (!importBtn || !importInput || importBtn.dataset.bound === '1') return;

  importBtn.dataset.bound = '1';
  importBtn.addEventListener('click', () => importInput.click());

  importInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      const text = await file.text();
      const backup = JSON.parse(text);
      const data = backup.data || backup;

      const tables = ['customers', 'bookings', 'followups', 'communications', 'staff'];
      let importedCount = 0;

      for (const table of tables) {
        const rows = Array.isArray(data[table]) ? data[table] : [];
        for (const record of rows) {
          if (!record || !record.id) continue;
          if (typeof db !== 'undefined' && typeof db.put === 'function') {
            await db.put(table, record);
          }
          if (typeof syncQueue !== 'undefined' && typeof syncQueue.enqueue === 'function') {
            await syncQueue.enqueue({ table, action: 'upsert', record });
          } else if (typeof db !== 'undefined' && typeof db.enqueueSync === 'function') {
            await db.enqueueSync(table, 'upsert', record);
          }
          importedCount++;
        }
      }

      alert(`Imported ${importedCount} records from backup. Tap "Sync Now" to push them to Google Sheets.`);
      if (typeof render === 'function') render();
    } catch (err) {
      alert('Failed to import JSON backup: ' + (err.message || err));
    } finally {
      importInput.value = '';
    }
  });
}
