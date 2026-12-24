let activeTab = 'hub';

function updateBadge(text) {
  const badge = document.getElementById('sync-status-badge');
  if (badge) badge.textContent = text;
}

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
          await db.put(table, record);
          await db.enqueueSync({ table, action: 'upsert', record });
          importedCount++;
        }
      }

      alert(`Imported ${importedCount} records from backup. Tap "Sync Now" to push them to Google Sheets.`);
      await render();
    } catch (err) {
      alert('Failed to import JSON backup: ' + (err.message || err));
    } finally {
      importInput.value = '';
    }
  });
}

async function exportJsonBackup() {
  const tables = ['customers', 'bookings', 'followups', 'communications', 'staff'];
  const payload = { exportedAt: new Date().toISOString(), version: 'v12-tabs', data: {} };
  for (const t of tables) {
    payload.data[t] = await db.getAll(t);
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `velvet-tress-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function render() {
  const root = document.getElementById('app-root');
  if (!root) return;

  const cfg = syncClient.getConfig();
  const queue = await db.getQueue();
  updateBadge(cfg.execUrl ? (cfg.lastSync ? 'Synced' : 'Pending Sync') : 'Setup Required');

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeTab);
  });

  if (activeTab === 'hub') {
    const orbitTabs = [
      { id: 'bookings', label: 'Bookings', angle: '0deg' },
      { id: 'customers', label: 'Customers', angle: '90deg' },
      { id: 'settings', label: 'Settings', angle: '180deg' },
      { id: 'hub', label: 'Hub', angle: '270deg' }
    ];

    root.innerHTML = `
      <section class="card">
        <h2>Booking Hub</h2>
        <div class="hub-wheel-wrap">
          <div class="circular-tabs-ring" aria-label="Circular Hub Tabs">
            ${orbitTabs.map((t) => `
              <button
                type="button"
                class="orbit-tab ${t.id === activeTab ? 'active' : ''}"
                data-tab="${t.id}"
                style="--angle:${t.angle}"
              >
                <span class="orbit-tab-label">${t.label}</span>
              </button>
            `).join('')}
          </div>
          <img src="./vt-logo.png" alt="Central Logo" class="central-logo wheel-center-logo" />
        </div>
        <p>Pending Operations: <strong>${queue.length}</strong></p>
      </section>
    `;

    root.querySelectorAll('.orbit-tab').forEach((btn) => {
      btn.addEventListener('click', async () => {
        activeTab = btn.dataset.tab || 'hub';
        await render();
      });
    });
    return;
  }

  if (activeTab === 'bookings') {
    const bookings = await db.getAll('bookings');
    root.innerHTML = `
      <section class="card">
        <h2>Bookings (${bookings.length})</h2>
        ${bookings.length ? bookings.map((b) => `<p><strong>${b.clientName || b.id}</strong> — ${b.date || ''}</p>`).join('') : '<p>No local bookings yet. Use Import JSON Backup in Settings.</p>'}
      </section>
    `;
    return;
  }

  if (activeTab === 'customers') {
    const customers = await db.getAll('customers');
    root.innerHTML = `
      <section class="card">
        <h2>Customers (${customers.length})</h2>
        ${customers.length ? customers.map((c) => `<p>${c.name || c.id}</p>`).join('') : '<p>No customers loaded.</p>'}
      </section>
    `;
    return;
  }

  root.innerHTML = `
    <section class="card">
      <h2>Sync & Settings</h2>
      <div class="field-row">
        <label for="exec-url-input">Google Apps Script Web App URL (/exec)</label>
        <input id="exec-url-input" type="url" value="${cfg.execUrl}" placeholder="https://script.google.com/macros/s/.../exec" />
      </div>
      <div class="field-row">
        <label for="owner-pin-input">Owner Passphrase / Token (optional for view-only)</label>
        <input id="owner-pin-input" type="password" value="${cfg.ownerToken}" placeholder="Leave blank for view-only" />
      </div>
      <div class="backup-actions">
        <button type="button" id="btn-save-sync" class="btn-secondary">Save URL</button>
        <button type="button" id="btn-sync-now" class="btn-primary">Sync Now</button>
        <button type="button" id="btn-export-json" class="btn-secondary">Export JSON Backup</button>
        <button type="button" id="btn-import-json" class="btn-secondary">Import JSON Backup</button>
        <input type="file" id="input-import-json" accept=".json,application/json" style="display:none" />
      </div>
      <p style="margin-top:12px;">Pending Operations: <strong>${queue.length}</strong> | Last Sync: <strong>${cfg.lastSync || 'Never'}</strong></p>
    </section>
  `;

  document.getElementById('btn-save-sync')?.addEventListener('click', async () => {
    const execUrl = document.getElementById('exec-url-input')?.value || '';
    const ownerToken = document.getElementById('owner-pin-input')?.value || '';
    syncClient.setConfig({ execUrl, ownerToken });
    alert('Sync settings saved.');
    await render();
  });

  document.getElementById('btn-sync-now')?.addEventListener('click', async () => {
    const res = await syncClient.syncNow();
    alert(res.ok ? 'Sync complete.' : (res.error || 'Sync Failed'));
    await render();
  });

  document.getElementById('btn-export-json')?.addEventListener('click', exportJsonBackup);
  attachImportJsonHandler();
}

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    activeTab = btn.dataset.tab || 'hub';
    await render();
  });
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js?v=13').catch(() => {});
  });
}

window.addEventListener('DOMContentLoaded', render);
