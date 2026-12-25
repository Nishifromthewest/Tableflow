// Browser end-to-end run (not part of `npm test`; needs Playwright + Chromium).
//   node test/e2e/browser.mjs            full till
//   node test/e2e/browser.mjs pilot      kitchen-screen pilot (config pilotMode: kds-only)
// Starts its own server on a free port with a temporary data folder. Prints PASS/FAIL per step.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../../server/app.js';
import { serviceDay } from '../../app/reservations.js';

// Playwright is not a project dependency: it is found through NODE_PATH (e.g. NODE_PATH=$(npm root -g)).
const { chromium } = createRequire(import.meta.url)('playwright');

const PILOT = process.argv[2] === 'pilot';
const KEY = 'e2e-key-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-e2e-'));
if (PILOT) {
  const cfg = JSON.parse(fs.readFileSync(new URL('../../app/data/config.json', import.meta.url)));
  cfg.pilotMode = 'kds-only';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
}
// A stand-in for the restaurant's website with two bookings of today (docs/reservations.md).
const at = (min) => new Date(Date.now() + min * 60e3).toISOString();
const bookings = [{ id: 'RS-E2E-1', at: at(20), until: at(140), guests: 3, name: 'Lena', tables: ['8'], status: 'ok', note: 'Notenallergie' },
  { id: 'RS-E2E-2', at: at(40), until: at(160), guests: 2, name: 'Tom', tables: [], status: 'ok', note: '' }];
const site = http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => { b += c; }).on('end', () => {
    if (req.method === 'POST') { const x = JSON.parse(b); const r = bookings.find((y) => y.id === x.id); r.status = x.status; if (x.tables) r.tables = x.tables; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ day: serviceDay(Date.now()), reservations: bookings }));
  });
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
fs.writeFileSync(path.join(dir, 'reservations.json'), JSON.stringify({ url: `http://127.0.0.1:${site.address().port}/r`, key: 'e2e-site-key-0123456789' }));
const app = createApp({ dataDir: dir, singleKey: KEY, log: { log() {}, error: console.error } });
await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
const URL0 = `http://127.0.0.1:${app.server.address().port}/`;

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push(['PASS', name]); console.log('PASS', name); }
  catch (e) { results.push(['FAIL', name, e.message]); console.log('FAIL', name, '-', e.message.split('\n').slice(0, process.env.DEBUG ? 12 : 1).join(' / ')); }
};
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
const errors = [];
ctx.setDefaultTimeout(8000);
const pos = await ctx.newPage();
if (process.env.DEBUG) { pos.on('framenavigated', (f) => { if (f === pos.mainFrame()) console.log('NAV', f.url()); }); pos.on('console', (m) => console.log('CONSOLE', m.type(), m.text().slice(0, 200))); }
pos.on('pageerror', (e) => { errors.push(e.message); if (process.env.DEBUG) console.log('PAGEERROR', e.stack); });
pos.on('console', (m) => { if (m.type() === 'error' && !/fonts|favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });
const shot = (p, n) => p.screenshot({ path: path.join(dir, n + '.png') });
const pin = async (p, digits) => { for (const d of digits) await p.click(`#lock [data-k="${d}"], #modal-card [data-k="${d}"]`); };
const until = async (fn, what) => { for (let i = 0; i < 100; i++) { if (fn()) return; await new Promise((r) => setTimeout(r, 200)); } throw new Error('timeout: ' + what); };
const act = (p, a, extra = '') => p.click(`[data-act="${a}"]${extra}`);
const text = (p) => p.textContent('body');
const addItem = async (p, cat, id) => { await act(p, 'cat', `[data-id="${cat}"]`); await act(p, 'item', `[data-id="${id}"]`); };

await step('tablet without key shows the link screen', async () => {
  await pos.goto(URL0);
  await pos.waitForSelector('#key-in');
});
await step('link with key from the URL, PINs are not in the config', async () => {
  await pos.goto(URL0 + '?key=' + KEY);
  await pos.waitForSelector('#lock.open .pinpad');
  const cfg = await pos.evaluate(() => JSON.parse(localStorage.getItem('tf.config')));
  if (JSON.stringify(cfg).includes('"pin"')) throw new Error('PIN in config');
  if (new URL(pos.url()).search.includes('key')) throw new Error('key still in URL');
});
await step('wrong PIN refused, right PIN signs in via the server', async () => {
  await pin(pos, '1234');
  await pos.waitForSelector('.toast.err', { state: 'attached' });
  await pin(pos, '1111');
  await pos.waitForFunction(() => !document.getElementById('lock').classList.contains('open'));
  if (!(await pos.textContent('#who')).includes('Ana')) throw new Error('not Ana');
});
await step('open table 2, add items (with modifiers), send', async () => {
  await act(pos, 'tab', '[data-tab="floor"]');
  await act(pos, 'table', '[data-id="2"]');
  await act(pos, 'open-table');
  await act(pos, 'covers-pick', '[data-n="2"]');
  await addItem(pos, 'small', 'karaage');
  await addItem(pos, 'drinks', 'asahi');
  await act(pos, 'send');
  await pos.waitForFunction(() => document.body.textContent.includes('Sent to the kitchen'));
});
const kds = await ctx.newPage();
await step('kitchen screen (no login) sees the ticket live and bumps it', async () => {
  await kds.goto(URL0);
  await kds.evaluate(() => { localStorage.setItem('tf.kdsMode', 'true'); localStorage.setItem('tf.tab', '"kitchen"'); });
  await kds.reload();
  await kds.waitForSelector('.ticket');
  await kds.click('.ticket [data-act="bump"]');
  await kds.waitForSelector('.ticket.preparing');
});
await step('a tablet-made price change is refused by the server', async () => {
  const r = await pos.evaluate(async (key) => {
    const st = JSON.parse(localStorage.getItem('tf.base')).state;
    const orderId = Object.keys(st.orders)[0];
    const res = await fetch('api/events', { method: 'POST', headers: { 'content-type': 'application/json', 'x-tf-key': key }, body: JSON.stringify({ events: [{ id: 'hack-1', type: 'lines.add', at: new Date().toISOString(), device: 'EVIL', staff: 'ana', orderId, lines: [{ lineId: 'h1', itemId: 'karaage', name: 'Chicken karaage', qty: 1, unit: 1, vatClass: 'food', station: 'kitchen', course: 1 }] }] }) });
    return res.json();
  }, KEY);
  if (!/menu/.test(r.rejected?.[0]?.msg || '')) throw new Error(JSON.stringify(r));
});
if (!PILOT) {
  await step('void a sent item needs a manager PIN checked by the server', async () => {
    await act(pos, 'tab', '[data-tab="floor"]');
    await act(pos, 'table', '[data-id="2"]');
    await pos.click('.line.sent [data-act="void"]');
    await pos.fill('#prompt-in', 'Wrong dish');
    await act(pos, 'prompt-ok');
    await pin(pos, '2222'); // Marc is not a manager
    await pos.waitForFunction(() => document.body.textContent.includes('Needs a manager PIN'));
    await pin(pos, '9999');
    await pos.waitForSelector('.line.void');
  });
  await step('cash payment with change, receipt in training mode', async () => {
    await act(pos, 'pay');
    await act(pos, 'pay-method', '[data-m="cash"]');
    await act(pos, 'tender', '[data-v="2000"]');
    await act(pos, 'charge');
    await pos.waitForFunction(() => document.querySelector('.receipt')?.textContent.includes('GEEN GELDIG BTW-KASTICKET'));
    await act(pos, 'modal-close');
  });
  await step('refund with manager approval makes a negative receipt', async () => {
    await act(pos, 'tab', '[data-tab="reports"]');
    await pos.click('[data-act="refund"]');
    await pin(pos, '9999');
    await pos.fill('#prompt-in', '2,00'); await act(pos, 'prompt-ok');
    await pos.waitForTimeout(100);
    await pos.fill('#prompt-in', 'Drink was flat'); await act(pos, 'prompt-ok');
    await pos.waitForFunction(() => document.querySelector('.receipt')?.textContent.includes('TERUGBETALING'));
    await act(pos, 'modal-close');
    await pos.waitForFunction(() => document.body.textContent.includes('refund of'));
  });
  await step('clock in someone else needs their PIN; server stores the shift', async () => {
    await act(pos, 'tab', '[data-tab="staff"]');
    await pos.click('[data-act="clock"][data-staff="marc"][data-ev="clock.in"]');
    await pin(pos, '2222');
    await pos.waitForFunction(() => document.body.textContent.includes('In since'));
    await pos.click('[data-act="clock"][data-staff="marc"][data-ev="clock.out"]');
    await pin(pos, '2222');
  });
  await step('close the day with manager approval; archive written on the server', async () => {
    await act(pos, 'tab', '[data-tab="reports"]');
    await act(pos, 'close-day');
    await pin(pos, '9999');
    await act(pos, 'modal-ok');
    await pos.waitForFunction(() => document.body.textContent.includes('Day closed'));
    await pos.waitForTimeout(300);
    if (!fs.readdirSync(path.join(dir, 'archive')).some((f) => f.startsWith('z-'))) throw new Error('no archive');
    const z = JSON.parse(fs.readFileSync(path.join(dir, 'archive', 'z-00001.json')));
    if (z.z.refunds.count !== 1 || z.z.gross !== 600 - 200) throw new Error('Z gross ' + z.z.gross);
  });
  await step('period report over closed days', async () => {
    await act(pos, 'view-period', '[data-p="p7"]');
    await pos.waitForFunction(() => document.body.textContent.includes('closed day(s)'));
  });
  await step('offline: order works, sync after reconnect', async () => {
    await ctx.setOffline(true);
    await act(pos, 'tab', '[data-tab="floor"]');
    await act(pos, 'table', '[data-id="3"]');
    await act(pos, 'open-table');
    await act(pos, 'covers-pick', '[data-n="2"]');
    await addItem(pos, 'small', 'karaage');
    await act(pos, 'send');
    await pos.waitForFunction(() => document.querySelector('#sync').textContent.includes('waiting'));
    await ctx.setOffline(false);
    try { await pos.waitForFunction(() => document.querySelector('#sync').textContent.includes('Synced'), null, { timeout: 20000 }); }
    catch (e) { throw new Error('sync shows: ' + (await pos.textContent('#sync')) + ' / ' + (await pos.evaluate(() => localStorage.getItem('tf.outbox')))); }
    const st = app.reg.tenants.get('default').state;
    if (!Object.values(st.orders).some((o) => o.tableId === 3)) throw new Error('not on server');
  });
  await step('menu editor: a manager changes a price; the kitchen screen tablet gets the new menu live', async () => {
    await act(pos, 'tab', '[data-tab="settings"]');
    await pos.evaluate(() => { document.querySelector('[data-act="lock"]').click(); });
    await pin(pos, '9999');
    await act(pos, 'tab', '[data-tab="settings"]');
    await act(pos, 'menu-editor');
    await pos.click('[data-act="menu-edit"][data-id="karaage"]');
    await pos.fill('#mi-price', '12,50');
    await pos.click('[data-act="mi-al"][data-k="gluten"]');
    await act(pos, 'menu-save');
    await pos.waitForFunction(() => document.body.textContent.includes('Menu saved'));
    await act(pos, 'modal-close');
    await kds.waitForFunction(() => JSON.parse(localStorage.getItem('tf.config')).menu.items.find((i) => i.id === 'karaage').price === 1250, null, { timeout: 10000 });
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    if (cfg.menu.items.find((i) => i.id === 'karaage').price !== 1250) throw new Error('not saved on the server');
  });
  await step('manager links this tablet with its own key; it keeps syncing; the key can be listed', async () => {
    // both pages share this origin's storage and the kitchen page set kdsMode: undo that for the till page
    await pos.evaluate(() => localStorage.setItem('tf.kdsMode', 'false'));
    await act(pos, 'tab', '[data-tab="settings"]');
    await act(pos, 'link-device');
    await pos.waitForTimeout(150);
    if (await pos.$('#modal-card [data-k="9"]')) await pin(pos, '9999'); // signed in as a server: a manager confirms
    await pos.waitForFunction(() => (localStorage.getItem('tf.key') || '').includes('dev_'));
    await pos.waitForTimeout(2500);
    try { await pos.waitForSelector('#lock.open .pinpad', { timeout: 15000 }); } catch { throw new Error('after reload: ' + (await pos.evaluate(() => document.body.innerHTML.slice(0, 600) + ' | lock=' + document.getElementById('lock')?.className))); }
    await pin(pos, '9999');
    await pos.waitForFunction(() => document.querySelector('#sync').textContent.includes('Synced'), null, { timeout: 15000 });
    await act(pos, 'tab', '[data-tab="settings"]');
    await act(pos, 'list-devices');
    await pos.waitForFunction(() => document.querySelector('#modal-card')?.textContent.includes('(this tablet)'));
    await act(pos, 'modal-close');
  });
  await step('manager makes an online-order key in Settings; it is shown once', async () => {
    await act(pos, 'tab', '[data-tab="settings"]');
    await act(pos, 'integrations');
    await pos.waitForTimeout(150);
    if (await pos.$('#modal-card [data-k="9"]')) await pin(pos, '9999');
    await pos.waitForFunction(() => document.querySelector('#modal-card')?.textContent.includes('Online connections'));
    await act(pos, 'int-create');
    await pos.fill('#prompt-in', 'deliveroo');
    await act(pos, 'prompt-ok');
    await pos.waitForFunction(() => document.querySelector('#modal-card')?.textContent.includes('int_'));
    await shot(pos, 'integration-key');
    await act(pos, 'modal-close');
  });
  await step('manager dashboard: today, kitchen per station, activity log from the server', async () => {
    await act(pos, 'tab', '[data-tab="dashboard"]');
    await pos.waitForFunction(() => document.body.textContent.includes('Kitchen per station'));
    await act(pos, 'activity');
    await pos.waitForTimeout(150);
    if (await pos.$('#modal-card [data-k="9"]')) await pin(pos, '9999');
    await pos.waitForFunction(() => /Sam.*changed the menu/.test(document.body.textContent), null, { timeout: 8000 });
    await shot(pos, 'dashboard');
  });
  await step('stock: manager adds an item, a count below the minimum shows it as low', async () => {
    await act(pos, 'tab', '[data-tab="stock"]');
    await act(pos, 'stock-new');
    await pos.fill('#si-name', 'Zalm'); await pos.fill('#si-unit', 'kg'); await pos.fill('#si-min', '3'); await pos.fill('#si-sup', 'Vishandel');
    await act(pos, 'stock-save');
    await pos.click('[data-act="stock-count"][data-id="zalm"]');
    await pos.fill('#prompt-in', '1,5');
    await act(pos, 'prompt-ok');
    await pos.waitForFunction(() => document.querySelector('.st.low') && document.body.textContent.includes('1 low'));
    await act(pos, 'stock-mail');
    await pos.waitForFunction(() => document.querySelector('#modal-card')?.textContent.includes('Zalm: 1,5 kg'));
    await shot(pos, 'stock');
    await act(pos, 'modal-close');
  });
  await step('stock: manager imports a stock list file (CSV with ;)', async () => {
    const chooser = pos.waitForEvent('filechooser');
    await act(pos, 'stock-import');
    await pos.waitForTimeout(150);
    if (await pos.$('#modal-card [data-k="9"]')) await pin(pos, '9999');
    const fc = await chooser;
    await fc.setFiles({ name: 'stock.csv', mimeType: 'text/csv', buffer: Buffer.from('id;name;unit;supplier;min;group\nsushirijst;Sushirijst 20 kg;zak;BS Import;2;Droog\n;Nori;pak;Sligro;4;Droog\n') });
    await pos.waitForFunction(() => document.querySelector('#modal-card')?.textContent.includes('2 products: 2 new'));
    await act(pos, 'stock-import-go');
    await pos.waitForFunction(() => document.body.textContent.includes('Sushirijst 20 kg') && document.body.textContent.includes('Nori') && [...document.querySelectorAll('.h-label')].some((x) => x.textContent === 'Droog'));
  });
  await step('settings: printer check lists the printers (none set yet) and tests a route', async () => {
    await act(pos, 'tab', '[data-tab="settings"]');
    await act(pos, 'printers');
    await pos.waitForFunction(() => document.querySelector('#modal-card')?.textContent.includes('No printers in printers.json yet'));
    await shot(pos, 'printers');
    await act(pos, 'modal-close');
    await pos.click('[data-act="print-test"][data-t="order"]');
    await pos.waitForFunction(() => document.body.textContent.includes('written to the print log'));
  });
} else {
  await step('pilot: no Reports or Staff tab, no Pay button', async () => {
    const t = await pos.textContent('#nav');
    if (t.includes('Reports') || t.includes('Staff')) throw new Error(t);
    await act(pos, 'tab', '[data-tab="floor"]');
    await act(pos, 'table', '[data-id="2"]');
    if (await pos.$('[data-act="pay"]')) throw new Error('Pay button shown');
  });
  await step('pilot: server refuses a payment event', async () => {
    const r = await pos.evaluate(async (key) => {
      const res = await fetch('api/events', { method: 'POST', headers: { 'content-type': 'application/json', 'x-tf-key': key }, body: JSON.stringify({ events: [{ id: 'pay-1', type: 'drawer.open', at: new Date().toISOString(), device: 'POS9', staff: 'ana', float: 0 }] }) });
      return res.json();
    }, KEY);
    if (!r.rejected?.length) throw new Error('accepted');
  });
  await step('pilot: "paid on main till" frees the table, end of service clears tickets', async () => {
    await act(pos, 'close-elsewhere');
    await act(pos, 'modal-ok');
    await pos.waitForFunction(() => !document.querySelector('.tcard.occupied'));
    await act(pos, 'tab', '[data-tab="settings"]');
    await act(pos, 'end-service');
    await pin(pos, '9999');
    await act(pos, 'modal-ok');
    await kds.waitForFunction(() => !document.querySelector('.ticket'));
  });
}
await step('bookings: on the floor plan, seated with the guests filled in, website hears it, also after Wi-Fi was down', async () => {
  if (await pos.$('#lock.open')) await pin(pos, '1111');
  await act(pos, 'tab', '[data-tab="floor"]');
  await pos.waitForFunction(() => /Lena · 3/.test(document.querySelector('.tcard.reserved[data-id="8"]')?.textContent || ''));
  await act(pos, 'table', '[data-id="8"]');
  await shot(pos, PILOT ? 'pilot-bookings-floor' : 'bookings-floor');
  if (!(await pos.textContent('aside')).includes('Notenallergie')) throw new Error('note not shown');
  await act(pos, 'booking-seat-here');
  await pos.waitForFunction(() => document.body.textContent.includes('3 covers'));
  await until(() => bookings[0].status === 'in', 'website told');
  // no table yet: pick one on the floor, without network
  await ctx.setOffline(true);
  await act(pos, 'tab', '[data-tab="floor"]');
  await act(pos, 'bookings');
  await shot(pos, PILOT ? 'pilot-bookings-list' : 'bookings-list');
  await pos.click('[data-act="booking-seat"][data-id="RS-E2E-2"]');
  await pos.waitForFunction(() => document.body.textContent.includes('Tap a free table for'));
  await act(pos, 'table', '[data-id="6"]');
  await act(pos, 'booking-seat-here');
  await pos.waitForFunction(() => document.body.textContent.includes('2 covers'));
  if (bookings[1].status !== 'ok') throw new Error('sent while offline?');
  await ctx.setOffline(false);
  await until(() => bookings[1].status === 'in' && bookings[1].tables[0] === '6', 'website told after the network came back');
  if (await pos.evaluate(() => JSON.stringify(localStorage.getItem('tf.base')).includes('Notenallergie'))) throw new Error('note in the event state');
});
await step('website order: comes in with an integration key and shows on the kitchen screen live', async () => {
  const { integrationKey } = app.reg.tenants.get('default').createIntegration('website', 'sam');
  const order = { source: 'web', externalId: 'ORD-E2E-1', createdAt: new Date().toISOString(), type: 'takeaway', customer: { name: 'Lena' },
    readyAt: new Date(Date.now() + 1800e3).toISOString(), note: 'Pittig: medium', lines: [{ itemId: 'karaage', qty: 2 }, { itemId: 'salmon-nigiri', qty: 1 }], total: 0 };
  const r = await fetch(URL0 + 'api/online/orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${integrationKey}` }, body: JSON.stringify({ order }) });
  if (r.status !== 200) throw new Error('intake ' + r.status + ' ' + (await r.text()));
  await kds.waitForFunction(() => [...document.querySelectorAll('.ticket')].some((t) => t.textContent.includes('Web · Lena') && t.textContent.includes('PICKUP') && t.textContent.includes('Pittig')), null, { timeout: 10000 });
  await shot(kds, PILOT ? 'pilot-kds-online' : 'kds-online');
});
await shot(pos, PILOT ? 'pilot-pos' : 'pos');
await step('no errors in the browser console', async () => { if (errors.length) throw new Error(errors.join(' | ')); });
await browser.close(); await app.close(); site.close();
const failed = results.filter((r) => r[0] === 'FAIL');
console.log(`\n${results.length - failed.length}/${results.length} passed (screenshots in ${dir})`);
process.exit(failed.length ? 1 : 0);
