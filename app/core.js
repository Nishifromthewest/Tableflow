// core.js: TableFlow domain logic. Pure functions only, no DOM, no I/O.
// Runs in the browser (POS, KDS) and in Node (sync server, tests).
//
// Model: event sourcing. Every change is an event {id, type, at, device, staff, ...payload}.
// State = reduce(initialState(config), events). The same reducer runs on every device and on
// the server, so all screens agree once they have the same events.
//
// Money is always integer cents. Menu prices INCLUDE VAT (Belgian consumer prices).

export const VERSION = '0.2.0';

// ---------- money ----------
export const eur = (cents) => {
  const neg = cents < 0; const c = Math.abs(Math.round(cents));
  const s = Math.floor(c / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + String(c % 100).padStart(2, '0');
  return (neg ? '−€ ' : '€ ') + s;
};
export const toCents = (v) => {
  if (typeof v === 'number') return Math.round(v * 100);
  const n = parseFloat(String(v).replace(/\s/g, '').replace('€', '').replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

// Split a VAT-inclusive gross amount into net + VAT for one rate.
export const splitVat = (gross, rate) => {
  const net = Math.round((gross * 100) / (100 + rate));
  return { net, vat: gross - net, gross };
};

// Distribute `total` over keys proportionally to `weights` (largest remainder, exact sum).
export function allocate(total, weights) {
  const keys = Object.keys(weights).filter((k) => weights[k] > 0);
  const sum = keys.reduce((a, k) => a + weights[k], 0);
  const out = {};
  if (!keys.length || sum <= 0) return out;
  let used = 0;
  const rema = keys.map((k) => {
    const exact = (total * weights[k]) / sum;
    const fl = Math.floor(exact);
    out[k] = fl; used += fl;
    return { k, r: exact - fl };
  }).sort((a, b) => b.r - a.r || (a.k < b.k ? -1 : 1));
  for (let i = 0; used < total && i < rema.length; i++, used++) out[rema[i % rema.length].k] += 1;
  return out;
}

// ---------- VAT ----------
// config.vat = { dinein: {food: 12, soft: 12, alcohol: 21}, takeaway: {...} }
export function vatRate(config, orderType, vatClass) {
  const table = config.vat?.[orderType] || config.vat?.dinein || {};
  const r = table[vatClass];
  if (typeof r !== 'number') throw new Error(`No VAT rate for ${orderType}/${vatClass}`);
  return r;
}

// ---------- modifiers ----------
// menu.modifierGroups[gid] = {name, min, max, options:[{id, name, price, groups?:[gid]}]}
// A selection is a nested list: [{g: gid, o: optionId, sub: [...] }]
export function validateMods(menu, groupIds, sel = []) {
  const errors = [];
  const walk = (gids, s, path) => {
    for (const s1 of s) {
      if (!gids.includes(s1.g)) errors.push(`${path}Unknown choice group ${s1.g}`);
    }
    for (const gid of gids) {
      const g = menu.modifierGroups[gid];
      if (!g) { errors.push(`${path}Missing group ${gid}`); continue; }
      const chosen = s.filter((x) => x.g === gid);
      const min = g.min || 0; const max = g.max ?? Infinity;
      if (chosen.length < min) errors.push(`${path}${g.name}: choose ${min === max ? min : 'at least ' + min}`);
      if (chosen.length > max) errors.push(`${path}${g.name}: at most ${max}`);
      for (const c of chosen) {
        const opt = g.options.find((o) => o.id === c.o);
        if (!opt) { errors.push(`${path}${g.name}: unknown option`); continue; }
        if (opt.groups?.length) walk(opt.groups, c.sub || [], `${path}${opt.name} › `);
      }
    }
  };
  walk(groupIds || [], sel, '');
  return errors;
}

export function modsPrice(menu, sel = []) {
  let p = 0;
  for (const s of sel) {
    const opt = menu.modifierGroups[s.g]?.options.find((o) => o.id === s.o);
    if (opt) p += opt.price || 0;
    p += modsPrice(menu, s.sub || []);
  }
  return p;
}

export function modsLabel(menu, sel = []) {
  const parts = [];
  for (const s of sel) {
    const opt = menu.modifierGroups[s.g]?.options.find((o) => o.id === s.o);
    if (!opt) continue;
    const sub = modsLabel(menu, s.sub || []);
    parts.push(opt.name + (sub ? ` (${sub})` : ''));
  }
  return parts.join(', ');
}

// Build an order line from a menu item + selection (used by the POS before emitting an event).
export function buildLine(config, item, { lineId, qty = 1, sel = [], seat = 0, course, note = '' }) {
  const errs = validateMods(config.menu, item.groups || [], sel);
  if (errs.length) throw new Error(errs.join('; '));
  return {
    lineId, itemId: item.id, name: item.name, qty,
    unit: item.price + modsPrice(config.menu, sel),
    mods: modsLabel(config.menu, sel), sel,
    vatClass: item.vat, station: item.station || 'kitchen',
    course: course ?? item.course ?? 1, seat, note,
  };
}

// ---------- SHA-256 (sync, small) for the receipt hash chain ----------
const K = new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);
export function sha256(str) {
  const bytes = new TextEncoder().encode(str);
  const l = bytes.length; const nb = ((l + 9 + 63) >> 6) << 6;
  const m = new Uint8Array(nb); m.set(bytes); m[l] = 0x80;
  const bits = l * 8; const dv = new DataView(m.buffer);
  dv.setUint32(nb - 4, bits >>> 0); dv.setUint32(nb - 8, Math.floor(bits / 2 ** 32));
  const H = new Uint32Array([0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]);
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < nb; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i-15], 7) ^ rotr(W[i-15], 18) ^ (W[i-15] >>> 3);
      const s1 = rotr(W[i-2], 17) ^ rotr(W[i-2], 19) ^ (W[i-2] >>> 10);
      W[i] = (W[i-16] + s0 + W[i-7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const t1 = (h + S1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  return Array.from(H, (x) => x.toString(16).padStart(8, '0')).join('');
}

// ---------- state ----------
export function initialState(config) {
  return {
    v: VERSION,
    day: { no: 1, openedAt: null },
    orders: {},          // orderId -> order
    tables: Object.fromEntries((config.tables || []).map((t) => [t.id, { reserved: false, orderId: null }])),
    tickets: {},         // ticketId -> ticket
    soldOut: {},         // itemId -> true
    receipts: [],        // receipts of the current business day
    chain: {},           // device -> {seq, hash}  (receipt numbering + hash chain, never reset)
    clock: {},           // staffId -> {in, breakStart, breakMs}
    clockLog: [],        // finished shifts of the current day
    drawers: {},         // device -> {float, openedAt, by}
    drawerLog: [],       // closed drawers of the current day
    voids: [],           // voided lines of the current day
    zReports: [],        // closed days (summary only)
    errors: [],          // rejected events (last 50)
  };
}

const clone = (o) => (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)));

export function orderTotals(config, order) {
  const byRate = {}; let total = 0;
  for (const l of order.lines) {
    if (l.status === 'void') continue;
    const g = l.unit * l.qty;
    const rate = vatRate(config, order.type, l.vatClass);
    byRate[rate] = (byRate[rate] || 0) + g; total += g;
  }
  const paid = order.payments.reduce((a, p) => a + p.amount, 0);
  const tips = order.payments.reduce((a, p) => a + (p.tip || 0), 0);
  return { total, byRate, paid, tips, due: total - paid };
}

// What part of each VAT rate is still unpaid (used to allocate partial payments).
export function unpaidByRate(config, order) {
  const { byRate } = orderTotals(config, order);
  const left = { ...byRate };
  for (const p of order.payments) for (const [r, g] of Object.entries(p.alloc || {})) left[r] = (left[r] || 0) - g;
  for (const r of Object.keys(left)) if (left[r] <= 0) delete left[r];
  return left;
}

// Amount for paying specific lines/quantities: {lineId: qty}
export function itemsAmount(config, order, pick) {
  const alloc = {}; let amount = 0;
  for (const [lineId, q] of Object.entries(pick || {})) {
    const l = order.lines.find((x) => x.lineId === lineId);
    if (!l || l.status === 'void' || q <= 0) continue;
    const qq = Math.min(q, l.qty - (l.paidQty || 0));
    const g = l.unit * qq; amount += g;
    const r = vatRate(config, order.type, l.vatClass);
    alloc[r] = (alloc[r] || 0) + g;
  }
  return { amount, alloc };
}

// Build a payment (with receipt + hash chain) from current state. The POS calls this, then emits
// the 'payment.add' event with the result. mode: {amount} or {pick:{lineId:qty}}
export function preparePayment(config, state, { orderId, device, method, tip = 0, tendered = 0, amount, pick, at, paymentId, staff }) {
  const order = state.orders[orderId];
  if (!order || order.status !== 'open') throw new Error('Order is not open');
  const t = orderTotals(config, order);
  let alloc; let amt;
  if (pick) {
    ({ amount: amt, alloc } = itemsAmount(config, order, pick));
  } else {
    amt = Math.min(amount ?? t.due, t.due);
    const left = unpaidByRate(config, order);
    alloc = amt === t.due ? left : allocate(amt, left);
  }
  if (amt <= 0) throw new Error('Nothing to pay');
  if (method === 'cash' && tendered && tendered < amt + tip) throw new Error('Cash given is less than the amount');
  const ch = state.chain[device] || { seq: 0, hash: '0'.repeat(64) };
  const seq = ch.seq + 1;
  const byRate = Object.entries(alloc).map(([r, g]) => ({ rate: Number(r), ...splitVat(g, Number(r)) })).sort((a, b) => a.rate - b.rate);
  const receipt = {
    no: `${device}-${String(seq).padStart(6, '0')}`, seq, device, at, orderId,
    table: order.tableId, type: order.type, staff, method, amount: amt, tip,
    byRate, lines: pick ? Object.entries(pick).map(([id, q]) => {
      const l = order.lines.find((x) => x.lineId === id);
      return l ? { name: l.name, mods: l.mods, qty: Math.min(q, l.qty), unit: l.unit } : null;
    }).filter(Boolean) : order.lines.filter((l) => l.status !== 'void').map((l) => ({ name: l.name, mods: l.mods, qty: l.qty, unit: l.unit })),
    partial: amt < t.due, orderTotal: t.total, prevHash: ch.hash,
  };
  receipt.hash = sha256(ch.hash + '|' + JSON.stringify({ ...receipt, prevHash: undefined }));
  return { paymentId, orderId, method, amount: amt, tip, tendered, change: method === 'cash' && tendered ? tendered - amt - tip : 0, alloc, pick: pick || null, receipt };
}

// Verify a device's receipt chain (audit).
export function verifyChain(receipts) {
  const byDev = {};
  for (const r of receipts) (byDev[r.device] ||= []).push(r);
  const problems = [];
  for (const [dev, list] of Object.entries(byDev)) {
    list.sort((a, b) => a.seq - b.seq);
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      const expect = sha256(r.prevHash + '|' + JSON.stringify({ ...r, hash: undefined, prevHash: undefined }));
      if (expect !== r.hash) problems.push(`${r.no}: hash mismatch`);
      if (i > 0 && list[i - 1].hash !== r.prevHash) problems.push(`${r.no}: chain broken`);
      if (i > 0 && list[i - 1].seq + 1 !== r.seq) problems.push(`${dev}: gap before ${r.no}`);
    }
  }
  return problems;
}

// ---------- reducer ----------
const H = {};

H['order.open'] = (s, e, c) => {
  if (s.orders[e.orderId]) throw new Error('Order exists');
  if (e.tableId != null) {
    const t = s.tables[e.tableId];
    if (!t) throw new Error('Unknown table');
    if (t.orderId) throw new Error('Table already has an open order');
    t.orderId = e.orderId; t.reserved = false;
  }
  s.orders[e.orderId] = {
    id: e.orderId, tableId: e.tableId ?? null, type: e.orderType || (e.tableId != null ? 'dinein' : 'takeaway'),
    name: e.name || '', covers: e.covers || 0, server: e.staff, openedAt: e.at, lines: [], payments: [], status: 'open',
  };
  if (!s.day.openedAt) s.day.openedAt = e.at;
};

const openOrder = (s, id) => {
  const o = s.orders[id];
  if (!o || o.status !== 'open') throw new Error('Order is not open');
  return o;
};

H['order.covers'] = (s, e) => { openOrder(s, e.orderId).covers = e.covers; };

H['lines.add'] = (s, e, c) => {
  const o = openOrder(s, e.orderId);
  for (const l of e.lines) {
    if (o.lines.some((x) => x.lineId === l.lineId)) continue;
    if (s.soldOut[l.itemId]) throw new Error(`${l.name} is sold out`);
    if (!(l.qty > 0) || !Number.isInteger(l.unit)) throw new Error('Bad line');
    vatRate(c, o.type, l.vatClass); // throws if unknown
    o.lines.push({ ...l, status: 'pending', paidQty: 0, addedAt: e.at, by: e.staff });
  }
};

H['line.update'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  const l = o.lines.find((x) => x.lineId === e.lineId);
  if (!l) throw new Error('Unknown line');
  if (l.status !== 'pending') throw new Error('Line already sent: void it instead');
  if (e.qty !== undefined) {
    if (e.qty <= 0) { o.lines = o.lines.filter((x) => x !== l); return; }
    l.qty = e.qty;
  }
  if (e.seat !== undefined) l.seat = e.seat;
  if (e.course !== undefined) l.course = e.course;
  if (e.note !== undefined) l.note = e.note;
};

H['line.void'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  const l = o.lines.find((x) => x.lineId === e.lineId);
  if (!l) throw new Error('Unknown line');
  if (l.status === 'void') return;
  if (l.paidQty > 0) throw new Error('Line already paid');
  if (!e.reason) throw new Error('A reason is needed to void');
  if (l.status === 'pending') { o.lines = o.lines.filter((x) => x !== l); return; }
  l.status = 'void';
  s.voids.push({ at: e.at, orderId: o.id, table: o.tableId, name: l.name, qty: l.qty, amount: l.unit * l.qty, reason: e.reason, by: e.staff, approvedBy: e.approvedBy || null });
  for (const t of Object.values(s.tickets)) {
    if (t.orderId !== o.id) continue;
    const tl = t.lines.find((x) => x.lineId === l.lineId);
    if (tl) tl.void = true;
  }
};

// Send all pending lines to the kitchen. Lines with a course above `fire` are sent as "held".
// e.tickets = {station_course: ticketId} so ids are deterministic across devices.
H['order.send'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  const pending = o.lines.filter((l) => l.status === 'pending');
  if (!pending.length) throw new Error('Nothing to send');
  // Drinks (course 0) and starters (course 1) always go at once. Later courses wait for "fire",
  // unless they are the first thing on this send (e.g. a guest who only orders a main).
  const minCourse = Math.max(1, Math.min(...pending.map((l) => l.course ?? 1)));
  const firedUpTo = Math.max(e.fire ?? minCourse, o.firedCourse || 0);
  o.firedCourse = firedUpTo;
  const groups = {};
  for (const l of pending) {
    const key = `${l.station}_${l.course ?? 1}`;
    (groups[key] ||= []).push(l);
    l.status = 'sent'; l.sentAt = e.at;
  }
  for (const [key, lines] of Object.entries(groups)) {
    const id = e.tickets?.[key] || `${e.id}-${key}`;
    const [station, course] = [lines[0].station, lines[0].course ?? 1];
    s.tickets[id] = {
      id, orderId: o.id, table: o.tableId, label: o.tableId != null ? `T${o.tableId}` : (o.name || 'Takeaway'),
      type: o.type, station, course, held: course > firedUpTo, status: 'new', createdAt: e.at, firedAt: course > firedUpTo ? null : e.at,
      server: o.server, lines: lines.map((l) => ({ lineId: l.lineId, qty: l.qty, name: l.name, mods: l.mods, note: l.note, seat: l.seat })),
      times: {},
    };
  }
};

H['order.fire'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  o.firedCourse = Math.max(o.firedCourse || 0, e.course);
  for (const t of Object.values(s.tickets)) {
    if (t.orderId === o.id && t.held && t.course <= e.course) { t.held = false; t.firedAt = e.at; }
  }
};

const NEXT = { new: 'preparing', preparing: 'ready', ready: 'served' };
H['ticket.bump'] = (s, e) => {
  const t = s.tickets[e.ticketId];
  if (!t) throw new Error('Unknown ticket');
  if (t.held) throw new Error('Course not fired yet');
  const to = e.to || NEXT[t.status];
  if (!to) return;
  t.status = to; t.times[to] = e.at;
};

H['ticket.recall'] = (s, e) => {
  const t = s.tickets[e.ticketId];
  if (!t) throw new Error('Unknown ticket');
  t.status = 'ready'; delete t.times.served;
};

H['item.soldout'] = (s, e) => { if (e.soldOut) s.soldOut[e.itemId] = true; else delete s.soldOut[e.itemId]; };

H['table.reserve'] = (s, e) => {
  const t = s.tables[e.tableId]; if (!t) throw new Error('Unknown table');
  if (t.orderId) throw new Error('Table is occupied');
  t.reserved = !!e.reserved;
};

H['order.move'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  const to = s.tables[e.toTable];
  if (!to) throw new Error('Unknown table');
  if (to.orderId) throw new Error('Target table is occupied');
  if (o.tableId != null) s.tables[o.tableId].orderId = null;
  to.orderId = o.id; to.reserved = false; o.tableId = e.toTable;
  for (const t of Object.values(s.tickets)) if (t.orderId === o.id) { t.table = e.toTable; t.label = `T${e.toTable}`; }
};

H['payment.add'] = (s, e, c) => {
  const o = openOrder(s, e.orderId);
  if (o.payments.some((p) => p.paymentId === e.paymentId)) return;
  const r = e.receipt;
  const ch = s.chain[r.device] || { seq: 0, hash: '0'.repeat(64) };
  if (r.seq !== ch.seq + 1 || r.prevHash !== ch.hash) throw new Error(`Receipt chain mismatch on ${r.device}`);
  // The receipt is built on the device: check it matches the payment before it counts in the Z-report.
  if (!Number.isInteger(e.amount) || e.amount <= 0) throw new Error('Payment amount must be a positive number of cents');
  if (!Number.isInteger(e.tip || 0) || (e.tip || 0) < 0) throw new Error('Tip must be zero or more');
  if (r.amount !== e.amount || r.orderId !== o.id || (r.tip || 0) !== (e.tip || 0) || r.method !== e.method) throw new Error('Receipt does not match the payment');
  if (!Array.isArray(r.byRate) || r.byRate.reduce((a, b) => a + b.gross, 0) !== r.amount) throw new Error('Receipt VAT lines do not add up');
  if (sha256(r.prevHash + '|' + JSON.stringify({ ...r, hash: undefined, prevHash: undefined })) !== r.hash) throw new Error('Receipt hash is wrong');
  const t = orderTotals(c, o);
  if (e.amount > t.due) throw new Error('Payment is more than what is due');
  if (o.lines.some((l) => l.status === 'pending')) throw new Error('Send or remove unsent items first');
  if (e.pick) {
    for (const [id, q] of Object.entries(e.pick)) {
      const l = o.lines.find((x) => x.lineId === id);
      if (l) l.paidQty = Math.min(l.qty, (l.paidQty || 0) + q);
    }
  }
  o.payments.push({ paymentId: e.paymentId, method: e.method, amount: e.amount, tip: e.tip || 0, tendered: e.tendered || 0, change: e.change || 0, alloc: e.alloc, pick: e.pick || null, at: e.at, by: e.staff, receiptNo: r.no });
  s.chain[r.device] = { seq: r.seq, hash: r.hash };
  s.receipts.push(r);
  if (t.due - e.amount <= 0) closeOrder(s, o, e.at);
};

function closeOrder(s, o, at) {
  o.status = 'closed'; o.closedAt = at;
  if (o.tableId != null && s.tables[o.tableId]?.orderId === o.id) s.tables[o.tableId].orderId = null;
  for (const t of Object.values(s.tickets)) if (t.orderId === o.id && t.status !== 'served') { t.status = 'served'; t.times.served = at; }
}

// Cancel an order that has nothing sent and nothing paid (opened by mistake).
H['order.cancel'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  if (o.payments.length || o.lines.some((l) => l.status === 'sent')) throw new Error('Order has sent items or payments');
  o.status = 'cancelled'; o.closedAt = e.at;
  if (o.tableId != null) s.tables[o.tableId].orderId = null;
};

H['clock.in'] = (s, e) => {
  if (s.clock[e.staff]) throw new Error('Already clocked in');
  s.clock[e.staff] = { in: e.at, breakStart: null, breakMs: 0 };
};
H['break.start'] = (s, e) => {
  const c = s.clock[e.staff]; if (!c) throw new Error('Not clocked in');
  if (!c.breakStart) c.breakStart = e.at;
};
H['break.end'] = (s, e) => {
  const c = s.clock[e.staff]; if (!c || !c.breakStart) throw new Error('Not on break');
  c.breakMs += Date.parse(e.at) - Date.parse(c.breakStart); c.breakStart = null;
};
H['clock.out'] = (s, e) => {
  const c = s.clock[e.staff]; if (!c) throw new Error('Not clocked in');
  if (c.breakStart) { c.breakMs += Date.parse(e.at) - Date.parse(c.breakStart); c.breakStart = null; }
  const workedMs = Date.parse(e.at) - Date.parse(c.in) - c.breakMs;
  s.clockLog.push({ staff: e.staff, in: c.in, out: e.at, breakMs: c.breakMs, workedMs });
  delete s.clock[e.staff];
};

H['drawer.open'] = (s, e) => {
  if (s.drawers[e.device]) throw new Error('Drawer already open');
  s.drawers[e.device] = { float: e.float, openedAt: e.at, by: e.staff };
};
H['drawer.close'] = (s, e) => {
  const d = s.drawers[e.device]; if (!d) throw new Error('Drawer not open');
  const cash = cashTaken(s, e.device, d.openedAt);
  const expected = d.float + cash;
  s.drawerLog.push({ device: e.device, float: d.float, openedAt: d.openedAt, closedAt: e.at, cashSales: cash, expected, counted: e.counted, variance: e.counted - expected, by: e.staff });
  delete s.drawers[e.device];
};

export function cashTaken(s, device, since) {
  let c = 0;
  for (const r of s.receipts) if (r.device === device && r.method === 'cash' && r.at >= since) c += r.amount + (r.tip || 0);
  return c;
}

// Close the business day: store the Z-report and clear the day's working data.
H['day.close'] = (s, e, c) => {
  const open = Object.values(s.orders).filter((o) => o.status === 'open');
  if (open.length) throw new Error(`${open.length} open order(s): close them first`);
  if (Object.keys(s.drawers).length) throw new Error('Close the cash drawer(s) first');
  const z = buildReport(c, s);
  z.zNo = s.day.no; z.closedAt = e.at; z.closedBy = e.staff;
  s.zReports.push(z);
  s.day = { no: s.day.no + 1, openedAt: null };
  s.orders = {}; s.tickets = {}; s.receipts = []; s.voids = []; s.clockLog = []; s.drawerLog = [];
  for (const t of Object.values(s.tables)) { t.orderId = null; t.reserved = false; }
};

export function apply(config, state, event) {
  const h = H[event.type];
  if (!h) return state;
  const next = clone(state);
  try {
    h(next, event, config);
    return next;
  } catch (err) {
    // keep the old state, remember why the event was rejected
    return { ...state, errors: [...(state.errors || []).slice(-49), { id: event.id, type: event.type, msg: err.message }] };
  }
}

// Same as apply but throws (used by the POS before emitting, so staff see the error).
export function check(config, state, event) {
  const h = H[event.type];
  if (!h) throw new Error('Unknown event ' + event.type);
  const next = clone(state);
  h(next, event, config);
  return next;
}

export const reduce = (config, events, state = initialState(config)) => events.reduce((s, e) => apply(config, s, e), state);

// ---------- derived views ----------
export function tableStatus(state, tableId) {
  const t = state.tables[tableId];
  if (!t) return 'unknown';
  if (!t.orderId) return t.reserved ? 'reserved' : 'available';
  const ready = Object.values(state.tickets).some((k) => k.orderId === t.orderId && k.status === 'ready');
  return ready ? 'ready' : 'occupied';
}

export function buildReport(config, state) {
  const receipts = state.receipts;
  const byRate = {}; const byMethod = {}; const hourly = {}; const perStaff = {};
  let gross = 0; let tips = 0;
  for (const r of receipts) {
    gross += r.amount; tips += r.tip || 0;
    for (const b of r.byRate) {
      const x = (byRate[b.rate] ||= { rate: b.rate, net: 0, vat: 0, gross: 0 });
      x.net += b.net; x.vat += b.vat; x.gross += b.gross;
    }
    const m = (byMethod[r.method] ||= { method: r.method, count: 0, amount: 0, tips: 0 });
    m.count++; m.amount += r.amount; m.tips += r.tip || 0;
    const h = new Date(r.at).getHours();
    hourly[h] = (hourly[h] || 0) + r.amount;
    const p = (perStaff[r.staff] ||= { staff: r.staff, receipts: 0, amount: 0, tips: 0 });
    p.receipts++; p.amount += r.amount; p.tips += r.tip || 0;
  }
  const orders = Object.values(state.orders).filter((o) => o.status === 'closed');
  const covers = orders.reduce((a, o) => a + (o.covers || 0), 0);
  const items = {};
  for (const o of orders) for (const l of o.lines) if (l.status !== 'void') {
    const x = (items[l.itemId] ||= { name: l.name, qty: 0, amount: 0 });
    x.qty += l.qty; x.amount += l.qty * l.unit;
  }
  const voidAmount = state.voids.reduce((a, v) => a + v.amount, 0);
  const seqs = receipts.map((r) => r.no).sort();
  return {
    day: state.day.no, openedAt: state.day.openedAt, receipts: receipts.length,
    firstReceipt: seqs[0] || null, lastReceipt: seqs[seqs.length - 1] || null,
    gross, tips, byRate: Object.values(byRate).sort((a, b) => a.rate - b.rate),
    byMethod: Object.values(byMethod), orders: orders.length, covers,
    avgPerCover: covers ? Math.round(gross / covers) : 0, avgPerOrder: orders.length ? Math.round(gross / orders.length) : 0,
    voids: { count: state.voids.length, amount: voidAmount }, hourly,
    topItems: Object.values(items).sort((a, b) => b.amount - a.amount).slice(0, 10),
    perStaff: Object.values(perStaff), drawers: state.drawerLog, shifts: state.clockLog,
    chainProblems: verifyChain(receipts),
  };
}
