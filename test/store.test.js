// Tablet sync tests: what a tablet does while the server cannot be reached.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
const streams = [];
globalThis.EventSource = class {
  static CLOSED = 2;
  constructor() { this.readyState = 0; this.on = {}; streams.push(this); }
  addEventListener(n, fn) { this.on[n] = fn; }
  close() { this.readyState = 2; }
};
const { Store } = await import('../app/store.js');
const config = JSON.parse(fs.readFileSync(new URL('../app/data/config.json', import.meta.url)));
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('offline for ten minutes: the tablet keeps asking at a steady pace, and nothing is lost', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const store = new Store();
  store.mode = 'server'; store.config = config;
  store.base = { seq: 0, state: (await import('../app/core.js')).initialState(config) };
  let posts = 0; let up = false; const got = [];
  globalThis.fetch = async (url, o) => {
    if (!up) { if (url === 'api/events') posts++; throw new TypeError('offline'); }
    if (url === 'api/events') { got.push(...JSON.parse(o.body).events); return new Response(JSON.stringify({ seq: 1, rejected: [], logged: [] })); }
    return { ok: true, json: async () => ({ seq: got.length, state: store.base.state, known: got.map((e) => e.id) }) };
  };
  store.connect();
  store.dispatch('order.open', { orderId: 'O1', tableId: 1 }, { device: 'POS1', staff: 'ana' });
  await settle();
  const per = [];
  for (let min = 0; min < 10; min++) {
    const p0 = posts; const s0 = streams.length;
    for (let s = 0; s < 60; s++) {
      mock.timers.tick(1000);
      const es = streams.at(-1); if (es.readyState === 0) { es.readyState = 2; es.onerror(); } // every stream fails at once
      await settle();
    }
    per.push([posts - p0, streams.length - s0]);
  }
  for (const [p, s] of per) assert.ok(p <= 20 && s <= 30, `per minute: ${JSON.stringify(per)}`);
  assert.ok(per.at(-1)[0] >= 3, 'still trying');
  assert.equal(store.outbox.length, 1);
  up = true;
  for (let s = 0; s < 16; s++) { mock.timers.tick(1000); await settle(); await new Promise((r) => setImmediate(r)); }
  assert.deepEqual(got.map((e) => e.orderId), ['O1']);
  assert.equal(store.outbox.length, 0);
  mock.timers.reset();
});
