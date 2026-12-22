import { getAll, putRecord, deleteRecord, getSetting, setSetting } from './db.js';

export function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : 'vt-' + Date.now() + '-' + Math.random().toString(36).slice(2);
}

export async function queueOperation(entity_type, record_id, base_revision, payload) {
  const op = {
    operation_id: uuid(),
    entity_type,
    record_id,
    base_revision,
    payload,
    attempts: 0,
    next_retry_at: 0,
    status: 'PENDING',
    created_at: new Date().toISOString()
  };
  await putRecord('sync_queue', op);
  return op;
}

export async function runSync(onStatus) {
  const apiUrl = await getSetting('apps_script_url', '');
  if (!apiUrl) { onStatus && onStatus('Setup Required'); return; }
  if (!navigator.onLine) { onStatus && onStatus('Offline'); return; }

  const token = await getSetting('owner_token', '');
  const viewKey = await getSetting('view_key', '');
  const role = token ? 'owner' : 'viewer';
  onStatus && onStatus('Syncing');

  // Direction A: Push pending ops (Owner only)
  if (role === 'owner') {
    const queue = await getAll('sync_queue');
    const due = queue.filter(op => op.status !== 'SYNCED' && Date.now() >= (op.next_retry_at || 0));
    if (due.length > 0) {
      try {
        const res = await fetch(apiUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'push_ops', token, operations: due })
        });
        const data = await res.json();
        if (data.ok && Array.isArray(data.results)) {
          for (const r of data.results) {
            const orig = due.find(o => o.operation_id === r.operation_id);
            if (!orig) continue;
            if (r.status === 'SYNCED') {
              await deleteRecord('sync_queue', r.operation_id);
            } else if (r.status === 'CONFLICT') {
              await putRecord('conflicts', {
                record_id: r.record_id,
                entity_type: orig.entity_type,
                local_version: orig.payload,
                server_version: r.server_record,
                detected_at: new Date().toISOString()
              });
              orig.status = 'CONFLICT';
              await putRecord('sync_queue', orig);
            } else {
              orig.attempts = (orig.attempts || 0) + 1;
              orig.status = 'FAILED';
              orig.last_error = r.error || 'Unknown error';
              orig.next_retry_at = Date.now() + Math.min(300000, 2000 * Math.pow(2, orig.attempts));
              await putRecord('sync_queue', orig);
            }
          }
        }
      } catch (err) {
        for (const orig of due) {
          orig.attempts = (orig.attempts || 0) + 1;
          orig.status = 'FAILED';
          orig.last_error = String(err);
          orig.next_retry_at = Date.now() + Math.min(300000, 2000 * Math.pow(2, orig.attempts));
          await putRecord('sync_queue', orig);
        }
      }
    }
  }

  // Direction B: Pull changes from Google Sheets
  try {
    const lastSync = await getSetting('last_sync_at', '');
    const res = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'pull', token, viewKey, since: lastSync })
    });
    const data = await res.json();
    if (data.ok && data.data) {
      for (const store of ['customers', 'bookings', 'followups', 'communications', 'staff']) {
        const rows = data.data[store] || [];
        for (const row of rows) {
          if (!row.record_id) continue;
          await putRecord(store, row);
        }
      }
      await setSetting('last_sync_at', data.server_time || new Date().toISOString());
    }
  } catch (_) {}

  const remaining = await getAll('sync_queue');
  const conflicts = await getAll('conflicts');
  if (conflicts.length > 0) onStatus && onStatus('Conflict Detected');
  else if (remaining.some(o => o.status === 'FAILED')) onStatus && onStatus('Sync Failed');
  else if (remaining.length > 0) onStatus && onStatus('Pending Sync');
  else onStatus && onStatus('Synced');
}
