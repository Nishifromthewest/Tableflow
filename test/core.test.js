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
  const l4 = line('water', { sel: [{ g: 'water', o: 'still' }] }); // bar 4.50 soft (21% on site)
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
  // on site (checked 6 Dec 2026): food 12%, soft drinks and alcohol 21%
  assert.equal(tot.byRate[12], 1100 + 1800);
  assert.equal(tot.byRate[21], 1200 + 450);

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
  assert.equal(g12, 2900); assert.equal(g21, 1650);
  assert.deepEqual(C.verifyChain(r), []);

  const rep = C.buildReport(config, s);
  assert.equal(rep.gross, tot.total);
  assert.equal(rep.tips, 200);
  assert.equal(rep.covers, 2);
  assert.equal(rep.byRate.find((b) => b.rate === 21).vat, 1650 - Math.round(1650 * 100 / 121));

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
  assert.throws(() => run([ev('day.close', { staff: 'sam' })], s), /open order/);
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

// ---------- v0.3: permissions, validation, refunds, cash rounding, reports ----------

test('permissions: kitchen cannot take orders, managers close the day, sent voids need a manager', () => {
  assert.throws(() => run([ev('order.open', { orderId: 'K1', tableId: 1, staff: 'kitchen' })]), /Kitchen staff/);
  assert.throws(() => run([ev('order.open', { orderId: 'K2', tableId: 1, staff: 'nobody' })]), /Unknown staff/);
  assert.throws(() => run([ev('day.close', { staff: 'ana' })]), /manager/);
  assert.equal(run([ev('day.close', { staff: 'ana', approvedBy: 'sam' })]).zReports.length, 1);
  assert.throws(() => run([ev('day.close', { staff: 'ana', approvedBy: 'ghost' })]), /approver/);
  const k = line('karaage');
  let s = run([ev('order.open', { orderId: 'V1', tableId: 6 }), ev('lines.add', { orderId: 'V1', lines: [k] }), ev('order.send', { orderId: 'V1' })]);
  assert.throws(() => run([ev('line.void', { orderId: 'V1', lineId: k.lineId, reason: 'x' })], s), /manager/);
  assert.throws(() => run([ev('line.void', { orderId: 'V1', lineId: k.lineId, reason: 'x', approvedBy: 'marc' })], s), /manager/);
  s = run([ev('line.void', { orderId: 'V1', lineId: k.lineId, reason: 'x', approvedBy: 'sam' })], s);
  assert.equal(s.voids.length, 1);
  // the kitchen can still bump and 86
  s = run([ev('item.soldout', { itemId: 'miso', soldOut: true, staff: 'kitchen' })], s);
  assert.equal(s.soldOut.miso, true);
});

test('validation: bad events and bad money are rejected', () => {
  assert.equal(C.validateEvent(ev('order.open', { orderId: 'A' })), null);
  assert.match(C.validateEvent({ ...ev('order.open'), type: 'nope' }), /Unknown event type/);
  assert.match(C.validateEvent({ ...ev('order.open'), id: '../../x' }), /Bad event id/);
  assert.match(C.validateEvent({ ...ev('order.open'), at: 'yesterday' }), /time/);
  assert.match(C.validateEvent({ ...ev('order.open'), device: 'a b' }), /device/);
  assert.match(C.validateEvent([]), /Malformed/);
  assert.throws(() => run([ev('drawer.open', { float: -100 })]), /float/);
  assert.throws(() => run([ev('drawer.open', { float: 12.5 })]), /float/);
  let s = run([ev('order.open', { orderId: 'B', tableId: 8 })]);
  assert.throws(() => run([ev('order.covers', { orderId: 'B', covers: -2 })], s), /guests/);
  const bad = { ...line('miso'), qty: 1.5 };
  assert.throws(() => run([ev('lines.add', { orderId: 'B', lines: [bad] })], s), /Bad line/);
  const neg = { ...line('miso'), unit: -500 };
  assert.throws(() => run([ev('lines.add', { orderId: 'B', lines: [neg] })], s), /Bad line/);
  s = run([ev('lines.add', { orderId: 'B', lines: [line('miso')] }), ev('order.send', { orderId: 'B' })], s);
  const pm = C.preparePayment(config, s, { orderId: 'B', device: 'POS1', method: 'card', at: '2026-12-05T20:00:00.000Z', paymentId: 'PB', staff: 'ana' });
  assert.throws(() => C.check(config, s, ev('payment.add', { ...pm, amount: pm.amount - 100 })), /match/);
  assert.throws(() => C.check(config, s, ev('payment.add', { ...pm, method: 'bitcoin' })), /method/);
  assert.throws(() => C.check(config, s, ev('payment.add', { ...pm, device: 'POS2' })), /device/);
});

test('config validation: shipped config is clean, broken configs are caught', () => {
  assert.deepEqual(C.validateConfig(config), []);
  const broken = JSON.parse(JSON.stringify(config));
  broken.staff.push({ id: 'ana', role: 'chef', pin: '1111' });
  broken.menu.items[0].vat = 'luxury';
  broken.menu.items[1].allergens = ['gluten', 'unicorn'];
  broken.menu.items[2].price = 9.5;
  const p = C.validateConfig(broken).join('\n');
  for (const want of ['duplicate id', 'unknown role', 'PIN is used twice', 'unknown VAT class', 'unknown allergen unicorn', 'whole cents']) assert.ok(p.includes(want), want);
});

test('allergens travel with the line to the kitchen ticket', () => {
  const cfg = JSON.parse(JSON.stringify(config));
  cfg.menu.items.find((i) => i.id === 'karaage').allergens = ['gluten', 'egg'];
  const l = C.buildLine(cfg, cfg.menu.items.find((i) => i.id === 'karaage'), { lineId: 'AL1' });
  assert.deepEqual(l.allergens, ['gluten', 'egg']);
  assert.equal('allergens' in C.buildLine(cfg, cfg.menu.items.find((i) => i.id === 'miso'), { lineId: 'AL2' }), false);
});

test('cash rounding to 5 cents: VAT on the real amount, drawer gets the rounded cash', () => {
  assert.equal(C.roundCash(1001, 5), 1000); assert.equal(C.roundCash(1002, 5), 1000);
  assert.equal(C.roundCash(1003, 5), 1005); assert.equal(C.roundCash(1007, 5), 1005);
  assert.equal(C.roundCash(1008, 5), 1010); assert.equal(C.roundCash(1003, 1), 1003);
  const cfg = { ...config, cashRounding: 5 };
  cfg.menu = { ...config.menu, items: [...config.menu.items, { id: 'odd', cat: config.menu.items[0].cat, name: 'Odd', price: 1003, vat: 'food', station: 'kitchen', course: 1 }] };
  const odd = C.buildLine(cfg, cfg.menu.items.at(-1), { lineId: 'R1' });
  let s = C.initialState(cfg);
  for (const e of [ev('drawer.open', { float: 0 }), ev('order.open', { orderId: 'R', tableId: 9 }), ev('lines.add', { orderId: 'R', lines: [odd] }), ev('order.send', { orderId: 'R' })]) s = C.check(cfg, s, e);
  const card = C.preparePayment(cfg, s, { orderId: 'R', device: 'POS1', method: 'card', at: 'x', paymentId: 'RC', staff: 'ana' });
  assert.equal(card.rounding, 0);
  const pm = C.preparePayment(cfg, s, { orderId: 'R', device: 'POS1', method: 'cash', tendered: 2000, at: '2026-12-05T20:00:00.000Z', paymentId: 'RP', staff: 'ana' });
  assert.equal(pm.amount, 1003); assert.equal(pm.rounding, 2); assert.equal(pm.change, 995);
  s = C.check(cfg, s, ev('payment.add', pm));
  assert.equal(s.orders.R.status, 'closed');
  assert.equal(s.receipts[0].byRate[0].gross, 1003);
  s = C.check(cfg, s, ev('drawer.close', { counted: 1005 }));
  assert.equal(s.drawerLog[0].variance, 0);
  assert.equal(C.buildReport(cfg, s).rounding, 2);
});

test('refunds: negative receipt in the chain, VAT reversed, never more than paid, manager only', () => {
  const o = 'RF';
  let s = run([ev('order.open', { orderId: o, tableId: 10 }), ev('lines.add', { orderId: o, lines: [line('karaage'), line('asahi')] }), ev('order.send', { orderId: o })]);
  s = pay(s, { orderId: o, method: 'card' });
  const orig = s.receipts[0];
  assert.equal(orig.amount, 1700);
  const ctx = { device: 'POS1', at: '2026-12-05T21:00:00.000Z', staff: 'ana', approvedBy: 'sam', reason: 'Cold dish' };
  const part = C.prepareRefund(config, s, { ...ctx, receiptNo: orig.no, amount: 1100, refundId: 'F1' });
  assert.throws(() => C.check(config, s, ev('payment.refund', { ...part, approvedBy: null })), /manager/);
  assert.throws(() => C.check(config, s, ev('payment.refund', { ...part, reason: '' })), /reason/);
  s = C.check(config, s, ev('payment.refund', { ...part, approvedBy: 'sam' }));
  const rr = s.receipts.at(-1);
  assert.equal(rr.amount, -1100); assert.equal(rr.kind, 'refund'); assert.equal(rr.refundOf, orig.no);
  assert.equal(rr.prevHash, orig.hash);
  assert.equal(rr.byRate.reduce((a, b) => a + b.gross, 0), -1100);
  assert.deepEqual(C.verifyChain(s.receipts), []);
  assert.throws(() => C.prepareRefund(config, s, { ...ctx, receiptNo: orig.no, amount: 700, refundId: 'F2' }), /More than/);
  const rest = C.prepareRefund(config, s, { ...ctx, receiptNo: orig.no, refundId: 'F3' });
  assert.equal(rest.amount, 600);
  s = C.check(config, s, ev('payment.refund', { ...rest, approvedBy: 'sam' }));
  // VAT per rate is back to zero across the original and both refunds
  const rep = C.buildReport(config, s);
  assert.equal(rep.gross, 0);
  for (const b of rep.byRate) { assert.equal(b.gross, 0); assert.equal(b.vat, 0); }
  assert.deepEqual(rep.refunds, { count: 2, amount: 1700 });
  assert.throws(() => C.prepareRefund(config, s, { ...ctx, receiptNo: orig.no, refundId: 'F4' }), /Nothing to refund/);
  // the original receipt is untouched
  assert.deepEqual(s.receipts[0], orig);
});

test('report hours use the restaurant time zone, period report adds up days', () => {
  assert.equal(C.hourOf('2026-12-05T18:30:00.000Z'), 19); // CET in winter
  assert.equal(C.hourOf('2026-07-05T18:30:00.000Z'), 20); // CEST in summer
  const days = [];
  let s = C.initialState(config);
  for (let d = 0; d < 3; d++) {
    const o = 'D' + d;
    s = run([ev('order.open', { orderId: o, tableId: 1, covers: 2 }), ev('lines.add', { orderId: o, lines: [line('karaage')] }), ev('order.send', { orderId: o })], s);
    s = pay(s, { orderId: o, method: d === 1 ? 'cash' : 'card' });
    s = run([ev('day.close', { staff: 'sam' })], s);
    days.push(s.zReports.at(-1));
  }
  const m = C.mergeReports(days);
  assert.equal(m.days, 3); assert.equal(m.fromZ, 1); assert.equal(m.toZ, 3);
  assert.equal(m.gross, 3300); assert.equal(m.covers, 6); assert.equal(m.avgPerDay, 1100);
  assert.equal(m.byMethod.find((x) => x.method === 'cash').amount, 1100);
  assert.equal(m.topItems[0].qty, 3);
  assert.equal(m.byRate.reduce((a, b) => a + b.gross, 0), 3300);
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

test('TF-05: two tablets pay the same bill offline; the next payment is renumbered, not lost', () => {
  const o1 = 'TW1'; const o2 = 'TW2';
  let s = run([ev('order.open', { orderId: o1, tableId: 11 }), ev('lines.add', { orderId: o1, lines: [line('miso')] }), ev('order.send', { orderId: o1 }),
    ev('order.open', { orderId: o2, tableId: 12 }), ev('lines.add', { orderId: o2, lines: [line('karaage')] }), ev('order.send', { orderId: o2 })]);
  // POS1 is offline: it pays O1 and then O2 on its own copy of the state.
  const off = { device: 'POS1', staff: 'ana', at: '2026-12-05T20:00:00.000Z' };
  const p1 = C.preparePayment(config, s, { ...off, orderId: o1, method: 'card', paymentId: 'TWP1' });
  const sOff = C.check(config, s, ev('payment.add', p1));
  const p2 = C.preparePayment(config, sOff, { ...off, orderId: o2, method: 'card', paymentId: 'TWP2' });
  assert.equal(p2.receipt.no, 'POS1-000002');
  // Meanwhile POS2 paid O1 on the server.
  s = C.check(config, s, ev('payment.add', { ...C.preparePayment(config, s, { device: 'POS2', staff: 'marc', at: off.at, orderId: o1, method: 'cash', paymentId: 'TWX' }), device: 'POS2', staff: 'marc' }));
  // POS1 comes back: its O1 payment is rejected and kept, its O2 payment is accepted as POS1-000001.
  s = C.apply(config, s, ev('payment.add', p1));
  assert.equal(s.rejectedPayments.length, 1);
  assert.equal(s.rejectedPayments[0].amount, p1.amount);
  s = C.apply(config, s, ev('payment.add', p2));
  assert.equal(s.orders[o2].status, 'closed');
  const r = s.receipts.find((x) => x.orderId === o2);
  assert.equal(r.no, 'POS1-000001'); assert.equal(r.renumberedFrom, 'POS1-000002');
  assert.deepEqual(C.verifyChain(s.receipts), []);
  const rep = C.buildReport(config, s);
  assert.equal(rep.rejectedPayments.length, 1);
  assert.deepEqual(rep.renumbered, [{ no: 'POS1-000001', printedAs: 'POS1-000002' }]);
  assert.equal(rep.receiptRanges.length, 2);
  // A manager notes how it was sorted out.
  assert.throws(() => run([ev('rejected.resolve', { rejectedId: s.rejectedPayments[0].id, note: 'Refunded on card' })], s), /manager/);
  s = run([ev('rejected.resolve', { rejectedId: s.rejectedPayments[0].id, note: 'Refunded on card', approvedBy: 'sam' })], s);
  assert.equal(s.rejectedPayments[0].resolved.by, 'sam');
});

test('TF-04: order lines are rebuilt from the menu', () => {
  let s = run([ev('order.open', { orderId: 'PR', tableId: 21 })]);
  const l = line('karaage');
  for (const bad of [{ ...l, unit: 1 }, { ...l, name: 'Free sake' }, { ...l, vatClass: 'food', itemId: 'asahi', name: 'Asahi' }, { ...l, itemId: 'ghost' }, { ...l, course: 7 }, { ...l, station: 'bar' }]) {
    assert.throws(() => run([ev('lines.add', { orderId: 'PR', lines: [{ ...bad, lineId: 'B' + (++n) }] })], s));
  }
  s = run([ev('lines.add', { orderId: 'PR', lines: [{ ...l, extra: 'junk', status: 'void' }] })], s);
  assert.equal(s.orders.PR.lines[0].extra, undefined);
  assert.equal(s.orders.PR.lines[0].status, 'pending');
  // course can be changed by staff (e.g. a starter served as a main)
  s = run([ev('lines.add', { orderId: 'PR', lines: [line('karaage', { course: 2 })] })], s);
  assert.equal(s.orders.PR.lines[1].course, 2);
});

test('TF-06: kitchen-screen pilot refuses money and hours, closes bills as paid on the main till', () => {
  const cfg = { ...config, pilotMode: 'kds-only' };
  assert.deepEqual(C.validateConfig(cfg), []);
  const go = (evs, st = C.initialState(cfg)) => evs.reduce((x, e) => C.check(cfg, x, e), st);
  let s = go([ev('order.open', { orderId: 'K', tableId: 22 }), ev('lines.add', { orderId: 'K', lines: [line('miso')] }), ev('order.send', { orderId: 'K' })]);
  assert.throws(() => C.preparePayment(cfg, s, { orderId: 'K', device: 'POS1', method: 'card', at: 'x', paymentId: 'KP', staff: 'ana' }) && C.check(cfg, s, ev('payment.add', C.preparePayment(cfg, s, { orderId: 'K', device: 'POS1', method: 'card', at: 'x', paymentId: 'KP', staff: 'ana' }))), /main till/);
  for (const t of ['drawer.open', 'clock.in', 'day.close']) assert.throws(() => go([ev(t, { float: 0, staff: 'sam' })], s), /main till/);
  assert.throws(() => go([ev('service.end', { staff: 'sam' })], s), /open order/);
  s = go([ev('order.close', { orderId: 'K' })], s);
  assert.equal(s.orders.K.status, 'closed'); assert.equal(s.orders.K.settledElsewhere, true);
  assert.equal(C.tableStatus(s, 22), 'available');
  assert.throws(() => go([ev('service.end', { staff: 'ana' })], s), /manager/);
  s = go([ev('service.end', { staff: 'sam' })], s);
  assert.deepEqual(s.orders, {}); assert.deepEqual(s.tickets, {});
  assert.equal(s.receipts.length, 0);
  // and outside the pilot these two events do not exist
  assert.throws(() => run([ev('service.end', { staff: 'sam' })]), /Only in the kitchen-screen pilot/);
});

test('sessions needed, public config hides PINs', () => {
  let s = run([ev('order.open', { orderId: 'SN', tableId: 23 }), ev('lines.add', { orderId: 'SN', lines: [line('miso')] })]);
  const lid = s.orders.SN.lines[0].lineId;
  assert.equal(C.sessionNeeded(config, s, ev('line.void', { orderId: 'SN', lineId: lid })), null);
  s = run([ev('order.send', { orderId: 'SN' })], s);
  assert.equal(C.sessionNeeded(config, s, ev('line.void', { orderId: 'SN', lineId: lid })), 'manager');
  assert.equal(C.sessionNeeded(config, s, ev('clock.in')), 'staff');
  assert.equal(C.sessionNeeded(config, s, ev('day.close')), 'manager');
  assert.equal(C.sessionNeeded(config, s, ev('ticket.bump')), null);
  const pub = C.publicConfig(config);
  assert.equal(JSON.stringify(pub).includes('"pin"'), false);
  assert.equal(pub.staff.length, config.staff.length);
  // config with hashed PINs validates
  const hashed = JSON.parse(JSON.stringify(config));
  for (const st of hashed.staff) { st.pinHash = C.pinHash(hashed, st.pin); delete st.pin; }
  assert.deepEqual(C.validateConfig(hashed), []);
});

test('adoptConfig adds new tables and keeps removed ones only while in use', () => {
  let s = run([ev('order.open', { orderId: 'AD', tableId: 24 })]);
  const cfg = { ...config, tables: [...config.tables.filter((t) => t.id !== 24 && t.id !== 23), { id: 50, zone: config.tables[0].zone, seats: 4 }] };
  const a = C.adoptConfig(cfg, s);
  assert.ok(a.tables[50]); assert.ok(a.tables[24], 'table 24 has an open order: kept'); assert.equal(a.tables[23], undefined);
  assert.equal(C.configVersion(config), C.configVersion(JSON.parse(JSON.stringify(config))));
  assert.notEqual(C.configVersion(config), C.configVersion(cfg));
});

test('menu editor: changes are checked, hidden dishes cannot be ordered, old lines keep their price', () => {
  const c1 = C.applyMenuChange(config, { op: 'item.update', id: 'karaage', fields: { price: 1250, allergens: ['gluten', 'egg'], allergensChecked: true } });
  assert.equal(c1.menu.items.find((i) => i.id === 'karaage').price, 1250);
  assert.equal(config.menu.items.find((i) => i.id === 'karaage').price, 1100, 'the original config is not changed');
  assert.throws(() => C.applyMenuChange(config, { op: 'item.update', id: 'karaage', fields: { price: 12.5 } }), /cents/);
  assert.throws(() => C.applyMenuChange(config, { op: 'item.update', id: 'karaage', fields: { allergens: ['unicorn'] } }), /allergen/);
  assert.throws(() => C.applyMenuChange(config, { op: 'item.update', id: 'karaage', fields: { groups: [] } }), /cannot be changed/);
  assert.throws(() => C.applyMenuChange(config, { op: 'item.update', id: 'ghost', fields: {} }), /Unknown/);
  assert.throws(() => C.applyMenuChange(config, { op: 'item.update', id: 'karaage', fields: { name: '' } }), /Name/);
  const id = C.slugId('Spicy Tuna Roll', config.menu.items.map((i) => i.id));
  assert.equal(id, 'spicy-tuna-roll');
  assert.equal(C.slugId('Karaage', ['karaage']), 'karaage-2');
  const c2 = C.applyMenuChange(c1, { op: 'item.add', item: { id, name: 'Spicy tuna roll', price: 1400, cat: config.menu.items[0].cat, vat: 'food', station: 'kitchen', course: 1, junk: 'x' } });
  assert.equal(c2.menu.items.at(-1).junk, undefined);
  assert.throws(() => C.applyMenuChange(c2, { op: 'item.add', item: { id, name: 'Again', price: 1, cat: config.menu.items[0].cat, vat: 'food' } }), /already/);
  assert.throws(() => C.applyMenuChange(c2, { op: 'item.add', item: { id: 'x1', name: 'Bad', price: 100, cat: 'nope', vat: 'food' } }), /category/);
  // an order line from before the price change keeps its price; new lines use the new price
  let s = run([ev('order.open', { orderId: 'ME', tableId: 9 }), ev('lines.add', { orderId: 'ME', lines: [line('karaage')] })]);
  const st = C.adoptConfig(c2, s);
  const l2 = C.buildLine(c2, c2.menu.items.find((i) => i.id === 'karaage'), { lineId: 'ME2' });
  const s2 = C.check(c2, st, ev('lines.add', { orderId: 'ME', lines: [l2] }));
  assert.deepEqual(s2.orders.ME.lines.map((l) => l.unit), [1100, 1250]);
  assert.throws(() => C.check(c2, st, ev('lines.add', { orderId: 'ME', lines: [line('karaage')] })), /menu/, 'old price refused after the change');
  const c3 = C.applyMenuChange(c2, { op: 'item.update', id: 'miso', fields: { hidden: true } });
  const miso = C.buildLine(c3, c3.menu.items.find((i) => i.id === 'miso'), { lineId: 'ME3' });
  assert.throws(() => C.check(c3, st, ev('lines.add', { orderId: 'ME', lines: [miso] })), /not on the menu/);
  const c4 = C.applyMenuChange(c3, { op: 'item.update', id: 'miso', fields: { hidden: null } });
  assert.equal('hidden' in c4.menu.items.find((i) => i.id === 'miso'), false);
});

// ---------- online orders (v0.5) ----------
const onl = (p = {}) => ({ id: 'on' + (++n), type: 'online.order', at: '2026-12-05T17:00:00.000Z', device: 'online', staff: C.ONLINE_STAFF,
  source: 'web', externalId: 'ORD-1', orderId: 'web:ORD-1', fulfil: 'takeaway', name: 'Lena', readyAt: '2026-12-05T17:30:00.000Z',
  note: 'Pittig: medium', lines: [{ itemId: 'karaage', qty: 2 }, { itemId: 'salmon-nigiri', qty: 1 }], extTotal: 2900, ...p });

test('online order: one event opens a takeaway order with menu prices and sends it to the kitchen', () => {
  const s = run([onl()]);
  const o = s.orders['web:ORD-1'];
  assert.equal(o.type, 'takeaway'); assert.equal(o.name, 'Lena'); assert.equal(o.server, 'online');
  assert.deepEqual(o.lines.map((l) => [l.itemId, l.unit, l.qty, l.status]), [['karaage', 1100, 2, 'sent'], ['salmon-nigiri', 700, 1, 'sent']]);
  const ks = Object.values(s.tickets).filter((k) => k.orderId === o.id);
  assert.deepEqual(ks.map((k) => k.station).sort(), ['kitchen', 'sushi']);
  assert.ok(ks.every((k) => !k.held && k.label === 'Web · Lena' && k.online.note === 'Pittig: medium'));
  assert.deepEqual(o.online.warnings, []);
  assert.equal(C.onlineStatus(s, o.id), null);
});

test('online order: sent twice is cooked once, also after the end of service', () => {
  let s = run([onl(), onl()]);
  assert.equal(Object.values(s.tickets).length, 2);
  const pilot = { ...config, pilotMode: 'kds-only' };
  s = C.check(pilot, s, ev('order.close', { orderId: 'web:ORD-1' }));
  s = C.check(pilot, s, ev('service.end', { staff: 'sam' }));
  s = C.check(pilot, s, onl());
  assert.equal(Object.keys(s.orders).length, 0);
});

test('online order: only the integration sends it, unknown dishes are refused, price differences are flagged', () => {
  assert.throws(() => run([onl({ staff: 'ana' })]), /integration/);
  assert.throws(() => run([onl({ lines: [{ itemId: 'pizza', qty: 1 }] })]), /Unknown menu item: pizza/);
  assert.throws(() => run([onl({ orderId: 'web:OTHER' })]), /Bad order id/);
  assert.throws(() => run([onl({ fulfil: 'dinein' })]), /takeaway or delivery/);
  assert.throws(() => run([ev('order.open', { orderId: 'X', staff: 'online' })]), /only send orders/);
  const s = run([onl({ extTotal: 2500 })]);
  assert.deepEqual(s.orders['web:ORD-1'].online.priceDiff, { website: 2500, menu: 2900 });
  assert.deepEqual(s.orders['web:ORD-1'].online.warnings, []);
  const hidden = { ...config, menu: { ...config.menu, items: config.menu.items.map((i) => (i.id === 'karaage' ? { ...i, hidden: true } : i)) } };
  const s2 = C.check(hidden, C.initialState(hidden), onl());
  assert.match(s2.orders['web:ORD-1'].online.warnings[0], /hidden/);
  // a dish with a forced choice (ramen: noodles) is still cooked; the ticket says what was not asked online
  const s3 = run([onl({ externalId: 'R1', orderId: 'web:R1', lines: [{ itemId: 'ramen', qty: 1 }], extTotal: null })]);
  assert.match(s3.orders['web:R1'].online.warnings[0], /Ramen.*not asked online/i);
  assert.throws(() => run([ev('order.open', { orderId: 'T1', tableId: 1 }), ev('lines.add', { orderId: 'T1', lines: [{ ...C.buildLine(config, item('ramen'), { lineId: 'RX', sel: [{ g: 'noodle', o: 'hard' }] }), sel: [] }] })]), /choose|match/);
  assert.ok(C.validateConfig({ ...config, staff: [...config.staff, { id: 'online', name: 'X', role: 'server', pin: '5555' }] }).some((p) => /reserved/.test(p)));
});

test('online order status for the website: accepted, ready, done, cancelled', () => {
  let s = run([onl()]);
  const ks = Object.values(s.tickets).map((k) => k.id);
  s = C.check(config, s, ev('ticket.bump', { ticketId: ks[0], staff: 'kitchen' }));
  assert.equal(C.onlineStatus(s, 'web:ORD-1'), 'accepted');
  for (const id of ks) while (!['ready', 'served'].includes(s.tickets[id].status)) s = C.check(config, s, ev('ticket.bump', { ticketId: id, staff: 'kitchen' }));
  assert.equal(C.onlineStatus(s, 'web:ORD-1'), 'ready');
  s = pay(s, { orderId: 'web:ORD-1', method: 'card', amount: 2900 });
  assert.equal(C.onlineStatus(s, 'web:ORD-1'), 'done');
  assert.equal(C.onlineStatus(s, 'nope'), null);
});

test('menu import from the website: adds, updates, new categories, keeps modifiers, hides only when asked', () => {
  const exp = {
    categories: [{ id: 'small', name: 'Small plates' }, { id: 'specials', name: { en: 'Specials', nl: 'Specials' } }],
    items: [
      { id: 'karaage', cat: 'small', name: 'Chicken karaage', price: 1200, vat: 'food', station: 'kitchen', course: 1, sub: 'x', online: true },
      { id: 'edamame', ...config.menu.items.find((i) => i.id === 'edamame') },
      { id: 'tuna-tataki', cat: 'specials', name: 'Tuna tataki', nameNl: 'Tonijn tataki', price: 1650, vat: 'food', station: 'kitchen', allergens: ['fish', 'soy', 'sesame'] },
      { id: 'Bad Id', name: 'x', price: 1 },
      { id: 'cents', cat: 'small', name: 'Euro price', price: 12.5, vat: 'food', station: 'kitchen' },
      { id: 'nostation', cat: 'small', name: 'No station', price: 100, vat: 'food', station: 'grill' },
    ],
  };
  const r = C.menuImportChanges(config, exp);
  assert.deepEqual(r.counts, { add: 1, update: 1, hide: 0, categories: 1 });
  assert.deepEqual(r.changes.find((c) => c.id === 'karaage').fields, { price: 1200 });
  assert.deepEqual(r.skipped.map((x) => x.id), ['Bad Id', 'cents', 'nostation']);
  const next = r.changes.reduce((c, ch) => C.applyMenuChange(c, ch), config);
  assert.ok(next.menu.items.find((i) => i.id === 'edamame').groups); // modifiers kept
  assert.equal(next.menu.categories.find((c) => c.id === 'specials').name, 'Specials');
  const h = C.menuImportChanges(config, exp, { hideMissing: true });
  assert.ok(h.counts.hide > 5);
  assert.throws(() => C.menuImportChanges(config, {}), /no items/);
});

// ---------- manager dashboard (v0.6) ----------
test('dashboard: kitchen speed per station, late tickets, today and the week from closed days', () => {
  const at = (min) => new Date(Date.UTC(2026, 11, 5, 18, min)).toISOString();
  let s = run([ev('order.open', { orderId: 'D1', tableId: 1, covers: 3, at: at(0) }), ev('lines.add', { orderId: 'D1', lines: [line('karaage'), line('salmon-nigiri')], at: at(0) }), ev('order.send', { orderId: 'D1', at: at(0) })]);
  const ks = Object.values(s.tickets);
  const kit = ks.find((t) => t.station === 'kitchen'); const su = ks.find((t) => t.station === 'sushi');
  s = run([ev('ticket.bump', { ticketId: kit.id, at: at(5) }), ev('ticket.bump', { ticketId: kit.id, at: at(10) }), ev('ticket.bump', { ticketId: su.id, at: at(4) }), ev('ticket.bump', { ticketId: su.id, at: at(25) })], s);
  const k = C.kitchenStats(s, at(30));
  assert.equal(k.avgMin, 17.5); assert.equal(k.late, 1);
  assert.deepEqual(k.stations.map((x) => [x.station, x.avgMin]).sort(), [['kitchen', 10], ['sushi', 25]]);
  let d = C.dashboard(config, s, at(30));
  assert.equal(d.today.orders, 1); assert.equal(d.today.covers, 3); assert.equal(d.open.orders, 1);
  assert.equal(d.week.thisWeek.services, 0);
  s = pay(s, { orderId: 'D1', method: 'card' });
  s = run([ev('day.close', { staff: 'sam', at: at(60) })], s);
  assert.equal(s.serviceLog.length, 1);
  assert.equal(s.serviceLog[0].sales, 1800); assert.equal(s.serviceLog[0].kitchen.avgMin, 17.5);
  d = C.dashboard(config, s, at(120));
  assert.equal(d.week.thisWeek.sales, 1800); assert.equal(d.week.thisWeek.orders, 1); assert.equal(d.week.lastWeek.services, 0);
  assert.equal(d.today.orders, 0);
  // eight days later it counts as last week
  d = C.dashboard(config, s, new Date(Date.UTC(2026, 11, 13, 20)).toISOString());
  assert.equal(d.week.thisWeek.services, 0); assert.equal(d.week.lastWeek.sales, 1800);
});

test('dashboard in the kitchen-screen pilot: no money, a summary per service', () => {
  const pilot = { ...config, pilotMode: 'kds-only' };
  let s = C.check(pilot, C.initialState(pilot), onl({ externalId: 'P1', orderId: 'web:P1' }));
  s = C.check(pilot, s, ev('order.close', { orderId: 'web:P1' }));
  s = C.check(pilot, s, ev('service.end', { staff: 'sam', at: '2026-12-05T22:00:00.000Z' }));
  assert.equal(s.serviceLog[0].sales, null); assert.equal(s.serviceLog[0].online, 1);
  const d = C.dashboard(pilot, s, '2026-12-06T10:00:00.000Z');
  assert.equal(d.report, null); assert.equal(d.week.thisWeek.online, 1); assert.equal(d.week.thisWeek.sales, null);
});

test('activity log lines are readable and carry no secrets', () => {
  const x = C.describeEvent(config, { type: 'line.void', staff: 'ana', approvedBy: 'sam', reason: 'wrong dish', at: 't', device: 'POS1', auth: { staff: 'secret' } });
  assert.equal(x.who, 'Ana'); assert.match(x.text, /voided.*wrong dish.*approved by Sam/); assert.equal(x.kind, 'money');
  assert.equal(JSON.stringify(x).includes('secret'), false);
  assert.match(C.describeEvent(config, { type: 'payment.add', staff: 'ana', amount: 2550, method: 'card', at: 't' }).text, /25,50 card/);
  assert.equal(C.describeEvent(config, { type: 'online.order', staff: 'online', externalId: 'ORD-1', name: 'Lena', lines: [{ itemId: 'karaage', qty: 2 }] }).who, 'Online');
});

test('stock: manager keeps the list, anyone counts, the report groups low and out per supplier', () => {
  let s = run([
    ev('stock.item', { staff: 'sam', item: { id: 'zalm', name: 'Zalm', unit: 'kg', supplier: 'Vishandel', min: 3 } }),
    ev('stock.item', { staff: 'sam', item: { id: 'nori', name: 'Nori', unit: 'pak', supplier: 'Asia Food', min: 5 } }),
    ev('stock.item', { staff: 'sam', item: { id: 'rijst', name: 'Sushirijst', unit: 'zak', supplier: 'Asia Food', min: 2 } }),
  ]);
  assert.throws(() => run([ev('stock.item', { staff: 'ana', item: { id: 'x', name: 'X' } })], s), /manager/);
  s = run([ev('stock.count', { staff: 'kitchen', itemId: 'zalm', qty: 2.5, at: '2026-12-06T09:00:00.000Z' }), ev('stock.count', { itemId: 'nori', qty: 0, at: '2026-12-06T09:00:00.000Z' }), ev('stock.count', { itemId: 'rijst', qty: 10, at: '2026-12-01T09:00:00.000Z' })], s);
  assert.throws(() => run([ev('stock.count', { itemId: 'zalm', qty: -1 })], s), /0 or more/);
  assert.throws(() => run([ev('stock.count', { itemId: 'nope', qty: 1 })], s), /Unknown stock/);
  const r = C.stockReport(s, '2026-12-06T10:00:00.000Z');
  assert.equal(r.out, 1); assert.equal(r.low, 1);
  assert.deepEqual(Object.keys(r.bySupplier).sort(), ['Asia Food', 'Vishandel']);
  assert.deepEqual(r.stale, ['Sushirijst']);
  assert.equal(s.stock.zalm.countedBy, 'kitchen');
  // the list survives the end of the day
  s = run([ev('day.close', { staff: 'sam' })], s);
  assert.equal(Object.keys(s.stock).length, 3);
  assert.equal(C.sessionNeeded(config, s, { type: 'stock.item' }), 'manager');
  // a group (where it is counted) is kept, and an edit without it leaves it as it was
  s = run([ev('stock.item', { staff: 'sam', item: { id: 'zalm', group: 'Vis' } }), ev('stock.item', { staff: 'sam', item: { id: 'zalm', min: 4 } })], s);
  assert.equal(s.stock.zalm.group, 'Vis'); assert.equal(s.stock.zalm.min, 4); assert.equal(s.stock.nori.group, '');
});
