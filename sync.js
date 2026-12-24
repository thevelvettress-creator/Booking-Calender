const syncClient = {
  getConfig() {
    return {
      execUrl: localStorage.getItem('vt_exec_url') || '',
      ownerToken: localStorage.getItem('vt_owner_token') || '',
      lastSync: localStorage.getItem('vt_last_sync') || ''
    };
  },
  setConfig(partial) {
    if (typeof partial.execUrl === 'string') localStorage.setItem('vt_exec_url', partial.execUrl.trim());
    if (typeof partial.ownerToken === 'string') localStorage.setItem('vt_owner_token', partial.ownerToken.trim());
    if (typeof partial.lastSync === 'string') localStorage.setItem('vt_last_sync', partial.lastSync);
  },
  async syncNow() {
    const cfg = this.getConfig();
    if (!cfg.execUrl) {
      return { ok: false, error: 'Setup Required: save your /exec Web App URL first.' };
    }
    const queue = await db.getQueue();
    try {
      const res = await fetch(cfg.execUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'sync',
          token: cfg.ownerToken || undefined,
          operations: queue
        })
      });
      const data = await res.json().catch(() => ({ ok: res.ok }));
      if (data && data.ok !== false) {
        if (Array.isArray(data.applied) && data.applied.length) {
          await db.clearQueueIds(data.applied);
        } else if (queue.length && data.ok === true) {
          await db.clearQueueIds(queue.map((q) => q.id));
        }
        const now = new Date().toISOString();
        this.setConfig({ lastSync: now });
        return { ok: true, lastSync: now, data };
      }
      return { ok: false, error: (data && data.error) || 'Sync Failed' };
    } catch (err) {
      return { ok: false, error: err.message || 'Network error during sync' };
    }
  }
};
