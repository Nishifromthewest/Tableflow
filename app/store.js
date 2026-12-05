// store.js: local-first event store for the browser.
//
// Two modes:
// - "server": a TableFlow sync server is reachable (the normal set-up with several tablets).
//   Events go into an outbox (saved on the device) and are pushed when the network is there.
//   Wi-Fi down = the tablet keeps working; the outbox is sent when it comes back.
// - "local": no server (single tablet, demo). Events are applied and saved on the device only.
import * as C from './core.js';

const LS = {
  get: (k, d) => { try { const v = localStorage.getItem('tf.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem('tf.' + k, JSON.stringify(v)); return true; } catch (e) { console.error('Storage full?', e); return false; } },
};
export { LS };

export class Store {
  constructor() {
    this.listeners = new Set();
    this.config = null;
    this.mode = LS.get('mode', 'auto'); // auto | server | local
    this.base = LS.get('base', { seq: 0, state: null }); // last confirmed state
    this.outbox = LS.get('outbox', []);
    this.online = false;
    this.lastError = null;
    this.sending = false;
    this.key = LS.get('key', '');
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emitChange(info) { this._view = null; for (const fn of this.listeners) fn(info); }

  async init() {
    // Config: from the server if there is one, else the copy that ships with the app.
    let cfg = null;
    if (globalThis.TF_DEMO) { this.mode = 'local'; cfg = globalThis.TF_CONFIG; } // single-file demo build
    if (!cfg && this.mode !== 'local') {
      try {
        const r = await fetch('api/config', { headers: this.headers(), cache: 'no-store' });
        if (r.ok) { cfg = await r.json(); this.mode = 'server'; LS.set('mode', 'server'); }
      } catch { /* offline or no server */ }
    }
    if (!cfg) cfg = LS.get('config', null);
    if (!cfg) cfg = await (await fetch('data/config.json')).json();
    if (this.mode === 'auto') { this.mode = 'local'; }
    this.config = cfg; LS.set('config', cfg);
    if (!this.base.state) this.base = { seq: 0, state: C.initialState(cfg) };
    if (this.mode === 'server') this.connect();
    this.emitChange({});
  }

  headers() { return this.key ? { 'x-tf-key': this.key, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' }; }

  // Current view = confirmed state + my events that the server has not confirmed yet.
  get state() {
    if (!this._view) this._view = this.outbox.reduce((s, e) => C.apply(this.config, s, e), this.base.state);
    return this._view;
  }

  // Validate against the current view, then record. Throws with a readable message on a mistake.
  dispatch(type, payload, ctx) {
    const e = { id: uid(ctx.device), type, at: new Date().toISOString(), device: ctx.device, staff: ctx.staff, ...payload };
    C.check(this.config, this.state, e); // throws => nothing recorded
    if (this.mode === 'local') {
      this.base = { seq: this.base.seq + 1, state: C.apply(this.config, this.base.state, e) };
      if (!LS.set('base', this.base) && !globalThis.TF_DEMO) throw new Error('Device storage is full: export and close the day');
      this.afterLocal(e);
    } else {
      this.outbox.push(e); LS.set('outbox', this.outbox);
      this.flush();
    }
    this.emitChange({ local: e });
    return e;
  }

  afterLocal(e) {
    if (e.type === 'day.close') {
      // No server to archive on: download the closed day so nothing is lost.
      const z = this.base.state.zReports.at(-1);
      download(`tableflow-z${z.zNo}.json`, { z, config: this.config.location });
    }
  }

  async flush() {
    if (this.sending || !this.outbox.length || this.mode !== 'server') return;
    this.sending = true;
    try {
      const batch = this.outbox.slice(0, 50);
      const r = await fetch('api/events', { method: 'POST', headers: this.headers(), body: JSON.stringify({ events: batch }) });
      if (!r.ok) throw new Error('Server answered ' + r.status);
      const res = await r.json();
      for (const rej of res.rejected || []) this.lastError = rej.msg;
      // Events are removed from the outbox when they come back over the live stream (onEvents).
      // If the stream is down, pull the state instead.
      if (!this.online) await this.pull();
    } catch (err) {
      this.online = false; this.emitChange({});
      setTimeout(() => this.flush(), 3000);
    } finally { this.sending = false; }
  }

  async pull() {
    // Tell the server which of my events I still hold, so the ones it already has are not applied twice.
    const ids = this.outbox.map((e) => e.id).join(',');
    const r = await fetch('api/state?ids=' + encodeURIComponent(ids), { headers: this.headers(), cache: 'no-store' });
    if (!r.ok) throw new Error('No state');
    const { seq, state, known = [] } = await r.json();
    const k = new Set(known);
    this.outbox = this.outbox.filter((e) => !k.has(e.id));
    LS.set('outbox', this.outbox);
    this.base = { seq, state };
    LS.set('base', this.base);
    this.emitChange({});
  }

  connect() {
    if (this.es) this.es.close();
    const url = 'api/stream' + (this.key ? '?key=' + encodeURIComponent(this.key) : '');
    const es = new EventSource(url);
    this.es = es;
    es.addEventListener('hello', async () => {
      try {
        await this.pull();
        this.online = true;
        // anything still in the outbox that the server already has is harmless: it de-duplicates by id
        this.emitChange({});
        this.flush();
      } catch { /* retry on next hello */ }
    });
    es.onmessage = (m) => this.onEvents(JSON.parse(m.data));
    es.onerror = () => {
      this.online = false; this.emitChange({});
      // Browsers give up on some network errors: start a fresh stream after a pause.
      if (es.readyState === EventSource.CLOSED) setTimeout(() => this.connect(), 3000);
    };
    if (!this.watchdog) {
      this.watchdog = setInterval(() => {
        if (this.mode === 'server' && !this.online && (!this.es || this.es.readyState !== EventSource.OPEN)) this.connect();
        if (this.outbox.length) this.flush();
      }, 8000);
    }
  }

  onEvents(events) {
    let st = this.base.state; let seq = this.base.seq; const mine = new Set(this.outbox.map((e) => e.id));
    const sys = [];
    for (const e of events) {
      if (e.type.startsWith('sys.')) { sys.push(e); continue; }
      if (e.seq <= seq) continue;
      if (e.seq !== seq + 1) { this.pull().catch(() => {}); return; } // missed something: resync
      st = C.apply(this.config, st, e); seq = e.seq;
      if (mine.has(e.id)) {
        const err = st.errors?.at(-1);
        if (err && err.id === e.id) this.lastError = err.msg;
      }
    }
    this.outbox = this.outbox.filter((e) => !events.some((x) => x.id === e.id));
    LS.set('outbox', this.outbox);
    this.base = { seq, state: st }; LS.set('base', this.base);
    this.emitChange({ remote: events, sys });
  }

  setMode(mode) { LS.set('mode', mode); location.reload(); }
  setKey(k) { this.key = k; LS.set('key', k); }

  resetDevice() {
    for (const k of Object.keys(localStorage)) if (k.startsWith('tf.') && k !== 'tf.device') localStorage.removeItem(k);
    location.reload();
  }
}

let counter = 0;
export function uid(prefix = 'x') {
  counter = (counter + 1) % 1296;
  return `${prefix}-${Date.now().toString(36)}-${counter.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function download(name, data) {
  if (globalThis.TF_DEMO) { globalThis.dispatchEvent(new CustomEvent('tf-download', { detail: { name, data } })); return; }
  const blob = new Blob([typeof data === 'string' ? data : JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
