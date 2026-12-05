// server.js: TableFlow sync server. Runs on one small always-on machine in the restaurant
// (mini PC, Raspberry Pi, the kitchen PC). No dependencies: `node server/server.js`.
//
// - Serves the app (POS, kitchen screen, reports) to every tablet on the restaurant network.
// - Keeps the one true event log (data/events.jsonl) and the reduced state (data/snapshot.json).
// - Pushes every new event to all screens live (Server-Sent Events).
// - Prints kitchen tickets per station and receipts on ESC/POS network printers (data/printers.json).
// - On "day.close" (Z-report) it archives the day to data/archive/.
//
// Env: PORT (default 8080), TF_DATA (data folder), TF_KEY (optional shared key for API calls).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as C from '../app/core.js';
import { kitchenTicket, receiptTicket, send } from './escpos.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'app');
const DATA = path.resolve(process.env.TF_DATA || path.join(ROOT, 'data'));
const PORT = Number(process.env.PORT || 8080);
const KEY = process.env.TF_KEY || '';
fs.mkdirSync(path.join(DATA, 'archive'), { recursive: true });

const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const CONFIG_FILE = fs.existsSync(path.join(DATA, 'config.json')) ? path.join(DATA, 'config.json') : path.join(APP, 'data', 'config.json');
let config = readJson(CONFIG_FILE);
const printers = () => readJson(path.join(DATA, 'printers.json'), {});

// ---------- event store ----------
const SNAP = path.join(DATA, 'snapshot.json');
const LOG = path.join(DATA, 'events.jsonl');
let { seq, state, seen } = (() => {
  const snap = readJson(SNAP, null);
  let st = snap?.state || C.initialState(config);
  let sq = snap?.seq || 0;
  const ids = new Set(snap?.seen || []);
  if (fs.existsSync(LOG)) {
    for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { console.error('Skipping a damaged log line'); continue; }
      if (e.seq <= sq) continue;
      st = C.apply(config, st, e); sq = e.seq; ids.add(e.id);
    }
  }
  return { seq: sq, state: st, seen: ids };
})();
console.log(`Loaded state at event ${seq}, business day ${state.day.no}`);

function writeSnapshot() {
  const tmp = SNAP + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ seq, state, seen: [...seen].slice(-5000), at: new Date().toISOString() }));
  fs.renameSync(tmp, SNAP);
}
let sinceSnap = 0;

const clients = new Set();
function broadcast(events) {
  const msg = `data: ${JSON.stringify(events)}\n\n`;
  for (const res of clients) res.write(msg);
}

async function ingest(events) {
  const accepted = []; const rejected = [];
  for (const e of events) {
    if (!e || typeof e.id !== 'string' || typeof e.type !== 'string') { rejected.push({ id: e?.id, msg: 'Malformed event' }); continue; }
    if (seen.has(e.id)) continue; // already have it (client retry)
    const before = state;
    const rec = { ...e, seq: ++seq, receivedAt: new Date().toISOString() };
    state = C.apply(config, state, rec);
    seen.add(e.id);
    fs.appendFileSync(LOG, JSON.stringify(rec) + '\n');
    const err = state.errors?.at(-1);
    if (err && err.id === e.id) rejected.push({ id: e.id, msg: err?.msg || 'Rejected' });
    accepted.push(rec);
    sinceSnap++;
    sideEffects(before, state, rec).catch((x) => console.error('Print error:', x.message));
    if (rec.type === 'day.close' && state.day.no !== before.day.no) archiveDay(before, rec);
  }
  if (accepted.length) broadcast(accepted);
  if (sinceSnap >= 50) { writeSnapshot(); sinceSnap = 0; }
  return { seq, rejected };
}

function archiveDay(before, rec) {
  const z = state.zReports.at(-1);
  const file = path.join(DATA, 'archive', `z-${String(z.zNo).padStart(5, '0')}.json`);
  fs.writeFileSync(file, JSON.stringify({ z, receipts: before.receipts, orders: before.orders, voids: before.voids, clock: before.clockLog, drawers: before.drawerLog }, null, 1));
  writeSnapshot(); sinceSnap = 0;
  fs.renameSync(LOG, path.join(DATA, 'archive', `events-day-${String(z.zNo).padStart(5, '0')}.jsonl`));
  console.log(`Day ${z.zNo} closed and archived: ${file}`);
}

// ---------- printing ----------
const PRINT_LOG = path.join(DATA, 'print-log.txt');
async function print(target, ticket) {
  const p = printers()[target];
  if (!p?.host) {
    fs.appendFileSync(PRINT_LOG, `\n===== ${target} ${new Date().toISOString()} (no printer set: data/printers.json) =====\n${ticket.toText()}\n`);
    return;
  }
  try { await send(p, ticket.buffer()); } catch (err) {
    fs.appendFileSync(PRINT_LOG, `\n===== FAILED ${target} ${err.message} =====\n${ticket.toText()}\n`);
    broadcast([{ id: 'sys-' + Date.now(), type: 'sys.printError', target, msg: err.message, at: new Date().toISOString() }]);
  }
}

async function sideEffects(before, after, e) {
  if (e.type === 'order.send' || e.type === 'order.fire') {
    for (const t of Object.values(after.tickets)) {
      const old = before.tickets[t.id];
      const nowLive = !t.held && t.orderId === e.orderId;
      if (nowLive && (!old || old.held)) await print(t.station, kitchenTicket(config, t));
    }
  }
  if (e.type === 'payment.add' && e.print && after.receipts.length > before.receipts.length) {
    await print('receipt', receiptTicket(config, after.receipts.at(-1)));
  }
}

// ---------- http ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
const readBody = (req, limit = 2e6) => new Promise((resolve, reject) => {
  let n = 0; const chunks = [];
  req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('Too large')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
  req.on('error', reject);
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      if (KEY && req.headers['x-tf-key'] !== KEY && url.searchParams.get('key') !== KEY) return json(res, 401, { error: 'Wrong key' });
      if (url.pathname === '/api/health') return json(res, 200, { ok: true, seq, day: state.day.no, version: C.VERSION });
      if (url.pathname === '/api/config') return json(res, 200, config);
      if (url.pathname === '/api/state') {
        const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean);
        return json(res, 200, { seq, state, known: ids.filter((i) => seen.has(i)) });
      }
      if (url.pathname === '/api/events' && req.method === 'POST') {
        const body = await readBody(req);
        return json(res, 200, await ingest(Array.isArray(body.events) ? body.events : []));
      }
      if (url.pathname === '/api/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(`event: hello\ndata: ${JSON.stringify({ seq })}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clients.delete(res); clearInterval(ping); });
        return;
      }
      if (url.pathname === '/api/print-test' && req.method === 'POST') {
        const { target } = await readBody(req);
        const { Ticket } = await import('./escpos.js');
        await print(target, new Ticket().center().big().text('TableFlow').big(false).text(`Test print: ${target}`).text(new Date().toLocaleString('nl-BE')).cut());
        return json(res, 200, { ok: true, configured: !!printers()[target]?.host });
      }
      if (url.pathname === '/api/archive') {
        const files = fs.readdirSync(path.join(DATA, 'archive')).filter((f) => f.startsWith('z-')).sort();
        const f = url.searchParams.get('file');
        if (f && files.includes(f)) return json(res, 200, readJson(path.join(DATA, 'archive', f)));
        return json(res, 200, { files });
      }
      return json(res, 404, { error: 'Not found' });
    }
    // static files
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = path.join(APP, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(APP) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    console.error(err);
    json(res, 500, { error: err.message });
  }
});

process.on('SIGINT', () => { writeSnapshot(); process.exit(0); });
process.on('SIGTERM', () => { writeSnapshot(); process.exit(0); });
server.listen(PORT, () => console.log(`TableFlow ${C.VERSION} on http://localhost:${PORT}  (data: ${DATA})`));
