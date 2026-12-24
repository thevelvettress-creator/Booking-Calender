const VT_DB_NAME = 'velvet_tress_db_v12';
const VT_STORES = ['customers', 'bookings', 'followups', 'communications', 'staff', 'queue'];

const db = {
  _open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(VT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        for (const name of VT_STORES) {
          if (!d.objectStoreNames.contains(name)) {
            d.createObjectStore(name, { keyPath: 'id' });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async put(storeName, record) {
    const d = await this._open();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(record);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  },
  async getAll(storeName) {
    const d = await this._open();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },
  async enqueueSync(op) {
    const item = {
      id: op.id || ('op_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)),
      table: op.table,
      action: op.action || 'upsert',
      record: op.record,
      createdAt: new Date().toISOString()
    };
    return this.put('queue', item);
  },
  async getQueue() {
    return this.getAll('queue');
  },
  async clearQueueIds(ids) {
    const d = await this._open();
    return new Promise((resolve, reject) => {
      const tx = d.transaction('queue', 'readwrite');
      const store = tx.objectStore('queue');
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }
};
