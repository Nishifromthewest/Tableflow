// online.js: fetch online orders from the restaurant's website and send the kitchen's progress back.
//
// Why pull: TableFlow runs on a PC in the restaurant, behind the router. The website's host cannot
// reach it, but TableFlow can reach the website. So TableFlow asks every few seconds for new orders
// and posts the status of each one back. Nothing has to be opened on the restaurant's router.
//
// Turned on per restaurant by a file <tenant folder>/online.json (never in git, it holds a key):
//   { "feedUrl": "https://site/staff/api/tableflow-orders.php",
//     "statusUrl": "https://site/staff/api/tableflow-status.php",
//     "key": "<the website's pull key>", "everyMs": 15000 }
// Shapes: docs/online-orders.md. State (cursor, held orders, statuses sent) is kept in online-pull.json.
import fs from 'node:fs';
import path from 'node:path';
import * as C from '../app/core.js';

const FIRST_RUN_MAX_AGE_MS = 12 * 3600e3; // the first time, skip old orders instead of cooking the whole history
const FINAL = new Set(['done', 'cancelled']);

export function readPullConfig(dir) {
  const f = path.join(dir, 'online.json');
  if (!fs.existsSync(f)) return null;
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const k of ['feedUrl', 'statusUrl']) {
    let u; try { u = new URL(c[k]); } catch { throw new Error(`online.json: ${k} is not a URL`); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !local) throw new Error(`online.json: ${k} must use https`);
  }
  if (typeof c.key !== 'string' || c.key.length < 16) throw new Error('online.json: key is missing or too short');
  return { feedUrl: c.feedUrl, statusUrl: c.statusUrl, key: c.key, everyMs: Math.max(5000, Number(c.everyMs) || 15000) };
}

export function startOnlinePull(t, cfg, { fetch = globalThis.fetch, log = console, now = () => Date.now(), autoStart = true } = {}) {
  const FILE = path.join(t.dir, 'online-pull.json');
  const st = Object.assign({ cursor: null, held: {}, sent: {} }, (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } })());
  const info = { lastOkAt: null, lastError: null };
  const save = () => { fs.writeFileSync(FILE + '.tmp', JSON.stringify(st)); fs.renameSync(FILE + '.tmp', FILE); };
  const headers = { Authorization: `Bearer ${cfg.key}`, Accept: 'application/json' };
  let lastSig = '';
  const tell = () => { // tablets show held orders and a broken link as an alert
    const s = status(); const sig = JSON.stringify([s.held, s.lastError]);
    if (sig !== lastSig) { lastSig = sig; t.broadcast([{ id: 'sys-' + now(), type: 'sys.online', held: s.held, error: s.lastError, at: new Date(now()).toISOString() }]); }
  };

  async function take(order) {
    const r = await t.onlineOrder(order, 'website');
    const id = order?.externalId;
    if (r.code === 200) { delete st.held[id]; return; }
    if (typeof id !== 'string') { log.error(`${t.id}: online order without externalId skipped`); return; }
    // Never dropped: kept and tried again every round (for example after the manager adds the dish).
    st.held[id] = { order, why: r.body.error, unknown: r.body.unknown || [], since: st.held[id]?.since || new Date(now()).toISOString() };
  }

  async function pullOrders() {
    const first = st.cursor == null;
    for (let page = 0; page < 5; page++) {
      const u = new URL(cfg.feedUrl);
      if (st.cursor != null) u.searchParams.set('since', st.cursor);
      const res = await fetch(u, { headers, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`website answered ${res.status}`);
      const body = await res.json();
      if (!Array.isArray(body.orders)) throw new Error('website sent no order list');
      for (const o of body.orders) {
        const age = now() - Date.parse(o?.createdAt);
        if (first && (FINAL.has(o?.status) || !(age < FIRST_RUN_MAX_AGE_MS))) continue;
        if (FINAL.has(o?.status)) continue; // already finished or cancelled on the website
        await take(o);
      }
      if (body.cursor != null) st.cursor = String(body.cursor).slice(0, 200);
      save();
      if (body.orders.length < 50) break;
    }
  }

  async function postStatus(externalId, status) {
    const res = await fetch(cfg.statusUrl, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ externalId, status }), signal: AbortSignal.timeout(10000) });
    if (res.status === 404) return true; // the website does not know it (any more): nothing to update
    if (!res.ok) throw new Error(`status ${status} for ${externalId}: website answered ${res.status}`);
    return true;
  }

  async function pushStatuses() {
    const live = new Set();
    for (const o of Object.values(t.state.orders)) {
      if (o.online?.source !== 'web') continue;
      live.add(o.id);
      const s = C.onlineStatus(t.state, o.id);
      if (s && st.sent[o.id] !== s) { await postStatus(o.online.externalId, s); st.sent[o.id] = s; save(); }
    }
    // Cleared at the end of service before we saw how it ended: use what the reducer kept. "done" only
    // when the order was really closed at the till (the website then mails the guest a thank-you);
    // without a record, nothing is posted.
    const ended = t.state.onlineEnded || {};
    for (const [id, s] of Object.entries(st.sent)) {
      if (live.has(id)) continue;
      const how = ended[id];
      if (how && !FINAL.has(s)) await postStatus(id.slice(id.indexOf(':') + 1), how);
      delete st.sent[id]; save();
    }
  }

  let running = false;
  async function tick() {
    if (running) return; running = true;
    try {
      for (const h of Object.values(st.held)) await take(h.order);
      await pullOrders();
      await pushStatuses();
      info.lastOkAt = new Date(now()).toISOString(); info.lastError = null;
    } catch (err) {
      info.lastError = err.message;
      log.error(`${t.id}: online orders: ${err.message}`);
    } finally { save(); running = false; tell(); }
  }

  function status() {
    return { ...info, cursor: st.cursor, held: Object.entries(st.held).map(([externalId, h]) => ({ externalId, name: h.order?.customer?.name || '', why: h.why, unknown: h.unknown, since: h.since })) };
  }

  const timer = autoStart ? setInterval(tick, cfg.everyMs) : null;
  if (autoStart) setTimeout(tick, 500);
  return { tick, status, stop: () => timer && clearInterval(timer) };
}
