// store.js: local-first event store for the browser.
//
// Two modes:
// - "server": a TableFlow sync server is reachable (the normal set-up with several tablets).
//   Events go into an outbox (saved on the device) and are pushed when the network is there.
//   Wi-Fi down = the tablet keeps working; the outbox is sent when it comes back.
// - "local": no server (single tablet, demo). Events are applied and saved on the device only.
import * as C from './core.js';
import * as R from './reservations.js';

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
    this.failed = 0; // sends that failed in a row
    this.key = LS.get('key', '');
    this.needsKey = false;
    this.resv = LS.get('resv', null); // today's bookings, a copy (also there when Wi-Fi is down)
    this.resvOut = LS.get('resvOut', []); // arrived / left / no-show, still to be sent
    this.rejected = LS.get('rejected', []); // my events the server refused (shown to staff until dismissed)
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emitChange(info) { this._view = null; for (const fn of this.listeners) fn(info); }

  async init() {
    // Config: from the server if there is one, else the copy that ships with the app.
    let cfg = null;
    if (globalThis.TF_DEMO) { this.mode = 'local'; cfg = globalThis.TF_CONFIG; } // single-file demo build
    // A key can be handed over once in the link (…/?key=…): it is saved and removed from the address bar.
    const urlKey = new URL(location.href).searchParams.get('key');
    if (urlKey) { this.setKey(urlKey); history.replaceState(null, '', location.pathname); }
    if (!cfg && this.mode !== 'local') {
      try {
        const r = await fetch('api/config', { headers: this.headers(), cache: 'no-store' });
        if (r.ok) { cfg = await r.json(); this.mode = 'server'; LS.set('mode', 'server'); }
        else if (r.status === 401) { this.mode = 'server'; this.needsKey = true; }
      } catch { /* offline or no server */ }
    }
    if (!cfg) cfg = LS.get('config', null);
    if (!cfg && this.needsKey) { this.emitChange({}); return; } // the app asks for the key
    if (!cfg) cfg = await (await fetch('data/config.json')).json();
    if (this.mode === 'auto') { this.mode = 'local'; }
    this.config = cfg; LS.set('config', cfg);
    if (!this.base.state) this.base = { seq: 0, state: C.initialState(cfg) };
    // Tablets must be linked with their own key first (manager, in Settings).
    this.needsLink = this.mode === 'server' && cfg.requireDeviceTokens === true && !LS.get('deviceLinked', false);
    if (this.mode === 'server' && !this.needsLink) this.connect();
    this.emitChange({});
  }

  // The menu or settings changed on the server: take over the new config.
  async reloadConfig() {
    try {
      const r = await fetch('api/config', { headers: this.headers(), cache: 'no-store' });
      if (r.ok) { this.config = await r.json(); LS.set('config', this.config); this.configChanged = true; this.emitChange({}); }
    } catch { /* next hello retries */ }
  }

  // Menu editor. With a server the server checks and stores it; on a single tablet it is kept here.
  async saveMenu(changes, managerToken) {
    if (this.mode !== 'server') {
      this.config = changes.reduce((cfg, ch) => C.applyMenuChange(cfg, ch), this.config);
      LS.set('config', this.config); this.emitChange({});
      return;
    }
    const r = await fetch('api/menu', { method: 'POST', headers: this.headers(), body: JSON.stringify({ changes, token: managerToken }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Menu not saved');
    await this.reloadConfig(); this.configChanged = false;
  }

  // A manager links this tablet: the server gives it its own key, bound to its device name.
  async linkDevice(device, managerToken) {
    const r = await fetch('api/devices/enroll', { method: 'POST', headers: this.headers(), body: JSON.stringify({ device, token: managerToken }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not link this tablet');
    this.setKey(j.deviceToken); LS.set('deviceLinked', true); LS.set('deviceLinkedAs', device);
    return j;
  }
  async listDevices(managerToken) {
    const r = await fetch('api/devices/list', { method: 'POST', headers: this.headers(), body: JSON.stringify({ token: managerToken }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not list tablets');
    return j;
  }
  async revokeDevice(device, managerToken) {
    const r = await fetch('api/devices/revoke', { method: 'POST', headers: this.headers(), body: JSON.stringify({ device, token: managerToken }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not revoke');
  }

  // Manager calls to the server (menu import, integration keys). Throws with the server's message.
  async managerCall(pathname, body, managerToken) {
    if (this.mode !== 'server') throw new Error('Needs the Noren OS server: connect first');
    const r = await fetch(pathname, { method: 'POST', headers: this.headers(), body: JSON.stringify({ ...body, token: managerToken }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'The server refused this');
    return j;
  }
  async importMenu(menu, { hideMissing = false, apply = false }, managerToken) {
    const j = await this.managerCall('api/menu/import', { menu, hideMissing, apply }, managerToken);
    if (apply) { await this.reloadConfig(); this.configChanged = false; }
    return j;
  }

  headers() { return this.key ? { 'x-tf-key': this.key, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' }; }

  // Current view = confirmed state + my events that the server has not confirmed yet.
  get state() {
    if (!this._view) this._view = this.outbox.reduce((s, e) => C.apply(this.config, s, e), this.base.state);
    return this._view;
  }

  // Validate against the current view, then record. Throws with a readable message on a mistake.
  // ctx.auth = {staff: token, approver: token}: PIN sessions from the server, sent with the event
  // so the server can check who did it. The server never stores them.
  dispatch(type, payload, ctx) {
    const e = { id: uid(ctx.device), type, at: new Date().toISOString(), device: ctx.device, staff: ctx.staff, ...payload };
    C.check(this.config, this.state, e); // throws => nothing recorded
    if (this.mode === 'server' && ctx.auth && (ctx.auth.staff || ctx.auth.approver)) e.auth = ctx.auth;
    if (this.mode === 'server' && C.sessionNeeded(this.config, this.state, e)) {
      const ok = C.sessionNeeded(this.config, this.state, e) === 'manager' ? (e.auth?.approver || e.auth?.staff) : (e.auth?.staff || e.auth?.approver);
      if (!ok) throw new Error('This needs a PIN check by the server: connect to the network and sign in again');
    }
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
      download(`noren-z${z.zNo}.json`, { z, config: this.config.location });
    }
  }

  async flush() {
    if (this.sending || !this.outbox.length || this.mode !== 'server') return;
    this.sending = true;
    try {
      const batch = this.outbox.slice(0, 50);
      const r = await fetch('api/events', { method: 'POST', headers: this.headers(), body: JSON.stringify({ events: batch }) });
      if (r.status === 401 || r.status === 403) { this.lastError = (await r.json().catch(() => ({}))).error || 'This tablet\'s key was refused: link it again in Settings'; this.authProblem = true; this.emitChange({}); return; }
      if (!r.ok) throw new Error('Server answered ' + r.status);
      const res = await r.json();
      this.failed = 0;
      for (const rej of res.rejected || []) {
        this.lastError = rej.msg;
        // Refused before it reached the log (bad session, bad shape): it will never come back on the
        // stream, so take it out of the outbox and keep it visible for staff.
        const ev = this.outbox.find((x) => x.id === rej.id);
        if (ev && !(res.logged || []).includes(rej.id)) this.noteRejected(ev, rej.msg);
      }
      const drop = new Set((res.rejected || []).filter((x) => !(res.logged || []).includes(x.id)).map((x) => x.id));
      if (drop.size) { this.outbox = this.outbox.filter((x) => !drop.has(x.id)); LS.set('outbox', this.outbox); this.emitChange({}); }
      // Events are removed from the outbox when they come back over the live stream (onEvents).
      // If the stream is down, pull the state instead.
      if (!this.online) await this.pull();
    } catch (err) {
      this.online = false; this.emitChange({});
      this.failed++;
      this.flushSoon(Math.min(15000, 3000 * this.failed));
    } finally { this.sending = false; }
  }

  // One waiting retry at a time. Without this, every failed send and every watchdog round started a
  // chain of its own, and a tablet that was offline for a while kept asking more and more often.
  flushSoon(ms) {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, ms);
  }
  connectSoon(ms) {
    if (this.connectTimer) return;
    this.connectTimer = setTimeout(() => this.connect(), ms);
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
    clearTimeout(this.connectTimer); this.connectTimer = null;
    if (this.es) this.es.close();
    const url = 'api/stream' + (this.key ? '?key=' + encodeURIComponent(this.key) : '');
    const es = new EventSource(url);
    this.es = es;
    es.addEventListener('hello', async (m) => {
      try {
        // The server restarted with another config (new menu, tables, staff): take it over first.
        const v = JSON.parse(m.data || '{}').configVersion;
        if (v && this.config?.configVersion && v !== this.config.configVersion) {
          const r = await fetch('api/config', { headers: this.headers(), cache: 'no-store' });
          if (r.ok) { this.config = await r.json(); LS.set('config', this.config); this.configChanged = true; }
        }
        await this.pull();
        this.online = true;
        // Website orders held back or a broken link to the website: shown as an alert on every tablet.
        fetch('api/health', { headers: this.headers(), cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((h) => { if (h) { this.onlineInfo = h.online ? { held: h.online.held || [], error: h.online.lastError } : null; this.emitChange({}); } }).catch(() => {});
        this.flushReservations().then(() => fetch('api/reservations', { headers: this.headers(), cache: 'no-store' })).then((r) => (r.ok ? r.json() : null)).then((v) => { if (v) this.takeReservations(v); }).catch(() => {});
        // anything still in the outbox that the server already has is harmless: it de-duplicates by id
        this.emitChange({});
        this.flush();
      } catch { /* retry on next hello */ }
    });
    es.onmessage = (m) => this.onEvents(JSON.parse(m.data));
    es.onerror = () => {
      if (this.es !== es) return; // an older stream that was replaced
      this.online = false; this.emitChange({});
      // Browsers give up on some network errors: start a fresh stream after a pause.
      if (es.readyState === EventSource.CLOSED) this.connectSoon(3000);
    };
    if (!this.watchdog) {
      this.watchdog = setInterval(() => {
        // Not online: start a fresh stream. A stream can look open after the network came back while
        // it is dead (seen on Chrome after Wi-Fi drops), so do not trust readyState alone.
        if (this.mode === 'server' && !this.online) this.connect();
        if (this.outbox.length && !this.flushTimer) this.flush();
        if (this.online && this.resvOut.length) this.flushReservations().catch(() => {});
      }, 8000);
    }
  }

  onEvents(events) {
    let st = this.base.state; let seq = this.base.seq; const mine = new Set(this.outbox.map((e) => e.id));
    const sys = [];
    for (const e of events) {
      if (e.type.startsWith('sys.')) {
        sys.push(e);
        if (e.type === 'sys.config' && e.configVersion !== this.config?.configVersion) this.reloadConfig();
        if (e.type === 'sys.reservations') this.takeReservations(e);
        if (e.type === 'sys.online') this.onlineInfo = { held: e.held || [], error: e.error || null };
        continue;
      }
      if (e.seq <= seq) continue;
      if (e.seq !== seq + 1) { this.pull().catch(() => {}); return; } // missed something: resync
      st = C.apply(this.config, st, e); seq = e.seq;
      if (mine.has(e.id)) {
        const err = st.errors?.at(-1);
        if (err && err.id === e.id) { this.lastError = err.msg; this.noteRejected(this.outbox.find((x) => x.id === e.id) || e, err.msg); }
      }
    }
    this.outbox = this.outbox.filter((e) => !events.some((x) => x.id === e.id));
    LS.set('outbox', this.outbox);
    this.base = { seq, state: st }; LS.set('base', this.base);
    this.emitChange({ remote: events, sys });
  }

  // ---------- reservations: a copy of the website's list, see app/reservations.js ----------
  takeReservations(v) {
    this.resv = v.on ? { day: v.day, reservations: v.reservations, error: v.error || null } : null;
    LS.set('resv', this.resv); this.emitChange({});
  }
  get reservations() {
    const now = Date.now(); const list = R.current(this.resv, now);
    if (this.resv && this.resv.day < R.serviceDay(now)) { this.resv = null; LS.set('resv', null); } // yesterday's names go
    return list.map((r) => { const o = this.resvOut.findLast((x) => x.id === r.id); return o ? { ...r, status: o.status, tables: o.tableId != null && !r.tables.includes(String(o.tableId)) ? [String(o.tableId)] : r.tables } : r; });
  }
  setReservation(change) {
    this.resvOut.push({ ...change, day: R.serviceDay(Date.now()) }); LS.set('resvOut', this.resvOut);
    this.emitChange({}); this.flushReservations().catch(() => {});
  }
  async flushReservations() {
    if (this.resvSending || this.mode !== 'server') return;
    this.resvSending = true;
    try {
      while (this.resvOut.length) {
        const { day, ...body } = this.resvOut[0];
        if (day === R.serviceDay(Date.now())) {
          const r = await fetch('api/reservations/status', { method: 'POST', headers: this.headers(), body: JSON.stringify(body) });
          if (r.status === 401 || r.status === 403 || r.status >= 500) return; // try again later
          if (!r.ok) { this.lastError = (await r.json().catch(() => ({}))).error || 'Booking not changed'; }
        }
        this.resvOut.shift(); LS.set('resvOut', this.resvOut);
      }
    } finally { this.resvSending = false; }
  }

  noteRejected(e, msg) {
    if (this.rejected.some((x) => x.id === e.id)) return;
    this.rejected.push({ id: e.id, type: e.type, at: e.at, staff: e.staff, orderId: e.orderId || null, amount: Number.isInteger(e.amount) ? e.amount : null, method: e.method || null, msg });
    this.rejected = this.rejected.slice(-50); LS.set('rejected', this.rejected);
  }
  dismissRejected(id) { this.rejected = this.rejected.filter((x) => x.id !== id); LS.set('rejected', this.rejected); this.emitChange({}); }

  // PIN check on the server. Returns {staff, token}, or {error}. Throws when the server cannot be reached.
  async login(pin) {
    const r = await fetch('api/login', { method: 'POST', headers: this.headers(), body: JSON.stringify({ pin }) });
    const j = await r.json().catch(() => ({}));
    return r.ok ? j : { error: j.error || 'Wrong PIN' };
  }
  logout(token) { if (this.mode === 'server' && token) fetch('api/logout', { method: 'POST', headers: this.headers(), body: JSON.stringify({ token }) }).catch(() => {}); }

  setMode(mode) { LS.set('mode', mode); location.reload(); }
  setKey(k) { this.key = k; LS.set('key', k); LS.set('deviceLinked', false); }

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
