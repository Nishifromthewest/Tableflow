// Server tests: tenant isolation, keys, PIN sessions, validation. Each test starts a real HTTP
// server on a random port with its own temporary data folder.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp, hashKey } from '../server/app.js';
import * as C from '../app/core.js';

const baseConfig = JSON.parse(fs.readFileSync(new URL('../app/data/config.json', import.meta.url)));
const quiet = { log() {}, error() {} };
const apps = [];
after(async () => { for (const a of apps) await a.close(); });

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'tf-')); }
async function start(opts) {
  const app = createApp({ log: quiet, ...opts });
  apps.push(app);
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (p, { key, method = 'GET', body, headers = {} } = {}) => {
    const h = { ...headers };
    if (key) h['x-tf-key'] = key;
    if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
    const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: j, text };
  };
  return { app, base, call };
}

// Two restaurants, each with its own folder, config and key.
function twoTenants() {
  const dir = tmp();
  const mk = (id, name) => {
    const cfg = JSON.parse(JSON.stringify(baseConfig));
    cfg.location = { ...cfg.location, id, name };
    fs.mkdirSync(path.join(dir, 'tenants', id), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tenants', id, 'config.json'), JSON.stringify(cfg));
  };
  mk('alpha', 'Alpha Sushi'); mk('beta', 'Beta Grill');
  fs.writeFileSync(path.join(dir, 'tenants.json'), JSON.stringify([
    { id: 'alpha', name: 'Alpha Sushi', keyHash: hashKey('alpha-key-123456') },
    { id: 'beta', name: 'Beta Grill', keyHash: hashKey('beta-key-1234567') },
  ]));
  return dir;
}

let n = 0;
const ev = (type, p = {}) => ({ id: `T${process.pid}-${++n}`, type, at: '2026-12-05T18:00:00.000Z', device: 'POS1', staff: 'ana', ...p });

test('single mode refuses to start without a key (unless allowed for a local test)', () => {
  assert.throws(() => createApp({ dataDir: tmp(), log: quiet }), /TF_KEY/);
  assert.throws(() => createApp({ dataDir: tmp(), singleKey: 'short', log: quiet }), /too short/);
});

test('tenant isolation: a key only opens its own restaurant', async () => {
  const { call } = await start({ dataDir: twoTenants() });
  const A = 'alpha-key-123456'; const B = 'beta-key-1234567';
  assert.equal((await call('/api/state')).status, 401);
  assert.equal((await call('/api/state', { key: 'guess' })).status, 401);
  assert.equal((await call('/api/config', { key: A })).body.location.id, 'alpha');
  assert.equal((await call('/api/config', { key: B })).body.location.id, 'beta');

  // Alpha opens an order; Beta must not see it, and Alpha's log lands in Alpha's folder only.
  const r = await call('/api/events', { key: A, method: 'POST', body: { events: [ev('order.open', { orderId: 'SECRET', tableId: 3, name: 'Guest of Alpha' })] } });
  assert.deepEqual(r.body.rejected, []);
  const sa = (await call('/api/state', { key: A })).body;
  const sb = (await call('/api/state', { key: B })).body;
  assert.ok(sa.state.orders.SECRET);
  assert.equal(sb.state.orders.SECRET, undefined);
  assert.equal(sb.seq, 0);
  assert.equal(JSON.stringify(sb).includes('Guest of Alpha'), false);
  // Asking for Alpha's event ids with Beta's key reveals nothing either.
  const known = (await call(`/api/state?ids=${encodeURIComponent(sa.state.orders.SECRET ? Object.keys(sa.state.orders)[0] : '')}`, { key: B })).body.known;
  assert.deepEqual(known, []);

  // An event that claims to belong to another location is refused.
  const cross = await call('/api/events', { key: B, method: 'POST', body: { events: [ev('order.open', { orderId: 'X', tableId: 1, loc: 'alpha' })] } });
  assert.match(cross.body.rejected[0].msg, /another location/);
  assert.equal((await call('/api/state', { key: A })).body.state.orders.X, undefined);

  // The same event id in two restaurants is two different events (no cross-tenant dedup).
  const shared = ev('order.open', { orderId: 'S', tableId: 2 });
  await call('/api/events', { key: A, method: 'POST', body: { events: [shared] } });
  await call('/api/events', { key: B, method: 'POST', body: { events: [shared] } });
  assert.ok((await call('/api/state', { key: B })).body.state.orders.S);

  // Archives and reports are per restaurant too.
  const mgrB = { 'x-tf-session': (await call('/api/login', { key: B, method: 'POST', body: { pin: '9999' } })).body.token };
  assert.deepEqual((await call('/api/archive', { key: B, headers: mgrB })).body.files, []);
  assert.equal((await call('/api/archive?file=../../tenants.json', { key: B, headers: mgrB })).status, 404);
  // Closed days need a manager: not with a key alone, a server's PIN, or another restaurant's manager.
  const anaB = { 'x-tf-session': (await call('/api/login', { key: B, method: 'POST', body: { pin: '1111' } })).body.token };
  for (const p of ['/api/archive', '/api/reports']) {
    assert.equal((await call(p, { key: B })).status, 403);
    assert.equal((await call(p, { key: B, headers: anaB })).status, 403);
    assert.equal((await call(p, { key: A, headers: mgrB })).status, 403);
    assert.equal((await call(p, { key: B, headers: mgrB })).status, 200);
  }
});

test('tenant isolation: live stream only carries your own restaurant', async () => {
  const { base, call } = await start({ dataDir: twoTenants() });
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/stream?key=beta-key-1234567', { signal: ctrl.signal });
  const reader = res.body.getReader();
  let got = '';
  const read = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; got += new TextDecoder().decode(value); } } catch { /* aborted */ } })();
  await call('/api/events', { key: 'alpha-key-123456', method: 'POST', body: { events: [ev('order.open', { orderId: 'ONLY-ALPHA', tableId: 4 })] } });
  await call('/api/events', { key: 'beta-key-1234567', method: 'POST', body: { events: [ev('order.open', { orderId: 'BETA-OWN', tableId: 4 })] } });
  await new Promise((r) => setTimeout(r, 150));
  ctrl.abort(); await read;
  assert.ok(got.includes('BETA-OWN'));
  assert.equal(got.includes('ONLY-ALPHA'), false);
});

test('PINs never reach the tablet; login gives a session; wrong PINs lock out', async () => {
  const { call } = await start({ dataDir: tmp(), singleKey: 'restaurant-key-1' });
  const K = 'restaurant-key-1';
  const cfg = (await call('/api/config', { key: K })).body;
  assert.equal(JSON.stringify(cfg).includes('"pin"'), false);
  assert.deepEqual(cfg.pinLengths, [4]);
  assert.equal((await call('/data/config.json')).status, 404);
  const ok = await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } });
  assert.equal(ok.status, 200); assert.equal(ok.body.staff.role, 'manager'); assert.ok(ok.body.token.length > 20);
  assert.equal((await call('/api/login', { key: 'nope-nope-nope', method: 'POST', body: { pin: '9999' } })).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await call('/api/login', { key: K, method: 'POST', body: { pin: '1234' } })).status, 401);
  assert.equal((await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).status, 429, 'locked out after 5 wrong PINs');
});

test('a PIN of your own does not let you keep guessing another one', async () => {
  const dir = tmp();
  const cfg = JSON.parse(JSON.stringify(baseConfig));
  cfg.staff.push({ id: 'lea', name: 'Lea', role: 'server', pin: '135790' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const { app } = await start({ dataDir: dir, singleKey: 'restaurant-key-1' });
  const t = app.reg.tenants.get('default');
  const T0 = Date.parse('2026-12-24T18:00:00Z');
  let wrong = 0; let r;
  for (let i = 0; i < 40; i++) {
    r = t.login(String(3000 + i), '10.0.0.5', T0 + i * 1000);
    if (r.code === 429) break;
    wrong++;
    if (i % 4 === 3) t.login('1111', '10.0.0.5', T0 + i * 1000); // their own PIN in between
  }
  assert.equal(wrong, 20); assert.equal(r.code, 429);
  assert.equal(t.login('9999', '10.0.0.5', T0 + 60e3).code, 429);
  assert.ok(t.login('9999', '10.0.0.6', T0 + 60e3).token, 'another tablet still works');
  assert.ok(t.login('9999', '10.0.0.5', T0 + 16 * 60e3).token, 'open again after 15 minutes');
  // Mixed lengths: the tablet tries the first 4 digits of a 6-digit PIN first. Not a wrong try.
  for (let i = 0; i < 60; i++) { t.login('1357', '10.0.0.7', T0 + i); assert.ok(t.login('135790', '10.0.0.7', T0 + i).token); }
});

test('limits: orders per integration key, test prints; a refused online order is not logged again and again', async () => {
  const dir = tmp(); const K = 'restaurant-key-11';
  const { app, call } = await start({ dataDir: dir, singleKey: K, onlinePull: false });
  const t = app.reg.tenants.get('default');
  const order = (id, x = {}) => ({ externalId: id, source: 'web', type: 'takeaway', customer: { name: 'Test' }, lines: [{ itemId: 'karaage', qty: 1 }], ...x });
  const seq = t.seq;
  for (let i = 0; i < 5; i++) assert.equal((await t.onlineOrder(order('BAD', { lines: [{ itemId: 'karaage', qty: -1 }] }), 'website')).code, 422);
  assert.equal(t.seq, seq, 'nothing logged for a refused order');
  for (let i = 0; i < 60; i++) assert.equal((await t.onlineOrder(order('L' + i), 'shop', { limit: true })).code, 200);
  assert.equal((await t.onlineOrder(order('L60'), 'shop', { limit: true })).code, 429);
  assert.equal((await t.onlineOrder(order('L3'), 'shop', { limit: true })).body.duplicate, true, 'a repeat is still answered');
  assert.equal((await t.onlineOrder(order('L60'), 'website')).code, 200, 'the website pull has no limit');
  const codes = [];
  for (let i = 0; i < 31; i++) codes.push((await call('/api/print-test', { key: K, method: 'POST', body: { target: 'receipt' } })).status);
  assert.deepEqual([codes.filter((c) => c === 200).length, codes.at(-1)], [30, 429]);
});

test('server checks the PIN session for sensitive events (TF-01)', async () => {
  const dir = tmp();
  const { call } = await start({ dataDir: dir, singleKey: 'restaurant-key-2' });
  const K = 'restaurant-key-2';
  const post = (events) => call('/api/events', { key: K, method: 'POST', body: { events } });
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;

  // Day close by a tablet that only claims to be the manager: refused.
  let r = await post([ev('day.close', { staff: 'sam' })]);
  assert.match(r.body.rejected[0].msg, /manager PIN/);
  // A server's own token does not make them a manager.
  r = await post([ev('day.close', { staff: 'ana', approvedBy: 'sam', auth: { approver: ana } })]);
  assert.match(r.body.rejected[0].msg, /manager PIN/);
  // Clocking someone else in without their PIN: refused.
  r = await post([ev('clock.in', { staff: 'sam', auth: { staff: ana } })]);
  assert.match(r.body.rejected[0].msg, /PIN/);
  // With the right sessions it works, and the token is never stored or sent back.
  r = await post([ev('clock.in', { staff: 'ana', auth: { staff: ana } }), ev('day.close', { staff: 'ana', approvedBy: 'sam', auth: { approver: sam } })]);
  assert.deepEqual(r.body.rejected, []);
  const st = (await call('/api/state', { key: K })).body.state;
  assert.equal(st.zReports.length, 1);
  assert.ok(st.clock.ana);
  const logs = fs.readFileSync(path.join(dir, 'snapshot.json'), 'utf8') + fs.readdirSync(path.join(dir, 'archive')).map((f) => fs.readFileSync(path.join(dir, 'archive', f), 'utf8')).join('');
  assert.equal(logs.includes(sam) || logs.includes(ana), false, 'session tokens are not written to disk logs');
  // Logging out kills the session.
  await call('/api/logout', { key: K, method: 'POST', body: { token: ana } });
  r = await post([ev('clock.out', { staff: 'ana', auth: { staff: ana } })]);
  assert.match(r.body.rejected[0].msg, /PIN/);
});

test('API validation: JSON only, header key for writes, bad events rejected, prices from the menu', async () => {
  const { call } = await start({ dataDir: tmp(), singleKey: 'restaurant-key-3' });
  const K = 'restaurant-key-3';
  // CSRF-style text/plain post is refused
  assert.equal((await call('/api/events', { key: K, method: 'POST', body: '{"events":[]}', headers: { 'content-type': 'text/plain' } })).status, 415);
  // key in the URL is not enough for a write
  assert.equal((await call('/api/events?key=' + K, { method: 'POST', body: { events: [] } })).status, 401);
  assert.equal((await call('/api/events', { key: K, method: 'POST', body: '{bad json' })).status, 400);
  assert.equal((await call('/api/events', { key: K, method: 'POST', body: { nope: 1 } })).status, 400);
  const r = await call('/api/events', { key: K, method: 'POST', body: { events: [{ id: 'x' }, ev('made.up'), ev('order.open', { orderId: 'P', tableId: 1 })] } });
  assert.equal(r.body.rejected.length, 2);
  // A tablet sets its own price: refused (TF-04)
  const line = C.buildLine(baseConfig, baseConfig.menu.items.find((i) => i.id === 'miso'), { lineId: 'LP1' });
  const cheap = await call('/api/events', { key: K, method: 'POST', body: { events: [ev('lines.add', { orderId: 'P', lines: [{ ...line, unit: 1, name: 'Free sake' }] })] } });
  assert.match(cheap.body.rejected[0].msg, /menu/);
  const fair = await call('/api/events', { key: K, method: 'POST', body: { events: [ev('lines.add', { orderId: 'P', lines: [line] })] } });
  assert.deepEqual(fair.body.rejected, []);
  // static path traversal
  assert.equal((await call('/..%2f..%2fpackage.json')).status, 404);
  assert.equal((await call('/%2e%2e/server/app.js')).status, 404);
});

test('state survives a restart (snapshot + log replay) per tenant', async () => {
  const dir = twoTenants();
  const first = await start({ dataDir: dir });
  await first.call('/api/events', { key: 'alpha-key-123456', method: 'POST', body: { events: [ev('order.open', { orderId: 'KEEP', tableId: 5 })] } });
  await first.app.close();
  const second = await start({ dataDir: dir });
  assert.ok((await second.call('/api/state', { key: 'alpha-key-123456' })).body.state.orders.KEEP);
  assert.equal((await second.call('/api/state', { key: 'beta-key-1234567' })).body.state.orders.KEEP, undefined);
});

test('bad tenants.json or a broken restaurant config stops the server from starting', () => {
  const dir = twoTenants();
  fs.writeFileSync(path.join(dir, 'tenants.json'), JSON.stringify([{ id: '../evil', keyHash: hashKey('x') }]));
  assert.throws(() => createApp({ dataDir: dir, log: quiet }), /Bad tenant id/);
  const dir2 = twoTenants();
  const list = JSON.parse(fs.readFileSync(path.join(dir2, 'tenants.json')));
  list[1].keyHash = list[0].keyHash;
  fs.writeFileSync(path.join(dir2, 'tenants.json'), JSON.stringify(list));
  assert.throws(() => createApp({ dataDir: dir2, log: quiet }), /share one key/);
  const dir3 = twoTenants();
  const cfgFile = path.join(dir3, 'tenants', 'beta', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile)); cfg.menu.items[0].price = 'cheap';
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  assert.throws(() => createApp({ dataDir: dir3, log: quiet }), /beta: config has problems/);
});

test('payments need a PIN session of the person they are booked on (QA round 2)', async () => {
  const { call } = await start({ dataDir: tmp(), singleKey: 'restaurant-key-4' });
  const K = 'restaurant-key-4';
  const post = (events) => call('/api/events', { key: K, method: 'POST', body: { events } });
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  const line = C.buildLine(baseConfig, baseConfig.menu.items.find((i) => i.id === 'miso'), { lineId: 'PAYL1' });
  await post([ev('order.open', { orderId: 'PAY', tableId: 2 }), ev('lines.add', { orderId: 'PAY', lines: [line] }), ev('order.send', { orderId: 'PAY' })]);
  const st = (await call('/api/state', { key: K })).body.state;
  const pm = C.preparePayment(baseConfig, st, { orderId: 'PAY', device: 'POS1', method: 'card', at: '2026-12-05T19:00:00.000Z', paymentId: 'PAYP', staff: 'marc' });
  // Booked on Marc, but only Ana signed in on this tablet: refused.
  let r = await post([ev('payment.add', { ...pm, staff: 'marc', auth: { staff: ana } })]);
  assert.match(r.body.rejected[0].msg, /PIN/);
  r = await post([ev('payment.add', { ...pm, staff: 'marc' })]);
  assert.match(r.body.rejected[0].msg, /PIN/);
  const pa = C.preparePayment(baseConfig, st, { orderId: 'PAY', device: 'POS1', method: 'card', at: '2026-12-05T19:00:00.000Z', paymentId: 'PAYA', staff: 'ana' });
  r = await post([ev('payment.add', { ...pa, auth: { staff: ana } })]);
  assert.deepEqual(r.body.rejected, []);
  assert.equal((await call('/api/state', { key: K })).body.state.receipts[0].staff, 'ana');
});

test('backup: every Z copies the data folder elsewhere; manual backup needs a manager', async () => {
  const data = tmp(); const bdir = tmp();
  const { call } = await start({ dataDir: data, singleKey: 'restaurant-key-5', backupDir: bdir });
  const K = 'restaurant-key-5';
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'BK', tableId: 1 }), ev('order.cancel', { orderId: 'BK', auth: { staff: ana } }), ev('day.close', { staff: 'sam', auth: { staff: sam } })] } });
  const copies = fs.readdirSync(bdir).filter((f) => f.startsWith('backup-'));
  assert.equal(copies.length, 1);
  const inside = fs.readdirSync(path.join(bdir, copies[0], 'archive'));
  assert.ok(inside.includes('z-00001.json') && inside.some((f) => f.startsWith('events-day-')));
  assert.equal(fs.existsSync(path.join(bdir, copies[0], 'sessions.json')), false, 'login sessions are not copied');
  assert.equal((await call('/api/backup', { key: K, method: 'POST', body: { token: ana } })).status, 403);
  assert.equal((await call('/api/backup', { key: K, method: 'POST', body: { token: sam } })).status, 200);
  const { backup } = await import('../server/backup.js');
  assert.throws(() => backup(data, path.join(data, 'inside')), /outside/);
  // keeps only the newest N
  for (let i = 0; i < 4; i++) backup(data, bdir, { keep: 2, now: new Date(Date.UTC(2027, 0, 1, 0, i)) });
  assert.equal(fs.readdirSync(bdir).filter((f) => f.startsWith('backup-')).length, 2);
});

test('a menu change between a crash and the restart does not lose the day (replay with the old config)', async () => {
  const dir = tmp();
  const cfg = JSON.parse(JSON.stringify(baseConfig));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const first = await start({ dataDir: dir, singleKey: 'restaurant-key-6' });
  const K = 'restaurant-key-6';
  const line = C.buildLine(cfg, cfg.menu.items.find((i) => i.id === 'karaage'), { lineId: 'CRASH1' });
  await first.call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'CR', tableId: 1 }), ev('lines.add', { orderId: 'CR', lines: [line] })] } });
  // "crash": close the HTTP server without the normal shutdown snapshot, so the log has to be replayed
  first.app.server.close(); apps.splice(apps.indexOf(first.app), 1);
  // the owner raises the price and adds a table before the server comes back
  cfg.menu.items.find((i) => i.id === 'karaage').price += 100;
  cfg.tables.push({ id: 99, zone: cfg.tables[0].zone, seats: 2 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const second = await start({ dataDir: dir, singleKey: K });
  const st = (await second.call('/api/state', { key: K })).body.state;
  assert.equal(st.orders.CR.lines.length, 1, 'the line ordered before the crash is still there');
  assert.equal(st.orders.CR.lines[0].unit, line.unit, 'at the price it had');
  assert.ok(st.tables[99], 'the new table exists');
  const pub = (await second.call('/api/config', { key: K })).body;
  assert.equal(pub.menu.items.find((i) => i.id === 'karaage').price, line.unit + 100);
  assert.ok(pub.configVersion);
  // new orders use the new price
  const l2 = C.buildLine(cfg, cfg.menu.items.find((i) => i.id === 'karaage'), { lineId: 'CRASH2' });
  const r = await second.call('/api/events', { key: K, method: 'POST', body: { events: [ev('lines.add', { orderId: 'CR', lines: [l2] })] } });
  assert.deepEqual(r.body.rejected, []);
  // and a third start (no change) is stable
  await second.app.close(); apps.splice(apps.indexOf(second.app), 1);
  const third = await start({ dataDir: dir, singleKey: K });
  assert.equal((await third.call('/api/state', { key: K })).body.state.orders.CR.lines.length, 2);
});

test('tablets with their own key: linked by a manager, bound to one device name, revocable', async () => {
  const dir = tmp();
  const cfg = JSON.parse(JSON.stringify(baseConfig)); cfg.requireDeviceTokens = true;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const { call } = await start({ dataDir: dir, singleKey: 'restaurant-key-7' });
  const K = 'restaurant-key-7';
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  // the restaurant key alone may only sign in and link tablets
  assert.equal((await call('/api/state', { key: K })).status, 403);
  assert.equal((await call('/api/events', { key: K, method: 'POST', body: { events: [] } })).status, 403);
  assert.equal((await call('/api/devices/enroll', { key: K, method: 'POST', body: { device: 'POS1', token: ana } })).status, 403, 'a server cannot link tablets');
  const en = (await call('/api/devices/enroll', { key: K, method: 'POST', body: { device: 'POS1', token: sam } })).body;
  assert.ok(en.deviceToken.startsWith('dev_'));
  assert.equal((await call('/api/devices/enroll', { key: K, method: 'POST', body: { device: 'POS1', token: sam } })).status, 400, 'one key per device name');
  const D = en.deviceToken;
  assert.equal((await call('/api/state', { key: D })).status, 200);
  // events must come from the device the key belongs to
  let r = await call('/api/events', { key: D, method: 'POST', body: { events: [ev('order.open', { orderId: 'DV1', tableId: 1, device: 'POS2' })] } });
  assert.match(r.body.rejected[0].msg, /another device/);
  r = await call('/api/events', { key: D, method: 'POST', body: { events: [ev('order.open', { orderId: 'DV1', tableId: 1, device: 'POS1' })] } });
  assert.deepEqual(r.body.rejected, []);
  const list = (await call('/api/devices/list', { key: D, method: 'POST', body: { token: sam } })).body;
  assert.equal(list.devices.length, 1); assert.equal(list.you, 'POS1');
  assert.equal(JSON.stringify(list).includes(D), false, 'keys are never listed');
  // lost tablet: revoke, and its key stops working at once
  assert.equal((await call('/api/devices/revoke', { key: K, method: 'POST', body: { device: 'POS1', token: sam } })).body.revoked, 1);
  assert.equal((await call('/api/state', { key: D })).status, 401);
  // a device key of restaurant A never opens restaurant B
  assert.equal(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8').includes(D), false, 'only the hash is stored');
});

test('a tablet key of one restaurant does not open another', async () => {
  const { call } = await start({ dataDir: twoTenants() });
  const A = 'alpha-key-123456'; const B = 'beta-key-1234567';
  const sam = (await call('/api/login', { key: A, method: 'POST', body: { pin: '9999' } })).body.token;
  const D = (await call('/api/devices/enroll', { key: A, method: 'POST', body: { device: 'POS1', token: sam } })).body.deviceToken;
  assert.equal((await call('/api/config', { key: D })).body.location.id, 'alpha');
  // a manager session of Alpha is worthless at Beta
  assert.equal((await call('/api/devices/enroll', { key: B, method: 'POST', body: { device: 'POS9', token: sam } })).status, 403);
});

test('kitchen-screen pilot: end of service archives the log and makes a backup', async () => {
  const dir = tmp(); const bdir = tmp();
  const cfg = JSON.parse(JSON.stringify(baseConfig)); cfg.pilotMode = 'kds-only';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const { call } = await start({ dataDir: dir, singleKey: 'restaurant-key-8', backupDir: bdir });
  const K = 'restaurant-key-8';
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const line = C.buildLine(cfg, cfg.menu.items.find((i) => i.id === 'miso'), { lineId: 'SE1' });
  const r = await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'SE', tableId: 1 }), ev('lines.add', { orderId: 'SE', lines: [line] }), ev('order.send', { orderId: 'SE' }), ev('order.close', { orderId: 'SE' }), ev('service.end', { staff: 'sam', auth: { staff: sam } })] } });
  assert.deepEqual(r.body.rejected, []);
  assert.ok(fs.readdirSync(path.join(dir, 'archive')).some((f) => f.startsWith('events-service-')));
  assert.equal(fs.existsSync(path.join(dir, 'events.jsonl')), false);
  assert.equal(fs.readdirSync(bdir).filter((f) => f.startsWith('backup-')).length, 1);
  assert.deepEqual((await call('/api/state', { key: K })).body.state.orders, {});
});

test('menu editor over the API: manager only, saved, survives a restart, pushed live', async () => {
  const dir = tmp();
  const first = await start({ dataDir: dir, singleKey: 'restaurant-key-9' });
  const K = 'restaurant-key-9';
  const sam = (await first.call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const ana = (await first.call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  const change = { op: 'item.update', id: 'karaage', fields: { price: 1250 } };
  assert.equal((await first.call('/api/menu', { key: K, method: 'POST', body: { changes: [change], token: ana } })).status, 403);
  const bad = await first.call('/api/menu', { key: K, method: 'POST', body: { changes: [{ op: 'item.update', id: 'karaage', fields: { price: -1 } }], token: sam } });
  assert.equal(bad.status, 400);
  const v0 = (await first.call('/api/config', { key: K })).body.configVersion;
  // a line ordered before the change
  const old = C.buildLine(baseConfig, baseConfig.menu.items.find((i) => i.id === 'karaage'), { lineId: 'MEN1' });
  await first.call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'MEN', tableId: 3 }), ev('lines.add', { orderId: 'MEN', lines: [old] })] } });
  const ok = await first.call('/api/menu', { key: K, method: 'POST', body: { changes: [change], token: sam } });
  assert.equal(ok.status, 200); assert.notEqual(ok.body.configVersion, v0);
  const cfg = (await first.call('/api/config', { key: K })).body;
  assert.equal(cfg.menu.items.find((i) => i.id === 'karaage').price, 1250);
  assert.equal(JSON.stringify(cfg).includes('"pin"'), false);
  assert.ok(fs.readFileSync(path.join(dir, 'menu-changes.jsonl'), 'utf8').includes('"by":"sam"'));
  // old price is refused now, new price accepted
  const oldAgain = { ...old, lineId: 'MEN2' };
  let r = await first.call('/api/events', { key: K, method: 'POST', body: { events: [ev('lines.add', { orderId: 'MEN', lines: [oldAgain] })] } });
  assert.match(r.body.rejected[0].msg, /menu/);
  // crash and restart: everything replays
  first.app.server.close(); apps.splice(apps.indexOf(first.app), 1);
  const second = await start({ dataDir: dir, singleKey: K });
  const st = (await second.call('/api/state', { key: K })).body.state;
  assert.deepEqual(st.orders.MEN.lines.map((l) => l.unit), [1100]);
  assert.equal((await second.call('/api/config', { key: K })).body.menu.items.find((i) => i.id === 'karaage').price, 1250);
});

// ---------- online orders (v0.5) ----------
const webOrder = (p = {}) => ({ source: 'web', externalId: 'ORD-261205-A1B2C', createdAt: new Date().toISOString(), type: 'takeaway',
  customer: { name: 'Lena' }, readyAt: new Date(Date.now() + 1800e3).toISOString(), note: 'Pittig: medium',
  lines: [{ itemId: 'karaage', name: 'Kip karaage', qty: 2, unitPrice: 1100 }], total: 2200, status: 'new', ...p });

test('online orders pushed with an integration key: manager makes the key, one door only, dedupe, unknown dishes', async () => {
  const dir = tmp();
  const K = 'restaurant-key-9';
  const { call } = await start({ dataDir: dir, singleKey: K, onlinePull: false });
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  assert.equal((await call('/api/integrations/create', { key: K, method: 'POST', body: { name: 'website', token: ana } })).status, 403);
  const mk = await call('/api/integrations/create', { key: K, method: 'POST', body: { name: 'website', token: sam } });
  const IK = mk.body.integrationKey; assert.match(IK, /^int_/);
  assert.equal(fs.readFileSync(path.join(dir, 'integrations.json'), 'utf8').includes(IK), false); // stored hashed
  const bearer = (body) => ({ method: 'POST', body, headers: { authorization: `Bearer ${IK}` } });
  // the integration key opens nothing else
  assert.equal((await call('/api/state', { headers: { authorization: `Bearer ${IK}` } })).status, 403);
  assert.equal((await call('/api/events', bearer({ events: [] }))).status, 403);
  // tablets and the restaurant key cannot hand in online orders, not even as a raw event
  assert.equal((await call('/api/online/orders', { key: K, method: 'POST', body: { order: webOrder() } })).status, 403);
  const raw = await call('/api/events', { key: K, method: 'POST', body: { events: [ev('online.order', { staff: 'online', source: 'web', externalId: 'X', orderId: 'web:X', fulfil: 'takeaway', lines: [{ itemId: 'karaage', qty: 1 }] })] } });
  assert.match(raw.body.rejected[0].msg, /integration key/);
  // in, once
  let r = await call('/api/online/orders', bearer({ order: webOrder() }));
  assert.equal(r.status, 200); assert.equal(r.body.orderId, 'web:ORD-261205-A1B2C'); assert.equal(r.body.duplicate, false);
  r = await call('/api/online/orders', bearer({ order: webOrder() }));
  assert.equal(r.body.duplicate, true);
  const st = (await call('/api/state', { key: K })).body.state;
  const o = st.orders['web:ORD-261205-A1B2C'];
  assert.equal(o.lines[0].unit, 1100); assert.equal(o.name, 'Lena');
  assert.equal(JSON.stringify(st).includes('@'), false); // no e-mail stored
  assert.equal(Object.values(st.tickets).filter((k) => k.orderId === o.id).length, 1);
  // unknown dish: 422 with the ids, nothing stored
  r = await call('/api/online/orders', bearer({ order: webOrder({ externalId: 'ORD-2', lines: [{ itemId: 'pizza', qty: 1 }] }) }));
  assert.equal(r.status, 422); assert.deepEqual(r.body.unknown, ['pizza']);
  // revoked: the key stops at once
  await call('/api/integrations/revoke', { key: K, method: 'POST', body: { name: 'website', token: sam } });
  assert.equal((await call('/api/online/orders', bearer({ order: webOrder({ externalId: 'ORD-3' }) }))).status, 401);
});

test('online orders in the kitchen-screen pilot, and menu import over the API (preview, then apply)', async () => {
  const dir = tmp();
  const cfg = JSON.parse(JSON.stringify(baseConfig)); cfg.pilotMode = 'kds-only';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const K = 'restaurant-key-9';
  const { call } = await start({ dataDir: dir, singleKey: K, onlinePull: false });
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const exp = { categories: [], items: [{ id: 'karaage', cat: 'small', name: 'Chicken karaage', price: 1200, vat: 'food', station: 'kitchen', course: 1 }, { id: 'buta-kakuni', cat: 'small', name: 'Buta kakuni', price: 900, vat: 'food', station: 'kitchen' }] };
  const pv = await call('/api/menu/import', { key: K, method: 'POST', body: { menu: exp, token: sam } });
  assert.equal(pv.body.preview, true); assert.deepEqual(pv.body.counts, { add: 1, update: 1, hide: 0, categories: 0 });
  assert.equal((await call('/api/config', { key: K })).body.menu.items.find((i) => i.id === 'karaage').price, 1100); // preview changes nothing
  const ap = await call('/api/menu/import', { key: K, method: 'POST', body: { menu: exp, token: sam, apply: true } });
  assert.equal(ap.body.ok, true);
  assert.equal((await call('/api/config', { key: K })).body.menu.items.find((i) => i.id === 'karaage').price, 1200);
  const IK = (await call('/api/integrations/create', { key: K, method: 'POST', body: { name: 'website', token: sam } })).body.integrationKey;
  const r = await call('/api/online/orders', { method: 'POST', headers: { authorization: `Bearer ${IK}` }, body: { order: webOrder({ lines: [{ itemId: 'buta-kakuni', qty: 3 }], total: 2700 }) } });
  assert.equal(r.status, 200);
  const st = (await call('/api/state', { key: K })).body.state;
  assert.equal(st.orders['web:ORD-261205-A1B2C'].lines[0].unit, 900);
});

test('website pull: new orders in, unknown dishes held and retried, kitchen progress posted back, old history skipped', async () => {
  const dir = tmp();
  const K = 'restaurant-key-9';
  fs.writeFileSync(path.join(dir, 'online.json'), JSON.stringify({ feedUrl: 'https://site.test/staff/api/tableflow-orders.php', statusUrl: 'https://site.test/staff/api/tableflow-status.php', key: 'pull-key-0123456789' }));
  const feed = [
    webOrder({ externalId: 'OLD', createdAt: '2026-01-01T12:00:00.000Z' }),               // history: skipped on the first run
    webOrder({ externalId: 'DONE', status: 'done' }),                                       // finished on the website: skipped
    webOrder({ externalId: 'A' }),
    webOrder({ externalId: 'B', lines: [{ itemId: 'buta-kakuni', qty: 1 }] }),                // unknown in TableFlow: held
  ];
  const posted = []; const seenAuth = new Set();
  const fakeFetch = async (u, opts = {}) => {
    const url = new URL(u); seenAuth.add(opts.headers?.Authorization);
    if (url.pathname.endsWith('tableflow-orders.php')) {
      const since = Number(url.searchParams.get('since') || 0);
      return new Response(JSON.stringify({ orders: feed.slice(since), cursor: String(feed.length) }), { status: 200 });
    }
    posted.push(JSON.parse(opts.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const { app, call } = await start({ dataDir: dir, singleKey: K, onlinePull: false, fetch: fakeFetch });
  const t = app.reg.tenants.get('default');
  await t.onlinePull.tick();
  let st = (await call('/api/state', { key: K })).body.state;
  assert.deepEqual(Object.keys(st.orders), ['web:A']);
  assert.deepEqual(t.onlinePull.status().held.map((h) => [h.externalId, h.unknown]), [['B', ['buta-kakuni']]]);
  assert.deepEqual([...seenAuth], ['Bearer pull-key-0123456789']);
  assert.ok((await call('/api/health', { key: K })).body.online.held.length === 1);
  // the manager adds the dish: the held order goes through on the next round
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  await call('/api/menu', { key: K, method: 'POST', body: { token: sam, changes: [{ op: 'item.add', item: { id: 'buta-kakuni', cat: 'small', name: 'Buta kakuni', price: 900, vat: 'food', station: 'kitchen' } }] } });
  // kitchen starts A, then makes it ready
  const ka = Object.values(st.tickets).find((k) => k.orderId === 'web:A').id;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('ticket.bump', { ticketId: ka, staff: 'kitchen' })] } });
  await t.onlinePull.tick();
  st = (await call('/api/state', { key: K })).body.state;
  assert.ok(st.orders['web:B']);
  assert.equal(t.onlinePull.status().held.length, 0);
  assert.deepEqual(posted, [{ externalId: 'A', status: 'accepted' }]);
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('ticket.bump', { ticketId: ka, staff: 'kitchen' })] } });
  await t.onlinePull.tick(); await t.onlinePull.tick(); // second round sends nothing new
  assert.deepEqual(posted.slice(1), [{ externalId: 'A', status: 'ready' }]);
  // cursor kept across a restart: nothing is taken in twice
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'online-pull.json'), 'utf8')).cursor, '4');
});

test('website pull refuses plain http to another host and short keys', async () => {
  const { readPullConfig } = await import('../server/online.js');
  const d = tmp();
  fs.writeFileSync(path.join(d, 'online.json'), JSON.stringify({ feedUrl: 'http://site.test/a', statusUrl: 'https://site.test/b', key: 'pull-key-0123456789' }));
  assert.throws(() => readPullConfig(d), /https/);
  fs.writeFileSync(path.join(d, 'online.json'), JSON.stringify({ feedUrl: 'https://site.test/a', statusUrl: 'https://site.test/b', key: 'short' }));
  assert.throws(() => readPullConfig(d), /key/);
});

test('website pull: "done" only for an order really closed at the till, also when the end of service came first', async () => {
  const dir = tmp();
  const K = 'restaurant-key-9';
  const cfg = JSON.parse(JSON.stringify(baseConfig)); cfg.pilotMode = 'kds-only';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, 'online.json'), JSON.stringify({ feedUrl: 'https://site.test/o', statusUrl: 'https://site.test/s', key: 'pull-key-0123456789' }));
  let feed = [webOrder({ externalId: 'C1' })]; const posted = [];
  const fakeFetch = async (u, opts = {}) => {
    if (String(u).includes('/o')) { const r = { orders: feed, cursor: 'x' }; feed = []; return new Response(JSON.stringify(r)); }
    posted.push(JSON.parse(opts.body)); return new Response('{"ok":true}');
  };
  const { app, call } = await start({ dataDir: dir, singleKey: K, onlinePull: false, fetch: fakeFetch });
  const t = app.reg.tenants.get('default');
  await t.onlinePull.tick();
  let st = (await call('/api/state', { key: K })).body.state;
  const k = Object.values(st.tickets)[0].id;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('ticket.bump', { ticketId: k, staff: 'kitchen' })] } });
  await t.onlinePull.tick();
  assert.deepEqual(posted, [{ externalId: 'C1', status: 'accepted' }]);
  // closed at the till and the service ended before the next round
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.close', { orderId: 'web:C1' }), ev('service.end', { staff: 'sam', auth: { staff: sam } })] } });
  st = (await call('/api/state', { key: K })).body.state;
  assert.equal(Object.keys(st.orders).length, 0);
  await t.onlinePull.tick();
  assert.deepEqual(posted.slice(1), [{ externalId: 'C1', status: 'done' }]);
});

test('activity log over the API: manager only, newest first, menu changes included, refused events marked', async () => {
  const dir = tmp(); const K = 'restaurant-key-9';
  const { call } = await start({ dataDir: dir, singleKey: K, onlinePull: false });
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'A1', tableId: 5, at: '2026-12-05T18:00:00.000Z' }), ev('order.open', { orderId: 'A2', tableId: 5, at: '2026-12-05T18:01:00.000Z' })] } });
  await call('/api/menu', { key: K, method: 'POST', body: { token: sam, changes: [{ op: 'item.update', id: 'karaage', fields: { price: 1150 } }] } });
  assert.equal((await call('/api/activity', { key: K, method: 'POST', body: { token: ana } })).status, 403);
  const r = await call('/api/activity', { key: K, method: 'POST', body: { token: sam } });
  const a = r.body.activity;
  assert.equal(a[0].kind, 'menu'); assert.equal(a[0].who, 'Sam');
  assert.deepEqual(a.filter((x) => x.kind === 'order').map((x) => [x.text, !!x.refused]), [['opened table 5', true], ['opened table 5', false]]);
  assert.equal(JSON.stringify(a).includes(sam), false);
});

test('daily stock mail: off without mail.json, sends once a day after the set time, only when something is low', async () => {
  const net = await import('node:net');
  const got = [];
  const smtp = net.createServer((c) => {
    c.setEncoding('utf8'); let data = false; let body = '';
    c.write('220 fake\r\n');
    c.on('data', (d) => {
      for (const line of d.split('\r\n').filter((x, i, a) => i < a.length - 1 || x)) {
        if (data) { if (line === '.') { data = false; got.push(body); c.write('250 queued\r\n'); } else body += line + '\n'; continue; }
        if (/^EHLO/.test(line)) c.write('250-fake\r\n250 AUTH LOGIN\r\n');
        else if (line === 'AUTH LOGIN') c.write('334 VXNlcm5hbWU6\r\n');
        else if (/^(MAIL|RCPT)/.test(line)) c.write('250 ok\r\n');
        else if (line === 'DATA') { data = true; body = ''; c.write('354 go\r\n'); }
        else if (line === 'QUIT') c.end('221 bye\r\n');
        else c.write(got.authStep ? '235 ok\r\n' : (got.authStep = 1, '334 UGFzc3dvcmQ6\r\n'));
      }
    });
  });
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  const dir = tmp(); const K = 'restaurant-key-9';
  fs.writeFileSync(path.join(dir, 'mail.json'), JSON.stringify({ host: '127.0.0.1', port: smtp.address().port, secure: false, starttls: false, user: 'u', pass: 'p', from: 'TableFlow <stock@example.test>', to: ['chef@example.test'], at: '11:00' }));
  const { app, call } = await start({ dataDir: dir, singleKey: K, onlinePull: false });
  const t = app.reg.tenants.get('default');
  const sam = (await call('/api/login', { key: K, method: 'POST', body: { pin: '9999' } })).body.token;
  const send = (events) => call('/api/events', { key: K, method: 'POST', body: { events } });
  await send([ev('stock.item', { staff: 'sam', auth: { staff: sam }, item: { id: 'zalm', name: 'Zalm', unit: 'kg', supplier: 'Vishandel', min: 3 } })]);
  await send([ev('stock.count', { itemId: 'zalm', qty: 5 })]);
  // nothing low: no mail
  let r = await call('/api/stock/mail', { key: K, method: 'POST', body: { token: sam, send: true } });
  assert.equal(r.body.nothing, true); assert.equal(got.length, 0);
  await send([ev('stock.count', { itemId: 'zalm', qty: 1 })]);
  r = await call('/api/stock/mail', { key: K, method: 'POST', body: { token: sam } });
  assert.match(r.body.preview.text, /Vishandel[\s\S]*bijna op\s+Zalm: 1 kg/);
  r = await call('/api/stock/mail', { key: K, method: 'POST', body: { token: sam, send: true } });
  assert.equal(r.body.sent, true); assert.equal(got.length, 1);
  assert.match(Buffer.from(got[0].split('\n\n').slice(1).join('').replace(/\s/g, ''), 'base64').toString('utf8'), /Zalm: 1 kg/);
  assert.equal((await call('/api/stock/mail', { key: K, method: 'POST', body: { token: sam, send: true } })).status, 429, 'not twice within a minute');
  assert.equal(got.length, 1);
  // the daily timer: before 11:00 Brussels nothing, after it once
  const at = (iso) => () => Date.parse(iso);
  const { startStockMail, readMailConfig } = await import('../server/mail.js');
  const sent = [];
  const sched = startStockMail(t, readMailConfig(dir), { autoStart: false, now: at('2026-12-07T09:30:00Z'), send: async (c, m) => sent.push(m) });
  await sched.tick(); assert.equal(sent.length, 0);           // 10:30 in Brussels
  const later = startStockMail(t, readMailConfig(dir), { autoStart: false, now: at('2026-12-07T10:05:00Z'), send: async (c, m) => sent.push(m) });
  await later.tick(); await later.tick(); assert.equal(sent.length, 1); // 11:05, once
  assert.equal((await call('/api/stock/mail', { key: K, method: 'POST', body: { token: (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token } })).status, 403);
  smtp.close();
});

// ---------- printers (v0.7): five printers, routes per station, zone override, backup ----------
import net from 'node:net';
import { normalize, targets, check as checkPrinters } from '../server/printers.js';

function fakePrinter() {
  const got = [];
  const srv = net.createServer((s) => { const parts = []; s.on('data', (d) => parts.push(d)); s.on('end', () => { const x = Buffer.concat(parts).toString('latin1'); if (x) got.push(x); }); s.on('error', () => {}); });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => { apps.push({ close: () => new Promise((c) => srv.close(c)) }); r({ port: srv.address().port, got }); }));
}
const until = async (fn, ms = 3000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) return false; await new Promise((r) => setTimeout(r, 20)); } return true; };
async function deadPort() { const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }

test('printers.json: simple format still works, routed format is checked', () => {
  const simple = normalize({ kitchen: { host: '10.0.0.5' }, bar: { host: '10.0.0.6', port: 9101 } });
  assert.deepEqual(targets(simple, 'kitchen'), ['kitchen']);
  assert.equal(simple.printers.bar.port, 9101);
  const routed = normalize({ printers: { 'bar-1': { host: '10.0.0.7' }, 'bar-2': { host: '10.0.0.8' } }, routes: { bar: ['bar-1'], kitchen: ['nope'] }, zones: { b: { bar: ['bar-2'] } } });
  assert.deepEqual(targets(routed, 'bar', 'a'), ['bar-1']);
  assert.deepEqual(targets(routed, 'bar', 'b'), ['bar-2']);
  assert.ok(routed.problems.some((p) => /unknown printer "nope"/.test(p)));
  assert.ok(checkPrinters(routed, baseConfig).some((p) => /No printer for station/.test(p)));
  assert.ok(normalize({ printers: { x: { host: 'bad host!' } } }).problems.length);
});

test('five printers: food, drinks, terrace bar, front-of-house copy, pickup slip and a backup printer', async () => {
  const [k1, k2, b1, b2, foh] = await Promise.all([fakePrinter(), fakePrinter(), fakePrinter(), fakePrinter(), fakePrinter()]);
  const dir = tmp();
  const P = (pr, name) => ({ name, host: '127.0.0.1', port: pr.port });
  const cfgPrinters = { printers: { 'kitchen-1': P(k1, 'Keuken'), 'kitchen-2': P(k2, 'Sushi'), 'bar-1': P(b1, 'Bar binnen'), 'bar-2': P(b2, 'Bar terras'), foh: P(foh, 'Pass') },
    routes: { kitchen: ['kitchen-1'], dessert: ['kitchen-1'], sushi: ['kitchen-2'], bar: ['bar-1'], receipt: ['foh'], order: ['foh'], pickup: ['foh'] },
    zones: { b: { bar: ['bar-2'] } }, backup: { 'kitchen-1': 'kitchen-2' }, pickupChecklist: ['Stokjes en soja'] };
  fs.writeFileSync(path.join(dir, 'printers.json'), JSON.stringify(cfgPrinters));
  const K = 'restaurant-key-p1';
  const { call } = await start({ dataDir: dir, singleKey: K });
  const post = (events) => call('/api/events', { key: K, method: 'POST', body: { events } });
  const L = (id, lineId) => C.buildLine(baseConfig, baseConfig.menu.items.find((i) => i.id === id), { lineId });

  // Table 1 (indoor): miso to the kitchen, nigiri to the sushi counter, cola to bar 1, a copy at the pass.
  await post([ev('order.open', { orderId: 'PR1', tableId: 1 }), ev('lines.add', { orderId: 'PR1', lines: [L('miso', 'p1'), L('salmon-nigiri', 'p2'), L('cola', 'p3')] }), ev('order.send', { orderId: 'PR1' })]);
  assert.ok(await until(() => k1.got.length && k2.got.length && b1.got.length && foh.got.length));
  assert.match(k1.got[0], /T1/); assert.match(k1.got[0], /1x Miso/i);
  assert.match(k2.got[0], /Salmon/i); assert.doesNotMatch(k2.got[0], /Miso/i);
  assert.match(b1.got[0], /DRANKEN/); assert.match(b1.got[0], /Cola/i);
  assert.match(foh.got[0], /BESTELLING/); assert.match(foh.got[0], /Miso/i); assert.match(foh.got[0], /Cola/i);
  assert.equal(b2.got.length, 0);

  // Table 9 is on the terrace (zone b): drinks print at bar 2.
  await post([ev('order.open', { orderId: 'PR2', tableId: 9 }), ev('lines.add', { orderId: 'PR2', lines: [L('asahi', 'p4')] }), ev('order.send', { orderId: 'PR2' })]);
  assert.ok(await until(() => b2.got.length === 1));
  assert.match(b2.got[0], /Asahi/i); assert.equal(b1.got.length, 1);

  // Takeaway: pickup slip with the checklist at the pass.
  await post([ev('order.open', { orderId: 'PR3', tableId: null, orderType: 'takeaway', name: 'Lotte' }), ev('lines.add', { orderId: 'PR3', lines: [L('karaage', 'p5')] }), ev('order.send', { orderId: 'PR3' })]);
  assert.ok(await until(() => foh.got.some((x) => /Stokjes en soja/.test(x))));
  assert.match(foh.got.find((x) => /Stokjes/.test(x)), /Lotte/);

  // Status: all five answer.
  const st = (await call('/api/printers', { key: K })).body;
  assert.equal(st.printers.length, 5); assert.ok(st.printers.every((p) => p.ok));
  assert.deepEqual(st.printers.find((p) => p.id === 'bar-2').routes, ['bar@b']);

  // Test print on one printer by id, and a reprint of a ticket.
  const before = b1.got.length;
  assert.equal((await call('/api/print-test', { key: K, method: 'POST', body: { target: 'bar-1' } })).body.ok, true);
  assert.ok(await until(() => b1.got.length === before + 1)); assert.match(b1.got.at(-1), /Testprint/);
  const tk = Object.values((await call('/api/state', { key: K })).body.state.tickets).find((x) => x.orderId === 'PR1' && x.station === 'kitchen');
  await call('/api/print-ticket', { key: K, method: 'POST', body: { ticketId: tk.id } });
  assert.ok(await until(() => k1.got.some((x) => /HERDRUK/.test(x))));

  // Kitchen 1 goes down: its tickets come out at kitchen 2, marked for kitchen 1.
  cfgPrinters.printers['kitchen-1'].port = await deadPort();
  fs.writeFileSync(path.join(dir, 'printers.json'), JSON.stringify(cfgPrinters));
  await post([ev('order.open', { orderId: 'PR4', tableId: 2 }), ev('lines.add', { orderId: 'PR4', lines: [L('karaage', 'p6')] }), ev('order.send', { orderId: 'PR4' })]);
  assert.ok(await until(() => k2.got.some((x) => /VOOR Keuken/.test(x))));
  const down = (await call('/api/printers', { key: K })).body.printers.find((p) => p.id === 'kitchen-1');
  assert.equal(down.ok, false); assert.match(down.error, /refused/);
});

// ---------- reservations (v0.8) ----------
test('reservations: today\'s list on the floor, arrived and left go back to the website, nothing in the event log', async () => {
  const K = 'resv-key-0123456789'; const dir = tmp();
  fs.writeFileSync(path.join(dir, 'reservations.json'), JSON.stringify({ url: 'https://site.test/r', key: 'pull-key-0123456789' }));
  const { serviceDay } = await import('../app/reservations.js');
  const at = new Date().toISOString();
  let site = { day: serviceDay(Date.now()), reservations: [
    { id: 'RS-1', at, until: at, guests: 2, name: 'Lena', tables: ['4'], status: 'ok', note: 'Notenallergie' },
    { id: 'RS-2', at, until: at, guests: 3, name: 'Tom', tables: [], status: 'wait', note: '' },
    { id: 'RS-3', at: 'nonsense', guests: 3, status: 'ok' }, null] };
  const posts = []; let down = false; let code = 200;
  const fakeFetch = async (u, o = {}) => {
    if (down) throw new Error('no internet');
    assert.equal(o.headers.Authorization, 'Bearer pull-key-0123456789');
    if (o.method === 'POST') { const b = JSON.parse(o.body); posts.push(b); const r = site.reservations.find((x) => x?.id === b.id); if (r) { r.status = b.status; if (b.tables) r.tables = b.tables; } return { ok: true, status: 200 }; }
    return { ok: code === 200, status: code, json: async () => JSON.parse(JSON.stringify(site)) };
  };
  const { app, call } = await start({ dataDir: dir, singleKey: K, onlinePull: false, fetch: fakeFetch });
  const rs = app.reg.tenants.get('default').reservations;
  const get = async () => (await call('/api/reservations', { key: K })).body;
  const say = (body) => call('/api/reservations/status', { key: K, method: 'POST', body });
  assert.equal((await call('/api/reservations')).status, 401);
  await rs.tick();
  assert.deepEqual((await get()).reservations.map((r) => [r.id, r.status]), [['RS-1', 'ok'], ['RS-2', 'wait']]);

  // refused: unknown booking, waiting list, unknown status or table
  for (const b of [{ id: 'RS-9', status: 'in' }, { id: 'RS-2', status: 'in' }, { id: 'RS-1', status: 'eaten' }, { id: 'RS-1', status: 'in', tableId: 999 }]) assert.equal((await say(b)).status, 400);

  // internet down: seated at another table is shown at once and sent when the line is back
  down = true;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'o-res', tableId: 5, covers: 2 })] } });
  assert.equal((await say({ id: 'RS-1', status: 'in', tableId: 5, orderId: 'o-res' })).status, 200);
  await rs.tick();
  let v = await get();
  assert.deepEqual([v.reservations[0].status, v.reservations[0].tables, v.error], ['in', ['5'], 'no internet']);
  assert.equal(posts.length, 0);
  down = false; await rs.tick();
  assert.deepEqual(posts, [{ id: 'RS-1', status: 'in', tables: ['5'] }]);
  assert.equal((await get()).error, null);

  // opened by mistake and cancelled: the party is expected again
  const ana = (await call('/api/login', { key: K, method: 'POST', body: { pin: '1111' } })).body.token;
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.cancel', { orderId: 'o-res', auth: { staff: ana } })] } });
  await rs.tick();
  assert.deepEqual(posts.slice(1), [{ id: 'RS-1', status: 'ok' }]);
  // seated by a tablet whose order has not arrived yet: nothing is assumed. Then it comes, and it ends.
  await say({ id: 'RS-1', status: 'in', tableId: 5, orderId: 'o-res2' }); await rs.tick(); await rs.tick();
  assert.deepEqual(posts.slice(2), [{ id: 'RS-1', status: 'in' }]);
  await call('/api/events', { key: K, method: 'POST', body: { events: [ev('order.open', { orderId: 'o-res2', tableId: 5, covers: 2 })] } });
  await rs.tick();
  app.reg.tenants.get('default').state.orders['o-res2'].status = 'paid';
  await rs.tick(); await rs.tick();
  assert.deepEqual(posts.slice(3), [{ id: 'RS-1', status: 'done' }]);

  // names and notes stay out of the log and the backup
  const log = path.join(dir, 'events.jsonl');
  assert.ok(!fs.readFileSync(log, 'utf8').match(/Lena|Noten/));
  const { backup } = await import('../server/backup.js');
  const b = backup(dir, tmp());
  assert.ok(!fs.existsSync(path.join(b.dir, 'reservations-today.json')));
  // yesterday's list is not shown; switched off on the website empties it
  site.day = '2020-01-01'; await rs.tick();
  assert.deepEqual((await get()).reservations, []);
  assert.ok(!fs.readFileSync(path.join(dir, 'reservations-today.json'), 'utf8').includes('Lena'));
  code = 404; await rs.tick(); assert.equal((await get()).error, null);
});

test('reservations: off without a settings file, and the settings are checked', async () => {
  const K = 'resv-key-0123456789';
  const { call } = await start({ dataDir: tmp(), singleKey: K, onlinePull: false });
  assert.deepEqual((await call('/api/reservations', { key: K })).body, { on: false, reservations: [] });
  assert.equal((await call('/api/reservations/status', { key: K, method: 'POST', body: { id: 'x', status: 'in' } })).status, 404);
  const { readReservationsConfig } = await import('../server/reservations.js');
  const d = tmp(); const put = (c) => fs.writeFileSync(path.join(d, 'reservations.json'), JSON.stringify(c));
  put({ url: 'http://site.test/r', key: 'pull-key-0123456789' }); assert.throws(() => readReservationsConfig(d), /https/);
  put({ url: 'https://site.test/r', key: 'short' }); assert.throws(() => readReservationsConfig(d), /too short/);
});

test('reservations on the floor plan: service day, soon, late', async () => {
  const R = await import('../app/reservations.js');
  assert.equal(R.serviceDay(Date.parse('2026-12-26T02:00:00+01:00')), '2026-12-25');
  assert.equal(R.serviceDay(Date.parse('2026-12-26T05:30:00+01:00')), '2026-12-26');
  const now = Date.parse('2026-12-26T18:00:00+01:00');
  const r = (id, time, o = {}) => ({ id, at: `2026-12-26T${time}:00+01:00`, guests: 2, tables: ['4'], status: 'ok', ...o });
  const list = [r('late', '17:00'), r('b', '19:15'), r('c', '21:00'), r('w', '18:30', { status: 'wait' }), r('x', '18:10', { tables: ['14'] })];
  assert.equal(R.nextAt(list, 4, now).id, 'b'); // a party an hour late no longer holds the table
  assert.ok(R.isSoon(R.nextAt(list, 4, now), now));
  assert.ok(!R.isSoon(r('c', '21:00'), now));
  assert.equal(R.nextAt(list, 1, now), null);
  assert.deepEqual(R.counts(list), { due: 4, guests: 8, waiting: 1 });
  assert.deepEqual(R.current({ day: '2026-12-25', reservations: list }, now), []);
});
