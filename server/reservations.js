// reservations.js: show the website's bookings of today on the floor plan, and send back who arrived.
//
// The website owns the bookings (guests book there day and night, also when this PC is off). TableFlow
// asks for today's list every minute and replaces its copy. It is a mirror, not part of the event log:
// see docs/reservations.md for why.
//
// Turned on per restaurant by a file <tenant folder>/reservations.json (never in git, it holds a key):
//   { "url": "https://site/staff/api/tableflow-reservations.php", "key": "<the website's pull key>", "everyMs": 60000 }
// The copy, the statuses still to send and which order belongs to which booking: reservations-today.json.
import fs from 'node:fs';
import path from 'node:path';
import { current, serviceDay } from '../app/reservations.js';

const STATUSES = new Set(['ok', 'in', 'done', 'noshow']);
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

export function readReservationsConfig(dir) {
  const f = path.join(dir, 'reservations.json');
  if (!fs.existsSync(f)) return null;
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  let u; try { u = new URL(c.url); } catch { throw new Error('reservations.json: url is not a URL'); }
  if (u.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) throw new Error('reservations.json: url must use https');
  if (typeof c.key !== 'string' || c.key.length < 16) throw new Error('reservations.json: key is missing or too short');
  return { url: c.url, key: c.key, everyMs: Math.max(15000, Number(c.everyMs) || 60000) };
}

// Only the fields the floor plan uses, with sane sizes: the website is another system.
function clean(r) {
  if (!r || typeof r.id !== 'string' || !r.id || r.id.length > 60 || Number.isNaN(Date.parse(r.at)) || !['ok', 'in', 'done', 'noshow', 'wait'].includes(r.status)) return null;
  return { id: r.id, at: r.at, until: Number.isNaN(Date.parse(r.until)) ? r.at : r.until, guests: Math.min(999, Math.max(1, Math.trunc(Number(r.guests)) || 1)), name: str(r.name, 60),
    tables: (Array.isArray(r.tables) ? r.tables : []).slice(0, 20).map((x) => String(x).slice(0, 10)), status: r.status, note: str(r.note, 500) };
}

export function startReservations(t, cfg, { fetch = globalThis.fetch, log = console, now = () => Date.now(), autoStart = true } = {}) {
  const FILE = path.join(t.dir, 'reservations-today.json');
  const st = Object.assign({ mirror: null, queue: {}, links: {} }, (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } })());
  const info = { lastOkAt: null, lastError: null };
  const headers = { Authorization: `Bearer ${cfg.key}`, Accept: 'application/json' };
  const save = () => { fs.writeFileSync(FILE + '.tmp', JSON.stringify(st), { mode: 0o600 }); fs.renameSync(FILE + '.tmp', FILE); };

  // What the tablets see: the website's list with the statuses that still have to be sent on top.
  function view() {
    const reservations = current(st.mirror, now()).map((r) => { const q = st.queue[r.id]; return q ? { ...r, status: q.status, tables: q.tables || r.tables } : r; });
    return { on: true, day: serviceDay(now()), reservations, error: info.lastError };
  }
  let lastSig = '';
  const tell = () => {
    const v = view(); const sig = JSON.stringify(v);
    if (sig !== lastSig) { lastSig = sig; t.broadcast([{ id: 'sys-res-' + now(), type: 'sys.reservations', ...v, at: new Date(now()).toISOString() }]); }
  };

  // A tablet says: they arrived, they left, they did not come. Kept here until the website has it.
  function setStatus({ id, status, tableId, orderId } = {}) {
    if (!STATUSES.has(status)) return { error: 'Unknown status' };
    const r = view().reservations.find((x) => x.id === id);
    if (!r || r.status === 'wait') return { error: 'This booking is no longer on today\'s list' };
    if (tableId != null && !(t.config.tables || []).some((x) => x.id === tableId)) return { error: 'Unknown table' };
    // Seated at a table outside the booking: tell the website, so it does not offer that table online.
    const tables = tableId != null && !r.tables.includes(String(tableId)) ? [String(tableId)] : st.queue[id]?.tables;
    st.queue[id] = { status, day: serviceDay(now()), ...(tables ? { tables } : {}) };
    if (status === 'in' && typeof orderId === 'string') st.links[id] = { orderId: orderId.slice(0, 80), seen: false };
    else delete st.links[id];
    save(); tell();
    if (autoStart) tick();
    return { ok: true };
  }

  // The bill of a booked party was closed: they left, so the website can give the table away again.
  // An order that was cancelled (opened on the wrong table) puts the party back on the list.
  function freeTables() {
    for (const [id, l] of Object.entries(st.links)) {
      const o = t.state.orders[l.orderId];
      if (o?.status === 'open') { l.seen = true; continue; }
      if (!o && !l.seen) continue; // the order is still on its way from a tablet that is offline
      st.queue[id] = { ...st.queue[id], status: o?.status === 'cancelled' ? 'ok' : 'done', day: serviceDay(now()) }; delete st.links[id];
    }
  }

  async function push() {
    const today = serviceDay(now());
    for (const [id, q] of Object.entries(st.queue)) {
      if (q.day < today) { delete st.queue[id]; continue; } // the website closes old bookings itself
      const res = await fetch(cfg.url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ id, status: q.status, ...(q.tables ? { tables: q.tables } : {}) }), signal: AbortSignal.timeout(10000) });
      // 404/422: cancelled or unknown there. Sending it again will not help.
      if (!res.ok && res.status !== 404 && res.status !== 422) throw new Error(`website answered ${res.status}`);
      const m = st.mirror?.reservations.find((r) => r.id === id);
      if (m && res.ok) { m.status = q.status; if (q.tables) m.tables = q.tables; }
      if (st.queue[id] === q) delete st.queue[id]; // unless staff changed it again meanwhile
    }
  }

  async function pull() {
    const res = await fetch(cfg.url, { headers, signal: AbortSignal.timeout(10000) });
    if (res.status === 404) { st.mirror = null; return; } // switched off on the website
    if (!res.ok) throw new Error(`website answered ${res.status}`);
    const body = await res.json();
    if (typeof body.day !== 'string' || !Array.isArray(body.reservations)) throw new Error('website sent no booking list');
    st.mirror = { day: body.day, reservations: body.reservations.slice(0, 1000).map(clean).filter(Boolean) };
  }

  let running = null; let again = false;
  function tick() {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try {
          freeTables(); await push(); await pull();
          info.lastOkAt = new Date(now()).toISOString(); info.lastError = null;
        } catch (err) { info.lastError = err.message; log.error(`${t.id}: reservations: ${err.message}`); }
      } while (again && !info.lastError);
      if (st.mirror && st.mirror.day < serviceDay(now())) { st.mirror = null; st.links = {}; } // yesterday's names go, also offline
      save(); running = null; tell();
    })();
    return running;
  }

  const timer = autoStart ? setInterval(tick, cfg.everyMs) : null;
  if (autoStart) setTimeout(tick, 800);
  return { tick, view, setStatus, status: () => ({ ...info, waiting: Object.keys(st.queue).length }), stop: () => timer && clearInterval(timer) };
}
