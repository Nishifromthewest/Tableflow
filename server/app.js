// app.js: the TableFlow sync server as a function, so it can run one restaurant or several,
// and so tests can start it on a random port. `server.js` is the command-line entry point.
//
// Tenancy (see docs/adr-002-tenancy.md):
// - Single restaurant (default): data lives in TF_DATA. TF_KEY is optional.
// - Several restaurants: TF_DATA/tenants.json lists them. Each one has its own folder
//   TF_DATA/tenants/<id>/ (config, event log, snapshot, archive, printers) and its own key.
//   The key decides the restaurant: there is no restaurant id in the URL to guess or change,
//   and a key only ever opens its own folder.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as C from '../app/core.js';
import { Ticket, kitchenTicket, orderTicket, pickupTicket, receiptTicket, send } from './escpos.js';
import { normalize, targets, check as checkPrinters, probe } from './printers.js';
import { backup } from './backup.js';
import { readPullConfig, startOnlinePull } from './online.js';
import { readReservationsConfig, startReservations } from './reservations.js';
import { readMailConfig, startStockMail, stockMail } from './mail.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TENANT_ID = /^[a-z0-9-]{1,40}$/;
export const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };

// Small limiter: at most `max` hits per `windowMs`. full() asks, hit() counts.
export function limiter(max, windowMs) {
  let hits = [];
  const recent = (now) => (hits = hits.filter((t) => t > now - windowMs));
  return { full: (now = Date.now()) => recent(now).length >= max, hit: (now = Date.now()) => { recent(now).push(now); } };
}
const ONLINE_PER_10_MIN = 60; // new orders per integration key
const PRINTS_PER_MIN = 30;    // test prints and reprints, per restaurant
const PIN_TRIES = 20;         // wrong PINs per address in 15 minutes, also when a right one comes in between

// ---------- one restaurant ----------
export function openTenant({ id, dir, configFile, log = console, onDayClosed = null }) {
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
  let config = readJson(configFile, null); // replaced by switchConfig (menu editor); closures read it live
  if (!config) throw new Error(`${id}: cannot read ${configFile}`);
  const problems = C.validateConfig(config);
  if (problems.length) throw new Error(`${id}: config has problems:\n- ${problems.join('\n- ')}`);

  const SNAP = path.join(dir, 'snapshot.json');
  const LOG = path.join(dir, 'events.jsonl');
  const PRINT_LOG = path.join(dir, 'print-log.txt');
  const t = { id, dir, config, publicConfig: C.publicConfig(config), clients: new Set(), seq: 0, state: null, seen: new Set(), sinceSnap: 0 };

  // ---- staff PIN check and sessions (TF-01, TF-02) ----
  // PINs never leave the server. A tablet sends the PIN once, gets a session token for that person,
  // and attaches it to the events that need a verified person (see C.sessionNeeded).
  const SESS = path.join(dir, 'sessions.json');
  const SESSION_MS = 24 * 3600e3;
  const byPin = new Map(); // pinHash -> staff
  for (const st of config.staff || []) byPin.set(st.pinHash || C.pinHash(config, st.pin), st);
  const sessions = new Map(Object.entries(readJson(SESS, {}))); // sha256(token) -> {staff, exp}
  const fails = new Map(); // ip -> {n: wrong in a row, until, wrong: [{at, pin}] in the last 15 minutes}
  const saveSessions = () => { const now = Date.now(); for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k); fs.writeFileSync(SESS, JSON.stringify(Object.fromEntries(sessions))); };
  t.login = (pin, ip, now = Date.now()) => {
    for (const [k, x] of fails) { x.wrong = x.wrong.filter((w) => w.at > now - 15 * 60e3); if (!x.wrong.length && x.until <= now) fails.delete(k); }
    const f = fails.get(ip) || { n: 0, until: 0, wrong: [] };
    if (f.until > now || f.wrong.length >= PIN_TRIES) return { error: 'Too many wrong PINs. Wait a few minutes.', code: 429 };
    const st = typeof pin === 'string' && /^\d{4,8}$/.test(pin) ? byPin.get(C.pinHash(config, pin)) : null;
    if (!st) {
      f.n++; if (f.n >= 5) { f.until = now + 5 * 60e3; f.n = 0; }
      f.wrong.push({ at: now, pin: String(pin).slice(0, 8) });
      fails.set(ip, f);
      return { error: 'Wrong PIN', code: 401 };
    }
    // A right PIN clears the "5 in a row", not the total: else someone with a PIN of their own could
    // keep guessing a manager's. With PINs of mixed length the tablet tries the short lengths first;
    // those first digits of the right PIN are not wrong tries.
    f.n = 0;
    while (f.wrong.length && pin.startsWith(f.wrong.at(-1).pin)) f.wrong.pop();
    const token = crypto.randomBytes(24).toString('base64url');
    sessions.set(hashKey(token), { staff: st.id, exp: now + SESSION_MS });
    saveSessions();
    return { token, staff: { id: st.id, name: st.name, role: st.role }, expiresAt: new Date(now + SESSION_MS).toISOString() };
  };
  // ---- tablets with their own key (device tokens) ----
  // A manager links a tablet once; it then uses its own key instead of the restaurant key. That key
  // only works for events from that tablet's device name, and it can be revoked when a tablet is
  // lost. With "requireDeviceTokens": true the restaurant key can only link tablets and sign in.
  const DEVS = path.join(dir, 'devices.json');
  const devices = readJson(DEVS, {}); // sha256(token) -> {device, enrolledAt, by, revokedAt?}
  const saveDevices = () => { fs.writeFileSync(DEVS + '.tmp', JSON.stringify(devices, null, 1)); fs.renameSync(DEVS + '.tmp', DEVS); };
  t.enrollDevice = (device, by) => {
    if (typeof device !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(device)) return { error: 'Bad device name' };
    if (Object.values(devices).some((d) => d.device === device && !d.revokedAt)) return { error: 'This device name already has a key: revoke it first' };
    const token = 'dev_' + crypto.randomBytes(24).toString('base64url');
    devices[hashKey(token)] = { device, enrolledAt: new Date().toISOString(), by };
    saveDevices();
    return { deviceToken: token, device };
  };
  t.revokeDevice = (device, by) => {
    let n = 0;
    for (const d of Object.values(devices)) if (d.device === device && !d.revokedAt) { d.revokedAt = new Date().toISOString(); d.revokedBy = by; n++; }
    if (n) saveDevices();
    return n;
  };
  t.listDevices = () => Object.values(devices).map((d) => ({ device: d.device, enrolledAt: d.enrolledAt, by: d.by, revokedAt: d.revokedAt || null }));
  t.deviceForHash = (h) => {
    let found = null;
    for (const [k, d] of Object.entries(devices)) if (crypto.timingSafeEqual(h, Buffer.from(k, 'hex')) && !d.revokedAt && !found) found = d.device;
    return found;
  };
  // ---- integrations (website, delivery platforms) ----
  // An integration key can only hand in online orders (POST /api/online/orders). A manager makes it
  // in Settings; it is shown once and kept hashed. Revoked keys stop at once.
  const INTS = path.join(dir, 'integrations.json');
  const integrations = readJson(INTS, {}); // sha256(token) -> {name, createdAt, by, revokedAt?}
  const saveInts = () => { fs.writeFileSync(INTS + '.tmp', JSON.stringify(integrations, null, 1)); fs.renameSync(INTS + '.tmp', INTS); };
  t.createIntegration = (name, by) => {
    if (typeof name !== 'string' || !/^[A-Za-z0-9 _-]{1,40}$/.test(name)) return { error: 'Name: letters, digits, space, - or _' };
    if (Object.values(integrations).some((x) => x.name === name && !x.revokedAt)) return { error: 'This name already has a key: revoke it first' };
    const token = 'int_' + crypto.randomBytes(24).toString('base64url');
    integrations[hashKey(token)] = { name, createdAt: new Date().toISOString(), by };
    saveInts();
    return { integrationKey: token, name };
  };
  t.revokeIntegration = (name, by) => {
    let n = 0;
    for (const x of Object.values(integrations)) if (x.name === name && !x.revokedAt) { x.revokedAt = new Date().toISOString(); x.revokedBy = by; n++; }
    if (n) saveInts();
    return n;
  };
  t.listIntegrations = () => Object.values(integrations).map((x) => ({ name: x.name, createdAt: x.createdAt, by: x.by, revokedAt: x.revokedAt || null }));
  t.integrationForHash = (h) => {
    let found = null;
    for (const [k, x] of Object.entries(integrations)) if (crypto.timingSafeEqual(h, Buffer.from(k, 'hex')) && !x.revokedAt && !found) found = x.name;
    return found;
  };
  // Turn an order in the shared online shape (docs/online-orders.md) into one online.order event.
  // Returns {code, body}. 422 lists menu ids TableFlow does not know, so the sender can hold the order.
  const onlineLimits = new Map(); // integration name -> limiter
  t.onlineOrder = async (o, via, { limit = false } = {}) => {
    if (!o || typeof o !== 'object') return { code: 400, body: { error: 'Send {order: {...}}' } };
    const source = o.source || 'web';
    if (!C.ONLINE_SOURCES.includes(source)) return { code: 400, body: { error: 'Unknown source' } };
    if (typeof o.externalId !== 'string' || !/^[A-Za-z0-9._:-]{1,60}$/.test(o.externalId)) return { code: 400, body: { error: 'Bad externalId' } };
    const orderId = C.onlineOrderId(source, o.externalId);
    const at = new Date().toISOString();
    const eventId = 'online-' + hashKey(orderId + '|' + at + '|' + crypto.randomBytes(4).toString('hex')).slice(0, 24);
    if (t.state.orders[orderId] || (t.state.onlineSeen || []).includes(orderId)) return { code: 200, body: { ok: true, orderId, duplicate: true } };
    if (!Array.isArray(o.lines) || !o.lines.length) return { code: 400, body: { error: 'The order has no lines' } };
    const unknown = [...new Set(o.lines.map((l) => l?.itemId).filter((id) => !config.menu.items.some((i) => i.id === id)))].map((x) => String(x).slice(0, 60));
    if (unknown.length) return { code: 422, body: { error: 'Unknown menu items', unknown } };
    const e = {
      id: eventId, type: 'online.order', at, device: 'online', staff: C.ONLINE_STAFF,
      orderId, source, externalId: o.externalId, via: String(via || '').slice(0, 40),
      fulfil: o.type === 'delivery' ? 'delivery' : 'takeaway', name: String(o.customer?.name || '').slice(0, 40),
      readyAt: o.readyAt || null, note: String(o.note || '').slice(0, 500), extTotal: Number.isInteger(o.total) ? o.total : null,
      lines: o.lines.slice(0, 100).map((l) => ({ itemId: l.itemId, qty: l.qty, ...(l.note ? { note: String(l.note).slice(0, 200) } : {}) })),
    };
    // Ask first. A refused order is tried again by its sender every few seconds: it must not fill the
    // log and wake every tablet each time.
    const bad = C.validateEvent(e);
    if (bad) return { code: 422, body: { error: bad } };
    try { C.check(config, t.state, e); } catch (err) { return { code: 422, body: { error: err.message } }; }
    if (limit) {
      if (!onlineLimits.has(via)) onlineLimits.set(via, limiter(ONLINE_PER_10_MIN, 10 * 60e3));
      if (onlineLimits.get(via).full()) return { code: 429, body: { error: 'Too many orders in a short time. Keep this one and try again in a few minutes.' } };
      onlineLimits.get(via).hit();
    }
    const r = await t.ingest([e], null, { online: true });
    if (r.rejected.length) return { code: 422, body: { error: r.rejected[0].msg } };
    return { code: 200, body: { ok: true, orderId, duplicate: false } };
  };
  t.sessionStaff = (token) => sessionStaff(token);
  t.isManagerSession = (token) => ['manager', 'admin'].includes(roleOf(sessionStaff(token)));
  t.logout = (token) => { if (sessions.delete(hashKey(token))) saveSessions(); };
  const sessionStaff = (token, now = Date.now()) => {
    if (typeof token !== 'string' || token.length > 100) return null;
    const x = sessions.get(hashKey(token));
    return x && x.exp > now ? x.staff : null;
  };
  const roleOf = (id) => (config.staff || []).find((x) => x.id === id)?.role;
  const isMgr = (id) => ['manager', 'admin'].includes(roleOf(id));
  // null when the event may go in, else the reason it may not.
  t.checkSession = (e) => {
    const need = C.sessionNeeded(config, t.state, e);
    if (!need) return null;
    const staffOk = sessionStaff(e.auth?.staff) === e.staff;
    const apprOk = e.approvedBy != null && sessionStaff(e.auth?.approver) === e.approvedBy;
    if (need === 'staff' && (staffOk || (apprOk && isMgr(e.approvedBy)))) return null;
    if (need === 'manager' && ((staffOk && isMgr(e.staff)) || (apprOk && isMgr(e.approvedBy)))) return null;
    return need === 'manager' ? 'Needs a manager PIN checked by the server: connect and try again' : 'Needs a PIN checked by the server: sign in again';
  };

  // Load: snapshot, then replay the log after it. The log is replayed with the config it was
  // written under (config.applied.json), not today's file: a menu or price change between a crash
  // and the restart must not reject events that were valid when they happened.
  const APPLIED = path.join(dir, 'config.applied.json');
  const applied = readJson(APPLIED, null) || config;
  const snap = readJson(SNAP, null);
  t.state = snap?.state || C.initialState(applied);
  t.seq = snap?.seq || 0;
  for (const i of snap?.seen || []) t.seen.add(i);
  if (fs.existsSync(LOG)) {
    for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { log.error(`${id}: skipping a damaged log line`); continue; }
      if (e.seq <= t.seq) continue;
      t.state = C.apply(applied, t.state, e); t.seq = e.seq; t.seen.add(e.id);
    }
  }

  t.writeSnapshot = () => {
    const tmp = SNAP + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ seq: t.seq, state: t.state, seen: [...t.seen].slice(-5000), at: new Date().toISOString() }));
    fs.renameSync(tmp, SNAP);
  };
  // Switch to the current config: fold the replayed log into a snapshot first, then remember
  // the new config as the one future events are applied with.
  if (C.configVersion(applied) !== C.configVersion(config) || !fs.existsSync(APPLIED)) {
    if (C.configVersion(applied) !== C.configVersion(config)) log.log(`${id}: config changed, state adopted`);
    t.state = C.adoptConfig(config, t.state);
    t.writeSnapshot();
    fs.writeFileSync(APPLIED + '.tmp', JSON.stringify(config)); fs.renameSync(APPLIED + '.tmp', APPLIED);
  }

  t.broadcast = (events) => {
    const msg = `data: ${JSON.stringify(events)}\n\n`;
    for (const res of t.clients) res.write(msg);
  };

  // Printing: printers.json says which printer prints what (server/printers.js). Each ticket is made
  // by a function, so a backup printer can print it with a "for printer X" line on top.
  t.printers = () => normalize(readJson(path.join(dir, 'printers.json'), {}));
  const printLog = (head, ticket) => fs.appendFileSync(PRINT_LOG, `\n===== ${head} ${new Date().toISOString()} =====\n${ticket.toText()}\n`);
  t.printTo = async (pc, id, make) => {
    const p = pc.printers[id];
    try { await send(p, make({}).buffer()); return { id, ok: true }; } catch (err) {
      const b = pc.printers[pc.backup[id]];
      if (b) {
        try {
          await send(b, make({ forPrinter: p.name }).buffer());
          t.broadcast([{ id: 'sys-' + Date.now(), type: 'sys.printError', target: p.name, msg: `${err.message}. Printed on ${b.name} instead`, at: new Date().toISOString() }]);
          return { id, ok: true, backup: b.id };
        } catch { /* backup down too: fall through */ }
      }
      printLog(`FAILED ${id} (${p.host}): ${err.message}`, make({}));
      t.broadcast([{ id: 'sys-' + Date.now(), type: 'sys.printError', target: p.name, msg: err.message, at: new Date().toISOString() }]);
      return { id, ok: false, error: err.message };
    }
  };
  // kind: a station id, 'receipt', 'order' or 'pickup'. Returns false when no printer is set for it.
  t.print = async (kind, make, zone = null) => {
    const pc = t.printers();
    const ids = targets(pc, kind, zone);
    if (!ids.length) {
      if (kind !== 'order' && kind !== 'pickup') printLog(`${kind} (no printer set: printers.json)`, make({}));
      return false;
    }
    await Promise.all(ids.map((pid) => t.printTo(pc, pid, make)));
    return true;
  };

  async function sideEffects(before, after, e) {
    const cfg = t.config;
    if (e.type === 'order.send' || e.type === 'order.fire' || e.type === 'online.order') {
      const fresh = Object.values(after.tickets).filter((k) => k.orderId === e.orderId && !k.held && (!before.tickets[k.id] || before.tickets[k.id].held));
      if (!fresh.length) return;
      const order = after.orders[e.orderId];
      const zone = (cfg.tables || []).find((x) => x.id === order?.tableId)?.zone ?? null;
      const checklist = t.printers().checklist;
      await Promise.all([
        ...fresh.map((k) => t.print(k.station, (o) => kitchenTicket(cfg, k, o), zone)),
        e.type === 'order.fire' ? null : t.print('order', (o) => orderTicket(cfg, Object.values(after.tickets).filter((k) => k.orderId === e.orderId && (!before.tickets[k.id])), o), zone),
        order && (order.online || order.type === 'takeaway') && e.type !== 'order.fire' && !Object.values(before.tickets).some((k) => k.orderId === e.orderId)
          ? t.print('pickup', (o) => pickupTicket(cfg, order, Object.values(after.tickets).filter((k) => k.orderId === e.orderId), { ...o, checklist }), zone) : null,
      ]);
    }
    if ((e.type === 'payment.add' || e.type === 'payment.refund') && e.print && after.receipts.length > before.receipts.length) {
      await t.print('receipt', () => receiptTicket(cfg, after.receipts.at(-1)));
    }
  }

  function archiveDay(before) {
    const z = t.state.zReports.at(-1);
    const n = String(z.zNo).padStart(5, '0');
    const file = path.join(dir, 'archive', `z-${n}.json`);
    fs.writeFileSync(file, JSON.stringify({ z, receipts: before.receipts, refunds: before.refunds, orders: before.orders, voids: before.voids, clock: before.clockLog, drawers: before.drawerLog }, null, 1));
    t.writeSnapshot(); t.sinceSnap = 0;
    fs.renameSync(LOG, path.join(dir, 'archive', `events-day-${n}.jsonl`));
    log.log(`${id}: day ${z.zNo} closed and archived`);
    if (onDayClosed) onDayClosed(t);
  }

  // Kitchen-screen pilot: no Z, so the end of service closes the log instead (and triggers the backup).
  function archiveService(rec) {
    t.writeSnapshot(); t.sinceSnap = 0;
    const stamp = rec.receivedAt.slice(0, 19).replace(/:/g, '-');
    fs.renameSync(LOG, path.join(dir, 'archive', `events-service-${stamp}.jsonl`));
    log.log(`${id}: service ended, log archived`);
    if (onDayClosed) onDayClosed(t);
  }

  // Accept events from a device. `fromDevice` is set when the request came with a tablet's own key. Every event is checked for shape first, then by the reducer
  // (permissions, money rules). Events the reducer rejects are still logged for the audit trail.
  t.ingest = async (events, fromDevice = null, { online = false } = {}) => {
    const accepted = []; const rejected = []; const logged = [];
    for (const e of events) {
      const bad = C.validateEvent(e);
      if (bad) { rejected.push({ id: typeof e?.id === 'string' ? e.id.slice(0, 80) : null, msg: bad }); continue; }
      if (e.loc != null && e.loc !== id) { rejected.push({ id: e.id, msg: 'Event belongs to another location' }); continue; }
      if (fromDevice && (e.device !== fromDevice || (e.receipt && e.receipt.device !== fromDevice))) { rejected.push({ id: e.id, msg: 'Event comes from another device than this tablet\'s key' }); continue; }
      if ((e.type === 'online.order') !== online) { rejected.push({ id: e.id, type: e.type, msg: online ? 'Only online orders here' : 'Online orders come in through an integration key' }); continue; }
      if (t.seen.has(e.id)) continue; // already have it (client retry)
      const noSession = t.checkSession(e);
      if (noSession) { rejected.push({ id: e.id, type: e.type, msg: noSession }); continue; }
      const before = t.state;
      const { auth, ...clean } = e; // session tokens are never stored or broadcast
      const rec = { ...clean, loc: id, seq: ++t.seq, receivedAt: new Date().toISOString() };
      t.state = C.apply(config, t.state, rec);
      t.seen.add(e.id);
      fs.appendFileSync(LOG, JSON.stringify(rec) + '\n');
      const err = t.state.errors?.at(-1);
      if (t.state === before || (err && err.id === e.id && before.errors?.at(-1) !== err)) { rejected.push({ id: e.id, type: e.type, msg: err?.msg || 'Rejected' }); logged.push(e.id); }
      accepted.push(rec);
      t.sinceSnap++;
      sideEffects(before, t.state, rec).catch((x) => log.error(`${id}: print error:`, x.message));
      if (rec.type === 'day.close' && t.state.day.no !== before.day.no) archiveDay(before);
      if (rec.type === 'service.end' && t.state.lastServiceEnd === rec.at && before.lastServiceEnd !== rec.at) archiveService(rec);
    }
    if (accepted.length) t.broadcast(accepted);
    if (t.sinceSnap >= 50) { t.writeSnapshot(); t.sinceSnap = 0; }
    return { seq: t.seq, rejected, logged: rejected.filter((x) => logged.includes(x.id)).map((x) => x.id) };
  };

  // Menu editor: a manager's changes become the new config at once. The log so far is folded into a
  // snapshot under the old config first, so replays stay exact. Every change is kept in menu-changes.jsonl.
  const OWN_CONFIG = path.join(dir, 'config.json');
  t.updateMenu = (changes, by) => {
    if (!Array.isArray(changes) || !changes.length || changes.length > 200) throw new Error('Send 1 to 200 changes');
    const next = changes.reduce((cfg, ch) => C.applyMenuChange(cfg, ch), config);
    t.writeSnapshot(); t.sinceSnap = 0;
    const tmpc = OWN_CONFIG + '.tmp'; fs.writeFileSync(tmpc, JSON.stringify(next, null, 2)); fs.renameSync(tmpc, OWN_CONFIG);
    fs.writeFileSync(APPLIED + '.tmp', JSON.stringify(next)); fs.renameSync(APPLIED + '.tmp', APPLIED);
    fs.appendFileSync(path.join(dir, 'menu-changes.jsonl'), JSON.stringify({ at: new Date().toISOString(), by, changes }) + '\n');
    config = next; t.config = next; t.publicConfig = C.publicConfig(next);
    t.state = C.adoptConfig(next, t.state);
    t.broadcast([{ id: 'sys-' + Date.now(), type: 'sys.config', configVersion: t.publicConfig.configVersion, at: new Date().toISOString() }]);
    return t.publicConfig.configVersion;
  };

  t.menuImportPreview = (exported, opts) => C.menuImportChanges(config, exported, opts);

  // Activity log for the manager: the newest events (this service or day, then the last archived one),
  // as readable lines, plus menu changes. Newest first.
  t.activity = (limit = 200) => {
    const n = Math.max(1, Math.min(1000, Number(limit) || 200));
    const lines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
    let raw = lines(LOG);
    if (raw.length < n) {
      const arch = fs.readdirSync(path.join(dir, 'archive')).filter((f) => /^events-.*\.jsonl$/.test(f)).sort();
      if (arch.length) raw = [...lines(path.join(dir, 'archive', arch.at(-1))), ...raw];
    }
    const bad = new Set((t.state.errors || []).map((x) => x.id));
    const out = [];
    for (const l of raw.slice(-n)) {
      let e; try { e = JSON.parse(l); } catch { continue; }
      out.push({ ...C.describeEvent(config, e), ...(bad.has(e.id) ? { refused: true } : {}) });
    }
    for (const l of lines(path.join(dir, 'menu-changes.jsonl')).slice(-50)) {
      let x; try { x = JSON.parse(l); } catch { continue; }
      const who = (config.staff || []).find((st) => st.id === x.by)?.name || x.by;
      out.push({ seq: null, at: x.at, device: 'server', who, kind: 'menu', text: `changed the menu (${x.changes.length} change${x.changes.length === 1 ? '' : 's'})` });
    }
    return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, n);
  };

  t.printLimit = limiter(PRINTS_PER_MIN, 60e3);
  t.mailLimit = limiter(1, 60e3);
  t.archiveFiles = () => fs.readdirSync(path.join(dir, 'archive')).filter((f) => /^z-\d{5}\.json$/.test(f)).sort();
  t.readArchive = (f) => readJson(path.join(dir, 'archive', f), null);
  return t;
}

// ---------- all restaurants ----------
export function loadTenants({ dataDir, appDir = path.join(ROOT, 'app'), singleKey = '', allowOpen = false, log = console, backupDir = '' }) {
  fs.mkdirSync(dataDir, { recursive: true });
  // After every Z: copy the whole data folder (all restaurants) to the backup place.
  const onDayClosed = backupDir ? (t) => {
    try { const r = backup(dataDir, backupDir); log.log(`${t.id}: backup ${r.files} files to ${r.dir}`); }
    catch (err) { log.error(`${t.id}: BACKUP FAILED: ${err.message}`); t.broadcast([{ id: 'sys-' + Date.now(), type: 'sys.backupError', msg: err.message, at: new Date().toISOString() }]); }
  } : null;
  const listFile = path.join(dataDir, 'tenants.json');
  const tenants = new Map(); // id -> tenant
  const keys = [];           // [{hash: Buffer, id}]
  if (fs.existsSync(listFile)) {
    const list = readJson(listFile, null);
    if (!Array.isArray(list) || !list.length) throw new Error('tenants.json must be a non-empty list');
    for (const x of list) {
      if (!TENANT_ID.test(x.id || '')) throw new Error(`Bad tenant id: ${x.id}`);
      if (tenants.has(x.id)) throw new Error(`Duplicate tenant id: ${x.id}`);
      if (!/^[0-9a-f]{64}$/.test(x.keyHash || '')) throw new Error(`${x.id}: keyHash must be a sha256 hex string`);
      if (keys.some((k) => k.hex === x.keyHash)) throw new Error(`${x.id}: two tenants share one key`);
      const dir = path.join(dataDir, 'tenants', x.id);
      const t = openTenant({ id: x.id, dir, configFile: path.join(dir, 'config.json'), log, onDayClosed });
      t.name = x.name || x.id;
      tenants.set(x.id, t);
      keys.push({ hex: x.keyHash, hash: Buffer.from(x.keyHash, 'hex'), id: x.id });
    }
    return { mode: 'multi', tenants, keys };
  }
  if (!singleKey && !allowOpen) throw new Error('Set TF_KEY (a long random key for this restaurant\'s tablets), or TF_ALLOW_OPEN=1 for a test on your own computer only.');
  if (singleKey && singleKey.length < 12) throw new Error('TF_KEY is too short: use at least 12 characters.');
  const own = path.join(dataDir, 'config.json');
  const t = openTenant({ id: 'default', dir: dataDir, configFile: fs.existsSync(own) ? own : path.join(appDir, 'data', 'config.json'), log, onDayClosed });
  tenants.set('default', t);
  if (singleKey) keys.push({ hex: hashKey(singleKey), hash: Buffer.from(hashKey(singleKey), 'hex'), id: 'default' });
  return { mode: 'single', tenants, keys };
}

// Which restaurant does this key open, and is it a tablet's own key? Compares hashes in constant time.
// Returns {t, device} (device = null for the restaurant key) or null.
export function resolveKey(reg, key) {
  if (reg.mode === 'single' && !reg.keys.length && !key) return { t: reg.tenants.get('default'), device: null };
  if (!key || typeof key !== 'string' || key.length > 200) return null;
  const h = Buffer.from(hashKey(key), 'hex');
  let found = null;
  for (const k of reg.keys) if (crypto.timingSafeEqual(h, k.hash) && !found) found = k.id;
  if (found) return { t: reg.tenants.get(found), device: null };
  for (const t of reg.tenants.values()) { const d = t.deviceForHash(h); if (d) return { t, device: d }; }
  for (const t of reg.tenants.values()) { const n = t.integrationForHash(h); if (n) return { t, device: null, integration: n }; }
  if (reg.mode === 'single' && !reg.keys.length) return { t: reg.tenants.get('default'), device: null };
  return null;
}
export const tenantForKey = (reg, key) => resolveKey(reg, key)?.t || null;

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const SECURITY_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'SAMEORIGIN' };
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS }); res.end(JSON.stringify(body)); };
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
const readBody = (req, limit = 2e6) => new Promise((resolve, reject) => {
  let n = 0; const chunks = [];
  req.on('data', (c) => { n += c.length; if (n > limit) { reject(new HttpError(413, 'Request too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new HttpError(400, 'Body is not valid JSON')); } });
  req.on('error', reject);
});

export function createApp({ dataDir, appDir = path.join(ROOT, 'app'), singleKey = '', allowOpen = false, log = console, maxStreams = 50, backupDir = '', onlinePull = true, fetch = globalThis.fetch, sendMailFn = null } = {}) {
  const reg = loadTenants({ dataDir, appDir, singleKey, allowOpen, log, backupDir });
  // Website orders: a restaurant with an online.json in its folder pulls them (server/online.js).
  for (const t of reg.tenants.values()) {
    const cfg = readPullConfig(t.dir);
    if (cfg) { t.onlinePull = startOnlinePull(t, cfg, { fetch, log, autoStart: onlinePull }); log.log(`${t.id}: online orders from ${new URL(cfg.feedUrl).host}`); }
    // Bookings from the website on the floor plan: only with a reservations.json (server/reservations.js).
    const rc = readReservationsConfig(t.dir);
    if (rc) { t.reservations = startReservations(t, rc, { fetch, log, autoStart: onlinePull }); log.log(`${t.id}: reservations from ${new URL(rc.url).host}`); }
    // Daily stock mail: only with a mail.json in the restaurant's folder.
    const mc = readMailConfig(t.dir);
    if (mc) { t.stockMail = startStockMail(t, mc, { log, autoStart: onlinePull, ...(sendMailFn ? { send: sendMailFn } : {}) }); log.log(`${t.id}: daily stock mail at ${mc.at}`); }
  }
  const APP = path.resolve(appDir);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/ping') return json(res, 200, { ok: true, version: C.VERSION });
        // POSTs need the key in a header and a JSON body: a web page on a tablet cannot forge that (CSRF).
        if (req.method === 'POST' && !String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'Send JSON' });
        const bearer = /^Bearer (\S{1,200})$/.exec(String(req.headers.authorization || ''))?.[1];
        const key = req.headers['x-tf-key'] || bearer || (req.method === 'GET' ? url.searchParams.get('key') : null);
        const who = resolveKey(reg, key);
        if (!who) return json(res, 401, { error: 'Wrong key' });
        const { t, device: keyDevice, integration } = who;
        // An integration key opens one door only: handing in online orders.
        if (integration) {
          if (url.pathname !== '/api/online/orders' || req.method !== 'POST') return json(res, 403, { error: 'An integration key can only send online orders' });
          const { order } = await readBody(req, 2e5);
          const r = await t.onlineOrder(order, integration, { limit: true });
          return json(res, r.code, r.body);
        }
        if (url.pathname === '/api/online/orders') return json(res, 403, { error: 'Use an integration key (Settings, Online orders)' });
        const OPEN_WITH_RESTAURANT_KEY = ['/api/health', '/api/config', '/api/login', '/api/logout', '/api/devices/enroll', '/api/devices/list', '/api/devices/revoke'];
        if (t.config.requireDeviceTokens && !keyDevice && !OPEN_WITH_RESTAURANT_KEY.includes(url.pathname)) return json(res, 403, { error: 'Link this tablet first (Settings, with a manager PIN)' });
        if (url.pathname === '/api/devices/enroll' && req.method === 'POST') {
          const { device, token } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          const r = t.enrollDevice(device, t.sessionStaff(token));
          return r.error ? json(res, 400, r) : json(res, 200, r);
        }
        if (url.pathname === '/api/menu' && req.method === 'POST') {
          const { changes, token } = await readBody(req, 5e5);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          try { return json(res, 200, { ok: true, configVersion: t.updateMenu(changes, t.sessionStaff(token)) }); }
          catch (err) { return json(res, 400, { error: err.message }); }
        }
        if (url.pathname === '/api/menu/import' && req.method === 'POST') {
          // A manager imports a menu (from the website's export): preview first, then {apply: true}.
          const { menu, hideMissing, apply, token } = await readBody(req, 2e6);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          try {
            const p = t.menuImportPreview(menu, { hideMissing: !!hideMissing });
            if (!apply) return json(res, 200, { preview: true, ...p });
            if (!p.changes.length) return json(res, 200, { ok: true, ...p, configVersion: t.publicConfig.configVersion });
            return json(res, 200, { ok: true, ...p, configVersion: t.updateMenu(p.changes, t.sessionStaff(token)) });
          } catch (err) { return json(res, 400, { error: err.message }); }
        }
        if (url.pathname === '/api/stock/mail' && req.method === 'POST') {
          // Manager: see the daily mail's settings and a preview; {send: true} sends it now.
          const { token, send } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          const preview = stockMail(t.config, t.state, new Date().toISOString());
          if (!t.stockMail) return json(res, 200, { configured: false, preview });
          if (!send) return json(res, 200, { configured: true, ...t.stockMail.status(), preview });
          if (t.mailLimit.full()) return json(res, 429, { error: 'Just sent. Wait a minute before sending it again.' });
          const r = await t.stockMail.tick(true);
          if (r.busy) return json(res, 429, { error: 'The mail is being sent right now.' });
          if (r.sent) t.mailLimit.hit();
          return json(res, r.error ? 502 : 200, { configured: true, ...r, ...t.stockMail.status() });
        }
        if (url.pathname === '/api/activity' && req.method === 'POST') {
          const { token, limit } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          return json(res, 200, { activity: t.activity(limit) });
        }
        if (url.pathname.startsWith('/api/integrations/') && req.method === 'POST') {
          const { name, token } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          const by = t.sessionStaff(token);
          if (url.pathname === '/api/integrations/create') { const r = t.createIntegration(name, by); return json(res, r.error ? 400 : 200, r); }
          if (url.pathname === '/api/integrations/list') return json(res, 200, { integrations: t.listIntegrations(), pull: t.onlinePull?.status() || null });
          if (url.pathname === '/api/integrations/revoke') return json(res, 200, { revoked: t.revokeIntegration(name, by) });
          return json(res, 404, { error: 'Not found' });
        }
        if (url.pathname === '/api/devices/list' && req.method === 'POST') {
          const { token } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          return json(res, 200, { devices: t.listDevices(), you: keyDevice });
        }
        if (url.pathname === '/api/devices/revoke' && req.method === 'POST') {
          const { device, token } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          return json(res, 200, { revoked: t.revokeDevice(device, t.sessionStaff(token)) });
        }
        if (url.pathname === '/api/login' && req.method === 'POST') {
          const { pin } = await readBody(req, 1e4);
          const r = t.login(pin, req.socket.remoteAddress || '?');
          return r.error ? json(res, r.code, { error: r.error }) : json(res, 200, r);
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') {
          const { token } = await readBody(req, 1e4);
          t.logout(token); return json(res, 200, { ok: true });
        }
        if (url.pathname === '/api/health') return json(res, 200, { ok: true, location: t.id, seq: t.seq, day: t.state.day.no, version: C.VERSION, online: t.onlinePull ? (({ lastOkAt, lastError, held }) => ({ lastOkAt, lastError, held }))(t.onlinePull.status()) : null });
        if (url.pathname === '/api/reservations' && req.method === 'GET') return json(res, 200, t.reservations?.view() || { on: false, reservations: [] });
        if (url.pathname === '/api/reservations/status' && req.method === 'POST') {
          if (!t.reservations) return json(res, 404, { error: 'Reservations are off' });
          const r = t.reservations.setStatus(await readBody(req, 1e4));
          return json(res, r.error ? 400 : 200, r);
        }
        if (url.pathname === '/api/config') return json(res, 200, t.publicConfig);
        if (url.pathname === '/api/state') {
          const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 5000);
          return json(res, 200, { seq: t.seq, state: t.state, known: ids.filter((i) => t.seen.has(i)) });
        }
        if (url.pathname === '/api/events') {
          if (req.method !== 'POST') return json(res, 405, { error: 'Use POST' });
          const body = await readBody(req);
          if (!Array.isArray(body.events)) return json(res, 400, { error: 'Send {events: [...]}' });
          if (body.events.length > 500) return json(res, 413, { error: 'At most 500 events per request' });
          return json(res, 200, await t.ingest(body.events, keyDevice));
        }
        if (url.pathname === '/api/stream') {
          if (t.clients.size >= maxStreams) return json(res, 503, { error: 'Too many screens connected' });
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          res.write(`event: hello\ndata: ${JSON.stringify({ seq: t.seq, configVersion: t.publicConfig.configVersion })}\n\n`);
          t.clients.add(res);
          const ping = setInterval(() => res.write(': ping\n\n'), 20000);
          req.on('close', () => { t.clients.delete(res); clearInterval(ping); });
          return;
        }
        if (url.pathname === '/api/printers' && req.method === 'GET') {
          // Status for Settings: every printer, whether it answers, what prints there, and setup problems.
          const pc = t.printers();
          const routesOf = (id) => [...Object.entries(pc.routes).filter(([, v]) => v.includes(id)).map(([k]) => k),
            ...Object.entries(pc.zones).flatMap(([z, r]) => Object.entries(r).filter(([, v]) => v.includes(id)).map(([k]) => `${k}@${z}`))];
          const list = await Promise.all(Object.values(pc.printers).map(async (p) => ({ ...p, routes: routesOf(p.id), backup: pc.backup[p.id] || null, ...(url.searchParams.get('probe') === '0' ? {} : await probe(p)) })));
          return json(res, 200, { printers: list, routes: pc.routes, zones: pc.zones, problems: checkPrinters(pc, t.config) });
        }
        if ((url.pathname === '/api/print-test' || url.pathname === '/api/print-ticket') && req.method === 'POST') {
          if (t.printLimit.full()) return json(res, 429, { error: 'Too many test prints and reprints. Wait a minute.' });
          t.printLimit.hit();
        }
        if (url.pathname === '/api/print-test' && req.method === 'POST') {
          // target: a printer id (prints on that printer) or a route (station, receipt, order, pickup).
          const { target } = await readBody(req);
          const pc = t.printers();
          const test = (label) => () => new Ticket().center().big().text('Noren OS').big(false).text(`Testprint: ${label}`).text(new Date().toLocaleString('nl-BE', { timeZone: 'Europe/Brussels' })).text('Als je dit leest, werkt deze printer.').cut();
          if (pc.printers[target]) { const r = await t.printTo(pc, target, test(pc.printers[target].name)); return json(res, 200, { ok: r.ok, configured: true, ...r }); }
          if (!['receipt', 'order', 'pickup'].includes(target) && !t.config.stations?.[target]) return json(res, 400, { error: 'Unknown printer' });
          const configured = await t.print(target, test(t.config.stations?.[target] || target));
          return json(res, 200, { ok: true, configured });
        }
        if (url.pathname === '/api/print-ticket' && req.method === 'POST') {
          // Reprint one kitchen ticket (paper jam, ticket lost).
          const { ticketId } = await readBody(req, 1e4);
          const k = t.state.tickets[ticketId];
          if (!k) return json(res, 404, { error: 'Unknown ticket' });
          const zone = (t.config.tables || []).find((x) => x.id === k.table)?.zone ?? null;
          const configured = await t.print(k.station, (o) => kitchenTicket(t.config, k, { ...o, reprint: true }), zone);
          return json(res, 200, { ok: true, configured });
        }
        if (url.pathname === '/api/backup' && req.method === 'POST') {
          if (!backupDir) return json(res, 400, { error: 'No backup folder set (TF_BACKUP_DIR)' });
          const { token } = await readBody(req, 1e4);
          if (!t.isManagerSession(token)) return json(res, 403, { error: 'Needs a manager PIN' });
          const r = backup(dataDir, backupDir); return json(res, 200, { ok: true, files: r.files });
        }
        // Closed days hold every receipt and everyone's hours: a tablet key alone is not enough.
        if ((url.pathname === '/api/archive' || url.pathname === '/api/reports') && !t.isManagerSession(req.headers['x-tf-session'])) return json(res, 403, { error: 'Needs a manager PIN' });
        if (url.pathname === '/api/archive') {
          const files = t.archiveFiles();
          const f = url.searchParams.get('file');
          if (f) return files.includes(f) ? json(res, 200, t.readArchive(f)) : json(res, 404, { error: 'No such day' });
          return json(res, 200, { files });
        }
        if (url.pathname === '/api/reports') {
          // Period report from the archived Z-reports: ?from=<zNo>&to=<zNo>
          const from = Number(url.searchParams.get('from') || 1); const to = Number(url.searchParams.get('to') || 1e9);
          const zs = t.state.zReports.filter((z) => z.zNo >= from && z.zNo <= to);
          return json(res, 200, C.mergeReports(zs));
        }
        return json(res, 404, { error: 'Not found' });
      }
      // static files (the app itself is the same for every restaurant)
      let p;
      try { p = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Bad path'); }
      if (p === '/') p = '/index.html';
      // The demo config with PINs ships in app/data for the single-tablet demo. A server never serves it.
      if (p.startsWith('/data/')) { res.writeHead(404, SECURITY_HEADERS); return res.end('Not found'); }
      const file = path.resolve(APP, '.' + path.posix.normalize(p));
      if (!file.startsWith(APP + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404, SECURITY_HEADERS); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
      fs.createReadStream(file).pipe(res);
    } catch (err) {
      if (err instanceof HttpError) return json(res, err.code, { error: err.message });
      log.error(err);
      json(res, 500, { error: 'Server error' });
    }
  });

  const saveAll = () => { for (const t of reg.tenants.values()) t.writeSnapshot(); };
  const close = () => new Promise((resolve) => {
    for (const t of reg.tenants.values()) { t.onlinePull?.stop(); t.reservations?.stop(); t.stockMail?.stop(); for (const c of t.clients) c.end(); }
    saveAll(); server.close(() => resolve());
  });
  return { server, reg, saveAll, close };
}
