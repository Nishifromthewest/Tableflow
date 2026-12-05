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
import { Ticket, kitchenTicket, receiptTicket, send } from './escpos.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TENANT_ID = /^[a-z0-9-]{1,40}$/;
export const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };

// ---------- one restaurant ----------
export function openTenant({ id, dir, configFile, log = console }) {
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
  const config = readJson(configFile, null);
  if (!config) throw new Error(`${id}: cannot read ${configFile}`);
  const problems = C.validateConfig(config);
  if (problems.length) throw new Error(`${id}: config has problems:\n- ${problems.join('\n- ')}`);

  const SNAP = path.join(dir, 'snapshot.json');
  const LOG = path.join(dir, 'events.jsonl');
  const PRINT_LOG = path.join(dir, 'print-log.txt');
  const t = { id, dir, config, clients: new Set(), seq: 0, state: null, seen: new Set(), sinceSnap: 0 };

  // Load: snapshot, then replay the log after it.
  const snap = readJson(SNAP, null);
  t.state = snap?.state || C.initialState(config);
  t.seq = snap?.seq || 0;
  for (const i of snap?.seen || []) t.seen.add(i);
  if (fs.existsSync(LOG)) {
    for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { log.error(`${id}: skipping a damaged log line`); continue; }
      if (e.seq <= t.seq) continue;
      t.state = C.apply(config, t.state, e); t.seq = e.seq; t.seen.add(e.id);
    }
  }

  t.writeSnapshot = () => {
    const tmp = SNAP + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ seq: t.seq, state: t.state, seen: [...t.seen].slice(-5000), at: new Date().toISOString() }));
    fs.renameSync(tmp, SNAP);
  };

  t.broadcast = (events) => {
    const msg = `data: ${JSON.stringify(events)}\n\n`;
    for (const res of t.clients) res.write(msg);
  };

  const printers = () => readJson(path.join(dir, 'printers.json'), {});
  t.print = async (target, ticket) => {
    const p = printers()[target];
    if (!p?.host) {
      fs.appendFileSync(PRINT_LOG, `\n===== ${target} ${new Date().toISOString()} (no printer set: printers.json) =====\n${ticket.toText()}\n`);
      return false;
    }
    try { await send(p, ticket.buffer()); } catch (err) {
      fs.appendFileSync(PRINT_LOG, `\n===== FAILED ${target} ${err.message} =====\n${ticket.toText()}\n`);
      t.broadcast([{ id: 'sys-' + Date.now(), type: 'sys.printError', target, msg: err.message, at: new Date().toISOString() }]);
    }
    return true;
  };

  async function sideEffects(before, after, e) {
    if (e.type === 'order.send' || e.type === 'order.fire') {
      for (const k of Object.values(after.tickets)) {
        const old = before.tickets[k.id];
        const nowLive = !k.held && k.orderId === e.orderId;
        if (nowLive && (!old || old.held)) await t.print(k.station, kitchenTicket(config, k));
      }
    }
    if ((e.type === 'payment.add' || e.type === 'payment.refund') && e.print && after.receipts.length > before.receipts.length) {
      await t.print('receipt', receiptTicket(config, after.receipts.at(-1)));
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
  }

  // Accept events from a device. Every event is checked for shape first, then by the reducer
  // (permissions, money rules). Events the reducer rejects are still logged for the audit trail.
  t.ingest = async (events) => {
    const accepted = []; const rejected = [];
    for (const e of events) {
      const bad = C.validateEvent(e);
      if (bad) { rejected.push({ id: typeof e?.id === 'string' ? e.id.slice(0, 80) : null, msg: bad }); continue; }
      if (e.loc != null && e.loc !== id) { rejected.push({ id: e.id, msg: 'Event belongs to another location' }); continue; }
      if (t.seen.has(e.id)) continue; // already have it (client retry)
      const before = t.state;
      const rec = { ...e, loc: id, seq: ++t.seq, receivedAt: new Date().toISOString() };
      t.state = C.apply(config, t.state, rec);
      t.seen.add(e.id);
      fs.appendFileSync(LOG, JSON.stringify(rec) + '\n');
      const err = t.state.errors?.at(-1);
      if (t.state === before || (err && err.id === e.id && before.errors?.at(-1) !== err)) rejected.push({ id: e.id, msg: err?.msg || 'Rejected' });
      accepted.push(rec);
      t.sinceSnap++;
      sideEffects(before, t.state, rec).catch((x) => log.error(`${id}: print error:`, x.message));
      if (rec.type === 'day.close' && t.state.day.no !== before.day.no) archiveDay(before);
    }
    if (accepted.length) t.broadcast(accepted);
    if (t.sinceSnap >= 50) { t.writeSnapshot(); t.sinceSnap = 0; }
    return { seq: t.seq, rejected };
  };

  t.archiveFiles = () => fs.readdirSync(path.join(dir, 'archive')).filter((f) => /^z-\d{5}\.json$/.test(f)).sort();
  t.readArchive = (f) => readJson(path.join(dir, 'archive', f), null);
  return t;
}

// ---------- all restaurants ----------
export function loadTenants({ dataDir, appDir = path.join(ROOT, 'app'), singleKey = '', log = console }) {
  fs.mkdirSync(dataDir, { recursive: true });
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
      const t = openTenant({ id: x.id, dir, configFile: path.join(dir, 'config.json'), log });
      t.name = x.name || x.id;
      tenants.set(x.id, t);
      keys.push({ hex: x.keyHash, hash: Buffer.from(x.keyHash, 'hex'), id: x.id });
    }
    return { mode: 'multi', tenants, keys };
  }
  const own = path.join(dataDir, 'config.json');
  const t = openTenant({ id: 'default', dir: dataDir, configFile: fs.existsSync(own) ? own : path.join(appDir, 'data', 'config.json'), log });
  tenants.set('default', t);
  if (singleKey) keys.push({ hex: hashKey(singleKey), hash: Buffer.from(hashKey(singleKey), 'hex'), id: 'default' });
  return { mode: 'single', tenants, keys };
}

// Which restaurant does this key open? Compares every hash in constant time.
export function tenantForKey(reg, key) {
  if (reg.mode === 'single' && !reg.keys.length) return reg.tenants.get('default');
  if (!key) return null;
  const h = Buffer.from(hashKey(key), 'hex');
  let found = null;
  for (const k of reg.keys) if (crypto.timingSafeEqual(h, k.hash) && !found) found = k.id;
  return found ? reg.tenants.get(found) : null;
}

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

export function createApp({ dataDir, appDir = path.join(ROOT, 'app'), singleKey = '', log = console } = {}) {
  const reg = loadTenants({ dataDir, appDir, singleKey, log });
  const APP = path.resolve(appDir);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) {
        if (url.pathname === '/api/ping') return json(res, 200, { ok: true, version: C.VERSION });
        const t = tenantForKey(reg, req.headers['x-tf-key'] || url.searchParams.get('key'));
        if (!t) return json(res, 401, { error: 'Wrong key' });
        if (url.pathname === '/api/health') return json(res, 200, { ok: true, location: t.id, seq: t.seq, day: t.state.day.no, version: C.VERSION });
        if (url.pathname === '/api/config') return json(res, 200, t.config);
        if (url.pathname === '/api/state') {
          const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 5000);
          return json(res, 200, { seq: t.seq, state: t.state, known: ids.filter((i) => t.seen.has(i)) });
        }
        if (url.pathname === '/api/events') {
          if (req.method !== 'POST') return json(res, 405, { error: 'Use POST' });
          const body = await readBody(req);
          if (!Array.isArray(body.events)) return json(res, 400, { error: 'Send {events: [...]}' });
          if (body.events.length > 500) return json(res, 413, { error: 'At most 500 events per request' });
          return json(res, 200, await t.ingest(body.events));
        }
        if (url.pathname === '/api/stream') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
          res.write(`event: hello\ndata: ${JSON.stringify({ seq: t.seq })}\n\n`);
          t.clients.add(res);
          const ping = setInterval(() => res.write(': ping\n\n'), 20000);
          req.on('close', () => { t.clients.delete(res); clearInterval(ping); });
          return;
        }
        if (url.pathname === '/api/print-test' && req.method === 'POST') {
          const { target } = await readBody(req);
          if (target !== 'receipt' && !t.config.stations?.[target]) return json(res, 400, { error: 'Unknown printer' });
          const configured = await t.print(target, new Ticket().center().big().text('TableFlow').big(false).text(`Test print: ${target}`).text(new Date().toLocaleString('nl-BE')).cut());
          return json(res, 200, { ok: true, configured });
        }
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
    for (const t of reg.tenants.values()) for (const c of t.clients) c.end();
    saveAll(); server.close(() => resolve());
  });
  return { server, reg, saveAll, close };
}
