// Checks single-file demos made by demo/build.py (needs Playwright + Chromium, like browser.mjs).
//   NODE_PATH=$(npm root -g) node test/e2e/demo.mjs <demo.html> [more.html] [--shots <folder>]
// Several demos open in one browser on one address, to prove that they do not share data.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');

const args = process.argv.slice(2);
const at = args.indexOf('--shots');
const shots = at >= 0 ? args.splice(at, 2)[1] : null;
const srv = http.createServer((q, r) => { const f = args[Number(q.url.slice(1))]; if (!f) { r.writeHead(404); return r.end(); } r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); r.end(fs.readFileSync(f)); });
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}/`;
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
ctx.setDefaultTimeout(8000);
let failed = 0;
const pin = async (p, digits) => { for (const d of digits) await p.click(`#lock [data-k="${d}"], #modal-card [data-k="${d}"]`); };

for (const [n, file] of args.entries()) {
  const p = await ctx.newPage(); const problems = [];
  p.on('pageerror', (e) => problems.push(e.message));
  p.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !/Failed to load resource|fonts/.test(m.text())) problems.push(m.text()); });
  const step = async (name, fn) => { try { await fn(); console.log('PASS', path.basename(path.dirname(file)), name); } catch (e) { failed++; console.log('FAIL', path.basename(path.dirname(file)), name, '-', e.message.split('\n')[0]); } };
  const tab = async (t) => { await p.click(`#nav [data-tab="${t}"]`); if (shots) await p.screenshot({ path: path.join(shots, `${n}-${t}.png`) }); };
  let cfg;
  await step('opens with its own name and sample service', async () => {
    await p.goto(base + n); await p.waitForSelector('#lock.open .pinpad');
    cfg = await p.evaluate(() => globalThis.TF_CONFIG);
    if (!(await p.textContent('#lock')).includes(cfg.location.name)) throw new Error('name missing');
    await pin(p, '9999'); await p.waitForFunction(() => !document.getElementById('lock').classList.contains('open'));
  });
  await step('every tab opens', async () => { for (const t of ['floor', 'kitchen', 'dashboard', 'stock', 'reports', 'staff', 'settings']) await tab(t); });
  await step('kitchen shows tickets with this restaurant\'s dishes', async () => {
    await tab('kitchen'); const body = await p.textContent('#main');
    if (!cfg.menu.items.some((i) => body.includes(i.name))) throw new Error('no dish on the kitchen screen');
  });
  await step('order, pay and receipt with the training notice', async () => {
    await tab('floor'); await p.click(`[data-act="table"][data-id="${cfg.tables[1].id}"]`);
    await p.click('[data-act="open-table"]'); await p.click('[data-act="covers-pick"][data-n="2"]');
    if (!await p.locator('[data-act="cat"]').count()) await p.click('.side-foot [data-tab="order"], [data-act="tab"][data-tab="order"] >> nth=0');
    const it = cfg.menu.items.find((i) => !i.groups?.length && i.vat === 'food');
    await p.click(`[data-act="cat"][data-id="${it.cat}"]`); await p.click(`[data-act="item"][data-id="${it.id}"]`);
    if (shots) await p.screenshot({ path: path.join(shots, `${n}-order.png`) });
    await p.click('[data-act="send"]'); await p.click('[data-act="pay"]');
    await p.click('#modal-card [data-act="pay-method"][data-m="card"]');
    await p.click('#modal-card [data-act="charge"]');
    await p.waitForSelector('.receipt'); const r = await p.textContent('.receipt');
    if (!r.includes('GEEN GELDIG BTW-KASTICKET') || !r.includes(cfg.location.name)) throw new Error('receipt text');
    if (shots) await p.screenshot({ path: path.join(shots, `${n}-receipt.png`) });
  });
  await step('no page errors', async () => { if (problems.length) throw new Error(problems.join(' | ').slice(0, 400)); });
}
await browser.close(); srv.close();
process.exit(failed ? 1 : 0);
