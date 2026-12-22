import {
  openDB, requestPersistentStorage, putRecord, getAll, getSetting, setSetting
} from './db.js';
import { uuid, queueOperation, runSync } from './sync.js';

let syncStatus = navigator.onLine ? 'Setup Required' : 'Offline';
let activeTab = 'dashboard';

function showBanner(msg) {
  const w = document.getElementById('storageWarn');
  if (!w) return;
  w.classList.remove('hidden');
  w.textContent = msg;
}

function updatePill(status) {
  syncStatus = status;
  const pill = document.getElementById('syncPill');
  if (pill) pill.textContent = status;
}

function waLink(phone, text) {
  const digits = String(phone || '').replace(/\D/g, '');
  const intl = digits.length === 10 ? '91' + digits : digits;
  return `https://wa.me/${intl}?text=${encodeURIComponent(text)}`;
}

async function isOwner() {
  try {
    return Boolean(await getSetting('owner_token', ''));
  } catch (_) {
    return false;
  }
}

async function renderDashboard() {
  try {
    const [bookings, followups, customers, queue, owner] = await Promise.all([
      getAll('bookings'), getAll('followups'), getAll('customers'), getAll('sync_queue'), isOwner()
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const todayBookings = bookings.filter(b => !b.is_deleted && b.date === today).length;
    const dueFollowups = followups.filter(f => !f.is_deleted && f.status !== 'Completed' && f.scheduled_date <= today).length;

    document.getElementById('view-dashboard').innerHTML = `
      <div class="card">
        <div class="grid-2">
          <div class="stat"><strong>${todayBookings}</strong>Today's Bookings</div>
          <div class="stat"><strong>${dueFollowups}</strong>Due Follow-ups</div>
          <div class="stat"><strong>${customers.filter(c => !c.is_deleted).length}</strong>Customers</div>
          <div class="stat"><strong>${queue.length}</strong>Pending Sync</div>
        </div>
      </div>
      <div class="card">
        <strong>Access Mode:</strong> ${owner ? 'Owner (Full Access)' : 'View-Only Device'}
        <p style="margin:6px 0 0;font-size:13px;color:var(--muted)">
          Tap <strong>Sync & Settings</strong> below to paste your Google Apps Script <code>/exec</code> URL.
        </p>
        <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-gold" id="dashSyncBtn">Sync Now</button>
          <button class="btn btn-outline" id="goSettingsBtn">Open Sync & Settings</button>
        </div>
      </div>`;
    document.getElementById('dashSyncBtn').onclick = () => runSync(updatePill).then(renderActive);
    document.getElementById('goSettingsBtn').onclick = () => switchTab('sync');
  } catch (err) {
    showBanner('Dashboard error: ' + err.message);
  }
}

async function renderBookings() {
  try {
    const [bookings, owner] = await Promise.all([getAll('bookings'), isOwner()]);
    const list = bookings.filter(b => !b.is_deleted).sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time));

    const formHtml = owner ? `
      <div class="card">
        <h3 style="margin-top:0">New Booking</h3>
        <form id="bookingForm">
          <input name="customer_name" placeholder="Customer name" required />
          <input name="phone" placeholder="Phone number" required />
          <input name="service" placeholder="Service (e.g. Bridal Makeup, Hair Spa)" required />
          <div class="grid-2">
            <input name="date" type="date" required />
            <input name="start_time" type="time" required />
          </div>
          <div class="grid-2">
            <input name="duration_min" type="number" value="60" placeholder="Duration (mins)" />
            <input name="staff" placeholder="Staff member" />
          </div>
          <div class="grid-2">
            <select name="stage">
              <option>New Enquiry</option><option>Booked</option><option>Completed</option>
              <option>Cancelled</option><option>No-show</option>
            </select>
            <select name="probability">
              <option value="Green">Green — Confirmed</option>
              <option value="Red">Red — High possibility</option>
              <option value="Yellow">Yellow — Uncertain</option>
            </select>
          </div>
          <textarea name="notes" placeholder="Notes"></textarea>
          <button class="btn" type="submit">Save Booking</button>
        </form>
      </div>` : `<div class="warn-banner">View-only mode: open <strong>Sync & Settings</strong> and unlock Owner Mode to add or edit bookings.</div>`;

    const rowsHtml = list.map(b => `
      <div class="card">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${b.booking_code || b.record_id.slice(0, 8)} — ${b.customer_name}</strong>
          <span class="badge prob-${b.probability || 'Green'}">${b.probability || 'Green'}</span>
        </div>
        <div style="font-size:13px;margin:4px 0">${b.service} • ${b.date} ${b.start_time} (${b.duration_min || 60}m) • ${b.staff || 'Unassigned'}</div>
        <div style="font-size:12px;color:var(--muted)">Stage: ${b.stage} | Rev: ${b.revision || 1}</div>
        <div style="margin-top:8px;display:flex;gap:8px">
          <a class="btn btn-outline" href="tel:${b.phone}">Call</a>
          <a class="btn btn-gold" target="_blank" href="${waLink(b.phone, `Hello ${b.customer_name}, confirming your ${b.service} appointment at THE VELVET TRESS on ${b.date} at ${b.start_time}.`)}">WhatsApp</a>
        </div>
      </div>`).join('') || '<div class="card">No bookings yet.</div>';

    document.getElementById('view-bookings').innerHTML = formHtml + rowsHtml;
    const form = document.getElementById('bookingForm');
    if (form) {
      form.onsubmit = async e => {
        e.preventDefault();
        const fd = new FormData(form);
        const id = uuid();
        const code = 'VT-BK-' + String(bookings.length + 1).padStart(5, '0');
        const now = new Date().toISOString();
        const record = {
          record_id: id,
          booking_code: code,
          revision: 1,
          customer_name: fd.get('customer_name'),
          phone: fd.get('phone'),
          service: fd.get('service'),
          date: fd.get('date'),
          start_time: fd.get('start_time'),
          duration_min: Number(fd.get('duration_min')) || 60,
          staff: fd.get('staff'),
          stage: fd.get('stage'),
          probability: fd.get('probability'),
          notes: fd.get('notes'),
          created_at: now,
          updated_at: now,
          source: 'PWA',
          is_deleted: false
        };
        await putRecord('bookings', record);
        await queueOperation('bookings', id, 0, record);
        updatePill('Pending Sync');
        form.reset();
        await runSync(updatePill);
        renderBookings();
      };
    }
  } catch (err) {
    showBanner('Bookings error: ' + err.message);
  }
}

async function renderFollowups() {
  try {
    const [followups, owner] = await Promise.all([getAll('followups'), isOwner()]);
    const pending = followups.filter(f => !f.is_deleted && f.status !== 'Completed');
    const html = (owner ? `
      <div class="card">
        <h3 style="margin-top:0">New Follow-up</h3>
        <form id="fuForm">
          <input name="customer_name" placeholder="Customer name" required />
          <input name="phone" placeholder="Phone number" required />
          <div class="grid-2">
            <input name="scheduled_date" type="date" required />
            <input name="scheduled_time" type="time" />
          </div>
          <textarea name="notes" placeholder="Follow-up notes"></textarea>
          <button class="btn" type="submit">Add Follow-up</button>
        </form>
      </div>` : `<div class="warn-banner">View-only mode: open <strong>Sync & Settings</strong> and unlock Owner Mode to add follow-ups.</div>`) + pending.map(f => `
      <div class="card">
        <strong>${f.customer_name}</strong> (${f.scheduled_date} ${f.scheduled_time || ''})
        <div style="font-size:13px;margin:4px 0">${f.notes || ''}</div>
        <div style="display:flex;gap:8px;margin-top:6px">
          <a class="btn btn-outline" href="tel:${f.phone}">Call</a>
          <a class="btn btn-gold" target="_blank" href="${waLink(f.phone, `Hello ${f.customer_name}, following up from THE VELVET TRESS, PhoneX Mall Rewari.`)}">WhatsApp</a>
        </div>
      </div>`).join('');

    document.getElementById('view-followups').innerHTML = html || '<div class="card">No active follow-ups.</div>';
    const form = document.getElementById('fuForm');
    if (form) {
      form.onsubmit = async e => {
        e.preventDefault();
        const fd = new FormData(form);
        const id = uuid();
        const now = new Date().toISOString();
        const rec = {
          record_id: id, revision: 1,
          customer_name: fd.get('customer_name'), phone: fd.get('phone'),
          scheduled_date: fd.get('scheduled_date'), scheduled_time: fd.get('scheduled_time'),
          status: 'Pending', notes: fd.get('notes'), created_at: now, updated_at: now, is_deleted: false
        };
        await putRecord('followups', rec);
        await queueOperation('followups', id, 0, rec);
        form.reset();
        await runSync(updatePill);
        renderFollowups();
      };
    }
  } catch (err) {
    showBanner('Follow-ups error: ' + err.message);
  }
}

async function renderCustomers() {
  try {
    const customers = (await getAll('customers')).filter(c => !c.is_deleted);
    document.getElementById('view-customers').innerHTML = `
      <div class="card">
        <h3 style="margin-top:0">Customers (${customers.length})</h3>
        ${customers.map(c => `<div style="padding:8px 0;border-bottom:1px solid var(--border)"><strong>${c.name}</strong> — ${c.phone}</div>`).join('') || 'No customers synced yet.'}
      </div>`;
  } catch (err) {
    showBanner('Customers error: ' + err.message);
  }
}

async function renderSync() {
  try {
    const [url, lastSync, queue, conflicts, owner] = await Promise.all([
      getSetting('apps_script_url', ''), getSetting('last_sync_at', 'Never'),
      getAll('sync_queue'), getAll('conflicts'), isOwner()
    ]);

    document.getElementById('view-sync').innerHTML = `
      <div class="card">
        <h3 style="margin-top:0">Synchronisation Status</h3>
        <p><strong>Status:</strong> ${syncStatus}<br>
           <strong>Last Sync:</strong> ${lastSync}<br>
           <strong>Pending Operations:</strong> ${queue.length}<br>
           <strong>Conflicts:</strong> ${conflicts.length}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn btn-gold" id="syncNowBtn">Sync Now</button>
          <button class="btn btn-outline" id="exportBtn">Export JSON Backup</button>
        </div>
      </div>
      <div class="card">
        <h3 style="margin-top:0">Connection & Owner Auth</h3>
        <label style="font-size:12px;color:var(--muted)">Paste Google Apps Script Web App URL (ends in /exec):</label>
        <input id="apiUrlInput" value="${url}" placeholder="https://script.google.com/macros/s/.../exec" />
        <label style="font-size:12px;color:var(--muted)">View Key (optional, for staff devices):</label>
        <input id="viewKeyInput" placeholder="View Key" />
        <label style="font-size:12px;color:var(--muted)">Owner Passphrase (iPhone only):</label>
        <input id="ownerPinInput" type="password" placeholder="Owner Passphrase" />
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" id="saveConnBtn">Save URL</button>
          <button class="btn btn-gold" id="loginOwnerBtn">${owner ? 'Re-authenticate Owner' : 'Unlock Owner Mode'}</button>
        </div>
      </div>`;

    document.getElementById('syncNowBtn').onclick = () => runSync(updatePill).then(renderSync);
    document.getElementById('saveConnBtn').onclick = async () => {
      await setSetting('apps_script_url', document.getElementById('apiUrlInput').value.trim());
      await setSetting('view_key', document.getElementById('viewKeyInput').value.trim());
      alert('Saved.');
    };
    document.getElementById('loginOwnerBtn').onclick = async () => {
      const apiUrl = document.getElementById('apiUrlInput').value.trim();
      const pin = document.getElementById('ownerPinInput').value;
      if (!apiUrl || !pin) return alert('Enter Apps Script URL and Owner Passphrase.');
      await setSetting('apps_script_url', apiUrl);
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ action: 'login_owner', pin })
      });
      const data = await res.json();
      if (data.ok && data.token) {
        await setSetting('owner_token', data.token);
        alert('Owner access enabled on this device.');
        renderSync();
      } else {
        alert(data.error || 'Authentication failed.');
      }
    };
    document.getElementById('exportBtn').onclick = async () => {
      const snapshot = {
        exported_at: new Date().toISOString(),
        customers: await getAll('customers'),
        bookings: await getAll('bookings'),
        followups: await getAll('followups'),
        communications: await getAll('communications'),
        staff: await getAll('staff')
      };
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `velvet-tress-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
    };
  } catch (err) {
    showBanner('Sync & Settings error: ' + err.message);
  }
}

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('main section').forEach(s => s.classList.add('hidden'));
  const target = document.getElementById('view-' + activeTab);
  if (target) target.classList.remove('hidden');
  document.querySelectorAll('nav.bottom-nav button').forEach(b => {
    b.classList.toggle('active', b.dataset.tab === activeTab);
  });
  renderActive();
}

function renderActive() {
  if (activeTab === 'dashboard') renderDashboard();
  if (activeTab === 'bookings') renderBookings();
  if (activeTab === 'followups') renderFollowups();
  if (activeTab === 'customers') renderCustomers();
  if (activeTab === 'sync') renderSync();
}

document.querySelectorAll('nav.bottom-nav button').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

window.addEventListener('online', () => { updatePill('Syncing'); runSync(updatePill); });
window.addEventListener('offline', () => updatePill('Offline'));

(async function init() {
  try {
    await openDB();
  } catch (err) {
    showBanner('IndexedDB error: ' + err.message);
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  try {
    const storage = await requestPersistentStorage();
    if (!storage.persisted) {
      showBanner('Note: Browser persistent storage was not granted. Install via Share → Add to Home Screen and export regular JSON backups.');
    }
  } catch (_) {}
  switchTab('dashboard');
  runSync(updatePill);
})();
