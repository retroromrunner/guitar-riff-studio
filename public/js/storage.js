// Persistent riff storage: server-side JSON file API with an offline-first
// localStorage mirror that syncs pending changes once the server is reachable.

export const LOCAL_RIFFS_KEY = 'grs.riffs.v1';
export const WORKING_RIFF_KEY = 'grs.working.v1';

export class HttpError extends Error {
  constructor(status, message) {
    super(message || `HTTP ${status}`);
    this.status = status;
    this.name = 'HttpError';
  }
}
export class NetworkError extends Error {
  constructor(message) {
    super(message || 'Network unavailable');
    this.name = 'NetworkError';
  }
}

export function generateId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  if (c && typeof c.getRandomValues === 'function') {
    const b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return 'riff-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function stripLocal(record) {
  const out = {};
  for (const [k, v] of Object.entries(record || {})) {
    if (!k.startsWith('_')) out[k] = v;
  }
  return out;
}

function byUpdatedDesc(a, b) {
  return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
}

export class RiffStoreClient {
  constructor(options = {}) {
    this.base = options.base || '/api/riffs';
    this.timeoutMs = options.timeoutMs || 2500;
    this.storage = options.storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    // Serialises sync passes so concurrent callers (save + online event +
    // library refresh) can never POST/PUT the same pending riff twice.
    this._syncChain = Promise.resolve();
  }

  _readLocal() {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(LOCAL_RIFFS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _writeLocal(list) {
    if (!this.storage) return;
    try { this.storage.setItem(LOCAL_RIFFS_KEY, JSON.stringify(list)); } catch { /* quota */ }
  }

  async _request(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(path, {
        method,
        cache: 'no-store',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      let data = null;
      const text = await res.text();
      if (text) { try { data = JSON.parse(text); } catch { /* non-json */ } }
      if (!res.ok) throw new HttpError(res.status, data?.error || res.statusText || `HTTP ${res.status}`);
      return data;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new NetworkError(err?.message || 'Network unavailable');
    } finally {
      clearTimeout(timer);
    }
  }

  _replaceWithClean(saved) {
    const list = this._readLocal();
    const clean = { ...stripLocal(saved), _pending: false, _isNew: false };
    const idx = list.findIndex((r) => r.id === saved.id);
    if (idx >= 0) list[idx] = clean;
    else list.push(clean);
    this._writeLocal(list);
  }

  /**
   * Push pending offline saves / deletions to the server.
   * Passes are queued on a private promise chain, and each pass keeps going
   * until no pending records remain so changes made while a request is in
   * flight are picked up by the caller that queued behind it.
   */
  _syncPending() {
    const run = this._syncChain.then(() => this._syncPass());
    this._syncChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async _syncPass() {
    for (;;) {
      const pending = this._readLocal().filter((r) => r._pending || r._deleted);
      if (pending.length === 0) return { synced: true };
      for (const rec of pending) {
        try {
          if (rec._deleted) {
            if (!rec._isNew) {
              try { await this._request('DELETE', `${this.base}/${encodeURIComponent(rec.id)}`); }
              catch (err) { if (!(err instanceof HttpError && err.status === 404)) throw err; }
            }
            this._writeLocal(this._readLocal().filter((r) => r.id !== rec.id));
          } else if (rec._isNew) {
            let saved;
            try {
              saved = await this._request('POST', this.base, stripLocal(rec));
            } catch (err) {
              if (err instanceof HttpError && err.status === 409) {
                saved = await this._request('PUT', `${this.base}/${encodeURIComponent(rec.id)}`, stripLocal(rec));
              } else throw err;
            }
            this._replaceWithClean(saved);
          } else {
            try {
              const saved = await this._request('PUT', `${this.base}/${encodeURIComponent(rec.id)}`, stripLocal(rec));
              this._replaceWithClean(saved);
            } catch (err) {
              if (err instanceof HttpError && err.status === 404) {
                const saved = await this._request('POST', this.base, { ...stripLocal(rec), id: rec.id });
                this._replaceWithClean(saved);
              } else throw err;
            }
          }
        } catch (err) {
          if (err instanceof NetworkError) return { synced: false, error: err };
          if (err instanceof HttpError && err.status >= 500) return { synced: false, error: err };
          // A permanently rejected record would block the queue forever: drop its pending flag.
          if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
            const list = this._readLocal();
            const target = list.find((r) => r.id === rec.id);
            if (target) { target._pending = false; this._writeLocal(list); }
            return { synced: false, error: err, rejected: rec.id };
          }
          return { synced: false, error: err };
        }
      }
    }
  }

  /** List saved riffs. Uses the server when reachable, otherwise the local mirror. */
  async list() {
    try { await this._syncPending(); } catch { /* ignore, handled below */ }
    try {
      const data = await this._request('GET', this.base);
      const serverRiffs = (data?.riffs || []).map((r) => ({ ...stripLocal(r), _pending: false, _isNew: false }));
      const local = this._readLocal();
      const pendingLocal = local.filter((r) => r._pending && !r._deleted && !serverRiffs.some((s) => s.id === r.id));
      const merged = [...serverRiffs, ...pendingLocal].sort(byUpdatedDesc);
      this._writeLocal(merged);
      return { riffs: merged, online: true };
    } catch (err) {
      if (err instanceof NetworkError) {
        const local = this._readLocal().filter((r) => !r._deleted).sort(byUpdatedDesc);
        return { riffs: local, online: false };
      }
      const local = this._readLocal().filter((r) => !r._deleted).sort(byUpdatedDesc);
      return { riffs: local, online: true, error: err };
    }
  }

  /**
   * Save a riff locally first, then try to sync it to the server.
   * isNew=true means the riff has never been stored on the server (POST vs PUT).
   */
  async save(riff, { isNew = true } = {}) {
    const id = riff.id || generateId();
    const list = this._readLocal();
    const idx = list.findIndex((r) => r.id === id);
    const existing = idx >= 0 ? list[idx] : null;
    // A riff that was created offline keeps its "never uploaded" flag across
    // further offline edits, so reconnecting uses POST instead of a PUT that
    // would 404.
    const stillNew = existing && existing._pending ? Boolean(existing._isNew) : Boolean(isNew);
    const record = {
      ...stripLocal(riff),
      id,
      updatedAt: new Date().toISOString(),
      _pending: true,
      _isNew: stillNew,
    };
    if (existing) list[idx] = { ...existing, ...record, _deleted: false };
    else list.push(record);
    this._writeLocal(list);

    let synced = false;
    let error = null;
    try {
      const result = await this._syncPending();
      synced = result.synced;
      if (result.error) error = result.error;
    } catch (err) {
      error = err;
    }
    const stored = this._readLocal().find((r) => r.id === id) || record;
    return {
      riff: stripLocal(stored),
      pending: Boolean(stored._pending),
      synced,
      online: !(error instanceof NetworkError),
      error: error ? error.message || String(error) : null,
    };
  }

  /** Delete a saved riff locally and (when possible) on the server. */
  async remove(id) {
    const list = this._readLocal();
    const rec = list.find((r) => r.id === id);
    if (rec && rec._isNew) {
      this._writeLocal(list.filter((r) => r.id !== id));
      return { synced: true, pending: false };
    }
    if (rec) {
      rec._deleted = true;
      rec._pending = true;
      rec._isNew = false;
      this._writeLocal(list);
    } else {
      list.push({ id, _deleted: true, _pending: true, _isNew: false });
      this._writeLocal(list);
    }
    let synced = false;
    try {
      const result = await this._syncPending();
      synced = result.synced;
    } catch { /* offline */ }
    return { synced, pending: !synced };
  }

  async sync() {
    try { return await this._syncPending(); } catch (err) { return { synced: false, error: err }; }
  }

  // Working-copy autosave helpers -------------------------------------------------
  loadWorking() {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(WORKING_RIFF_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  saveWorking(doc) {
    if (!this.storage) return;
    try { this.storage.setItem(WORKING_RIFF_KEY, JSON.stringify(doc)); } catch { /* quota */ }
  }

  clearWorking() {
    if (!this.storage) return;
    try { this.storage.removeItem(WORKING_RIFF_KEY); } catch { /* ignore */ }
  }
}
