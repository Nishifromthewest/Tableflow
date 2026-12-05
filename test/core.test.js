import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as C from '../app/core.js';

const config = JSON.parse(readFileSync(new URL('../app/data/config.json', import.meta.url)));
const item = (id) => config.menu.items.find((i) => i.id === id);
let n = 0;
const ev = (type, p = {}) => ({ id: 'e' + (++n), type, at: p.at || new Date(Date.UTC(2026, 11, 5, 18, 0, n)).toISOString(), device: 'POS1', staff: 'ana', ...p });
const line = (id, opts = {}) => C.buildLine(config, item(id), { lineId: 'L' + (++n), ...opts });

function run(events, state = C.initialState(config)) {
  let s = state;
  for (const e of events) s = C.check(config, s, e);
  return s;
}
function pay(s, p) {
  const pm = C.preparePayment(config, s, { device: 'POS1', at: new Date().toISOString(), paymentId: 'P' + (++n), staff: 'ana', ...p });
  return C.check(config, s, ev('payment.add', pm));
}

test('money formatting and parsing', () => {
  assert.equal(C.eur(123456), '€ 1.234,56');
  assert.equal(C.eur(-5), '−€ 0,05');
  assert.equal(C.toCents('12,50'), 1250);
  assert.equal(C.toCents('€ 3.4'), 340);
});

test('VAT is extracted from inclusive prices, not added on top', () => {
  assert.deepEqual(C.splitVat(1120, 12), { net: 1000, vat: 120, gross: 1120 });
  assert.deepEqual(C.splitVat(1210, 21), { net: 1000, vat: 210, gross: 1210 });
});

test('allocate keeps the exact sum', () => {
  const a = C.allocate(1000, { 12: 2000, 21: 1000 });
  assert.equal(a[12] + a[21], 1000);
  const b = C.allocate(1, { 6: 1, 12: 1, 21: 1 });
  assert.equal(Object.values(b).reduce((x, y) => x + y, 0), 1);
});

test('sha256 matches node crypto', () => {
  for (const s of ['', 'abc', 'é€漢字', 'x'.repeat(1000)]) {
    assert.equal(C.sha256(s), createHash('sha256').update(s).digest('hex'));
  }
});

test('modifiers: forced choice, max, nested, price', () => {
  const ramen = item('ramen');
  assert.ok(C.validateMods(config.menu, ramen.groups, []).some((e) => e.includes('Noodles')));
  const sel = [{ g: 'noodle', o: 'hard' }, { g: 'ramenextra', o: 'chashu', sub: [{ g: 'chashustyle', o: 'torched' }] }, { g: 'ramenextra', o: 'egg' }];
  assert.deepEqual(C.validateMods(config.menu, ramen.groups, sel), []);
  assert.equal(C.modsPrice(config.menu, sel), 600);
  assert.equal(C.modsLabel(config.menu, sel), 'Firm, Extra chashu (Torched), Extra egg');
  const missingNested = [{ g: 'noodle', o: 'hard' }, { g: 'ramenextra', o: 'chashu' }];
  assert.ok(C.validateMods(config.menu, ramen.groups, missingNested)[0].includes('Extra chashu › Chashu'));
  const tooMany = [{ g: 'noodle', o: 'hard' }, { g: 'noodle', o: 'soft' }];
  assert.ok(C.validateMods(config.menu, ramen.groups, tooMany).some((e) => e.includes('at most 1')));
  assert.throws(() => line('ramen'));
  assert.equal(line('ramen', { sel }).unit, 2400);
});

test('full dine-in flow: courses, kitchen, split payment, VAT, Z-report', () => {
  const o = 'O1';
  let s = run([ev('order.open', { orderId: o, tableId: 2, covers: 2 })]);
  assert.equal(C.tableStatus(s, 2), 'occupied');
  const l1 = line('karaage');                       // course 1 kitchen 11.00 food
  const l2 = line('wagyu', { sel: [{ g: 'doneness', o: 'mr' }] }); // course 2 kitchen 18.00
  const l3 = line('asahi', { qty: 2 });             // bar 2x6.00 alcohol
  const l4 = line('water', { sel: [{ g: 'water', o: 'still' }] }); // bar 4.50 soft
  s = run([ev('lines.add', { orderId: o, lines: [l1, l2, l3, l4] }), ev('order.send', { orderId: o })], s);
  const tickets = Object.values(s.tickets);
  assert.equal(tickets.length, 3); // kitchen_1, kitchen_2 (held), bar_0
  const held = tickets.find((t) => t.course === 2);
  assert.equal(held.held, true);
  assert.throws(() => run([ev('ticket.bump', { ticketId: held.id })], s));
  s = run([ev('order.fire', { orderId: o, course: 2 })], s);
  assert.equal(s.tickets[held.id].held, false);
  const k1 = tickets.find((t) => t.station === 'kitchen' && t.course === 1);
  s = run([ev('ticket.bump', { ticketId: k1.id }), ev('ticket.bump', { ticketId: k1.id })], s);
  assert.equal(C.tableStatus(s, 2), 'ready');

  const tot = C.orderTotals(config, s.orders[o]);
  assert.equal(tot.total, 1100 + 1800 + 1200 + 450);
  assert.equal(tot.byRate[12], 1100 + 1800 + 450);
  assert.equal(tot.byRate[21], 1200);

  // equal split in two
  const half = Math.ceil(tot.total / 2);
  s = pay(s, { orderId: o, method: 'card', amount: half, tip: 200 });
  assert.equal(s.orders[o].status, 'open');
  s = pay(s, { orderId: o, method: 'cash', tendered: 5000 });
  assert.equal(s.orders[o].status, 'closed');
  assert.equal(C.tableStatus(s, 2), 'available');
  const r = s.receipts;
  assert.equal(r.length, 2);
  assert.equal(r[0].no, 'POS1-000001');
  assert.equal(r[1].prevHash, r[0].hash);
  // VAT per rate across both receipts adds up to the order
  const g12 = r.flatMap((x) => x.byRate).filter((b) => b.rate === 12).reduce((a, b) => a + b.gross, 0);
  const g21 = r.flatMap((x) => x.byRate).filter((b) => b.rate === 21).reduce((a, b) => a + b.gross, 0);
  assert.equal(g12, 3350); assert.equal(g21, 1200);
  assert.deepEqual(C.verifyChain(r), []);

  const rep = C.buildReport(config, s);
  assert.equal(rep.gross, tot.total);
  assert.equal(rep.tips, 200);
  assert.equal(rep.covers, 2);
  assert.equal(rep.byRate.find((b) => b.rate === 21).vat, 1200 - Math.round(1200 * 100 / 121));

  s = run([ev('day.close', { staff: 'sam' })], s);
  assert.equal(s.zReports.length, 1);
  assert.equal(s.zReports[0].zNo, 1);
  assert.equal(s.receipts.length, 0);
  assert.equal(s.day.no, 2);
  assert.equal(s.chain.POS1.seq, 2, 'receipt numbering continues after Z');
});

test('split by items and takeaway VAT', () => {
  const o = 'O2';
  const a = line('ramen', { sel: [{ g: 'noodle', o: 'normal' }] });
  const b = line('cola');
  let s = run([ev('order.open', { orderId: o, tableId: null, name: 'Jan', orderType: 'takeaway' }), ev('lines.add', { orderId: o, lines: [a, b] }), ev('order.send', { orderId: o })]);
  assert.equal(C.orderTotals(config, s.orders[o]).byRate[6], 2200);
  s = pay(s, { orderId: o, method: 'card', pick: { [b.lineId]: 1 } });
  assert.equal(s.receipts[0].amount, 400);
  assert.equal(s.orders[o].lines.find((l) => l.lineId === b.lineId).paidQty, 1);
  s = pay(s, { orderId: o, method: 'qr' });
  assert.equal(s.orders[o].status, 'closed');
});

test('guards: sold out, void needs reason, cannot pay unsent, cannot close day with open orders', () => {
  let s = run([ev('item.soldout', { itemId: 'gyoza', soldOut: true }), ev('order.open', { orderId: 'O3', tableId: 5 })]);
  const g = line('gyoza', { sel: [{ g: 'gyozafill', o: 'pork' }] });
  assert.throws(() => run([ev('lines.add', { orderId: 'O3', lines: [g] })], s), /sold out/);
  const k = line('karaage');
  s = run([ev('lines.add', { orderId: 'O3', lines: [k] })], s);
  assert.throws(() => pay(s, { orderId: 'O3', method: 'card' }), /unsent/);
  s = run([ev('order.send', { orderId: 'O3' })], s);
  assert.throws(() => run([ev('line.void', { orderId: 'O3', lineId: k.lineId })], s), /reason/);
  assert.throws(() => run([ev('order.open', { orderId: 'O4', tableId: 5 })], s), /already/);
  assert.throws(() => run([ev('day.close')], s), /open order/);
  s = run([ev('line.void', { orderId: 'O3', lineId: k.lineId, reason: 'Guest left', approvedBy: 'sam' })], s);
  assert.equal(C.orderTotals(config, s.orders[O3()]).total, 0);
  assert.equal(s.voids.length, 1);
  function O3() { return 'O3'; }
});

test('apply() rejects bad events without breaking state; replay is deterministic', () => {
  const evs = [ev('order.open', { orderId: 'X', tableId: 1 }), ev('order.open', { orderId: 'Y', tableId: 1 }), ev('lines.add', { orderId: 'X', lines: [line('miso')] })];
  const s1 = C.reduce(config, evs);
  const s2 = C.reduce(config, JSON.parse(JSON.stringify(evs)));
  assert.equal(s1.errors.length, 1);
  assert.deepEqual(s1, s2);
  assert.equal(s1.orders.X.lines.length, 1);
});

test('cash drawer variance and clock', () => {
  let s = run([
    ev('clock.in', { staff: 'ana', at: '2026-12-05T16:00:00.000Z' }),
    ev('break.start', { staff: 'ana', at: '2026-12-05T18:00:00.000Z' }),
    ev('break.end', { staff: 'ana', at: '2026-12-05T18:30:00.000Z' }),
    ev('drawer.open', { float: 15000, at: '2026-12-05T16:01:00.000Z' }),
    ev('order.open', { orderId: 'C1', tableId: 7, at: '2026-12-05T17:00:00.000Z' }),
    ev('lines.add', { orderId: 'C1', lines: [line('miso')], at: '2026-12-05T17:01:00.000Z' }),
    ev('order.send', { orderId: 'C1', at: '2026-12-05T17:02:00.000Z' }),
  ]);
  s = pay(s, { orderId: 'C1', method: 'cash', tendered: 1000, at: '2026-12-05T19:00:00.000Z' });
  s = run([ev('drawer.close', { counted: 15400, at: '2026-12-05T22:00:00.000Z' }), ev('clock.out', { staff: 'ana', at: '2026-12-05T22:00:00.000Z' })], s);
  assert.equal(s.drawerLog[0].expected, 15500);
  assert.equal(s.drawerLog[0].variance, -100);
  assert.equal(s.clockLog[0].workedMs, 5.5 * 3600e3);
});

test('move order to another table', () => {
  let s = run([ev('order.open', { orderId: 'M', tableId: 3 }), ev('lines.add', { orderId: 'M', lines: [line('miso')] }), ev('order.send', { orderId: 'M' }), ev('order.move', { orderId: 'M', toTable: 4 })]);
  assert.equal(C.tableStatus(s, 3), 'available');
  assert.equal(C.tableStatus(s, 4), 'occupied');
  assert.equal(Object.values(s.tickets)[0].label, 'T4');
});

test('payment.add rejects receipts that do not match the payment', () => {
  const o = 'OQA';
  let s = run([ev('order.open', { orderId: o, tableId: 7 }), ev('lines.add', { orderId: o, lines: [line('karaage')] }), ev('order.send', { orderId: o })]);
  const pm = C.preparePayment(config, s, { orderId: o, device: 'POS1', method: 'cash', at: '2026-12-05T19:00:00Z', paymentId: 'PQA', staff: 'ana' });
  const rehash = (r) => { r.hash = C.sha256(r.prevHash + '|' + JSON.stringify({ ...r, hash: undefined, prevHash: undefined })); return r; };
  const neg = structuredClone(pm); neg.amount = -500;
  assert.throws(() => C.check(config, s, ev('payment.add', neg)), /positive/);
  const low = structuredClone(pm); low.receipt.amount = 1; low.receipt.byRate = [{ rate: 12, net: 1, vat: 0, gross: 1 }]; rehash(low.receipt);
  assert.throws(() => C.check(config, s, ev('payment.add', low)), /does not match/);
  const vat = structuredClone(pm); vat.receipt.byRate[0].gross += 1; rehash(vat.receipt);
  assert.throws(() => C.check(config, s, ev('payment.add', vat)), /add up/);
  const hash = structuredClone(pm); hash.receipt.staff = 'marc';
  assert.throws(() => C.check(config, s, ev('payment.add', hash)), /hash/);
  s = C.check(config, s, ev('payment.add', pm));
  assert.equal(s.orders[o].status, 'closed');
});
