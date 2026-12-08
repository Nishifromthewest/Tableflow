// core.js: TableFlow domain logic. Pure functions only, no DOM, no I/O.
// Runs in the browser (POS, KDS) and in Node (sync server, tests).
//
// Model: event sourcing. Every change is an event {id, type, at, device, staff, ...payload}.
// State = reduce(initialState(config), events). The same reducer runs on every device and on
// the server, so all screens agree once they have the same events.
//
// Money is always integer cents. Menu prices INCLUDE VAT (Belgian consumer prices).

export const VERSION = '0.7.0';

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

// ---------- menu: allergens ----------
// The 14 allergens that EU Regulation 1169/2011 (Annex II) requires restaurants to declare.
export const ALLERGENS = {
  gluten: 'Gluten', crustaceans: 'Crustaceans', egg: 'Eggs', fish: 'Fish', peanuts: 'Peanuts',
  soy: 'Soy', milk: 'Milk', nuts: 'Tree nuts', celery: 'Celery', mustard: 'Mustard',
  sesame: 'Sesame', sulphites: 'Sulphites', lupin: 'Lupin', molluscs: 'Molluscs',
};

// ---------- cash rounding ----------
// Belgium (since 1 Dec 2019): a cash total is rounded to the nearest 5 cents
// (x1, x2 -> x0; x3, x4, x6, x7 -> x5; x8, x9 -> next x0). Card payments are not rounded.
// VAT stays on the unrounded amount; the difference is recorded separately on the receipt.
export const roundCash = (cents, step = 5) => (step > 1 ? Math.round(cents / step) * step : cents);

// ---------- roles and permissions ----------
export const ROLES = ['server', 'manager', 'admin', 'kitchen'];
const KITCHEN_EVENTS = new Set(['ticket.bump', 'ticket.recall', 'item.soldout', 'stock.count', 'clock.in', 'clock.out', 'break.start', 'break.end']);
const MANAGER_EVENTS = new Set(['day.close', 'payment.refund', 'service.end', 'rejected.resolve', 'stock.item']);
// Kitchen-screen pilot next to a certified till: TableFlow must not register money or hours.
const MONEY_EVENTS = new Set(['payment.add', 'payment.refund', 'drawer.open', 'drawer.close', 'day.close', 'clock.in', 'clock.out', 'break.start', 'break.end']);
export const kdsOnly = (config) => config.pilotMode === 'kds-only';

// Which events the server only accepts with a PIN check done on the server (a staff session).
// 'staff': the person in e.staff must have signed in with their PIN. 'manager': the person who did
// it or who approved it must be a manager with a valid session.
export function sessionNeeded(config, state, e) {
  switch (e.type) {
    case 'day.close': case 'payment.refund': case 'service.end': case 'rejected.resolve': case 'stock.item': return 'manager';
    case 'line.void': {
      const l = state.orders[e.orderId]?.lines.find((x) => x.lineId === e.lineId);
      return l && l.status !== 'pending' ? 'manager' : null;
    }
    case 'clock.in': case 'clock.out': case 'break.start': case 'break.end':
    case 'drawer.open': case 'drawer.close': case 'order.cancel':
    case 'payment.add': return 'staff'; // money is booked on the name of a person who signed in with their PIN
    default: return null;
  }
}
const staffById = (config, id) => (config.staff || []).find((x) => x.id === id) || null;
const isMgr = (st) => !!st && (st.role === 'manager' || st.role === 'admin');
// True when the person who did the event, or the person who approved it with a PIN, is a manager.
export const managerOnEvent = (config, e) => isMgr(staffById(config, e.staff)) || isMgr(staffById(config, e.approvedBy));

// Runs before every handler, on every device and on the server, so a tablet cannot skip it.
function authorize(s, e, c) {
  if (e.type === 'online.order') { if (e.staff !== ONLINE_STAFF) throw new Error('Online orders come from an integration only'); return; }
  if (e.staff === ONLINE_STAFF) throw new Error('The online integration can only send orders');
  if (!c.staff?.length) return; // no staff list configured: nothing to check against
  const by = staffById(c, e.staff);
  if (!by) throw new Error('Unknown staff member');
  if (e.approvedBy != null && !staffById(c, e.approvedBy)) throw new Error('Unknown approver');
  if (by.role === 'kitchen' && !KITCHEN_EVENTS.has(e.type)) throw new Error('Kitchen staff cannot do this');
  if (MANAGER_EVENTS.has(e.type) && !managerOnEvent(c, e)) throw new Error('Needs a manager');
  if (kdsOnly(c) && MONEY_EVENTS.has(e.type)) throw new Error('Kitchen-screen pilot: payments, cash and hours stay on the main till');
  if (!kdsOnly(c) && (e.type === 'order.close' || e.type === 'service.end')) throw new Error('Only in the kitchen-screen pilot');
}

// ---------- validation ----------
const ID_RE = /^[A-Za-z0-9._:-]{1,80}$/;
const DEV_RE = /^[A-Za-z0-9_-]{1,32}$/;
const isCents = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;

// Shape check for an incoming event (the server runs this before the reducer).
export function validateEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'Malformed event';
  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) return 'Bad event id';
  if (typeof e.type !== 'string' || !H[e.type]) return 'Unknown event type';
  if (typeof e.at !== 'string' || !Number.isFinite(Date.parse(e.at))) return 'Bad event time';
  if (typeof e.device !== 'string' || !DEV_RE.test(e.device)) return 'Bad device name';
  if (e.staff != null && typeof e.staff !== 'string') return 'Bad staff id';
  return null;
}

// Check a restaurant config before a server or tablet uses it. Returns a list of problems.
export function validateConfig(c) {
  const p = [];
  if (!c || typeof c !== 'object') return ['Config is not an object'];
  if (!c.location?.id || !/^[a-z0-9-]{1,40}$/.test(c.location.id)) p.push('location.id must be lowercase letters, digits or -');
  if (c.fiscalMode !== 'training' && c.fiscalMode !== 'certified') p.push('fiscalMode must be training or certified');
  const classes = new Set();
  for (const t of ['dinein', 'takeaway']) {
    for (const [k, r] of Object.entries(c.vat?.[t] || {})) {
      if (typeof r !== 'number' || r < 0 || r > 50) p.push(`vat.${t}.${k} is not a rate`);
      classes.add(k);
    }
  }
  if (!c.vat?.dinein) p.push('vat.dinein is missing');
  const stations = new Set(Object.keys(c.stations || {}));
  const ids = new Set(); const pins = new Set();
  for (const st of c.staff || []) {
    if (!st.id || ids.has(st.id)) p.push(`staff ${st.id}: missing or duplicate id`);
    if (st.id === 'online') p.push('staff online: this id is reserved for online orders');
    ids.add(st.id);
    if (!ROLES.includes(st.role)) p.push(`staff ${st.id}: unknown role ${st.role}`);
    if (st.pinHash != null) {
      if (!/^[0-9a-f]{64}$/.test(st.pinHash)) p.push(`staff ${st.id}: pinHash must be a sha256 hex string`);
      else if (pins.has(st.pinHash)) p.push(`staff ${st.id}: PIN is used twice`);
      pins.add(st.pinHash);
    } else if (!/^\d{4,8}$/.test(String(st.pin || ''))) p.push(`staff ${st.id}: PIN must be 4 to 8 digits`);
    else if (pins.has(pinHash(c, st.pin))) p.push(`staff ${st.id}: PIN is used twice`);
    else pins.add(pinHash(c, st.pin));
  }
  const tids = new Set();
  for (const t of c.tables || []) {
    if (tids.has(t.id)) p.push(`table ${t.id}: duplicate`);
    tids.add(t.id);
    if (!c.zones?.[t.zone]) p.push(`table ${t.id}: unknown zone ${t.zone}`);
  }
  const groups = c.menu?.modifierGroups || {};
  for (const [gid, g] of Object.entries(groups)) {
    if ((g.min || 0) > (g.max ?? Infinity)) p.push(`group ${gid}: min is above max`);
    for (const o of g.options || []) {
      if (!Number.isInteger(o.price || 0)) p.push(`group ${gid} option ${o.id}: price must be in cents`);
      for (const sg of o.groups || []) if (!groups[sg]) p.push(`group ${gid} option ${o.id}: unknown group ${sg}`);
    }
  }
  const cats = new Set((c.menu?.categories || []).map((x) => x.id));
  const iids = new Set();
  for (const it of c.menu?.items || []) {
    if (!it.id || iids.has(it.id)) p.push(`item ${it.id}: missing or duplicate id`);
    iids.add(it.id);
    if (!isCents(it.price)) p.push(`item ${it.id}: price must be whole cents`);
    if (!classes.has(it.vat)) p.push(`item ${it.id}: unknown VAT class ${it.vat}`);
    if (it.course != null && !(Number.isInteger(it.course) && (!c.courses || String(it.course) in c.courses))) p.push(`item ${it.id}: unknown course ${it.course}`);
    if (it.hidden != null && typeof it.hidden !== 'boolean') p.push(`item ${it.id}: hidden must be true or false`);
    if (it.allergens != null && !Array.isArray(it.allergens)) p.push(`item ${it.id}: allergens must be a list`);
    if (it.station && !stations.has(it.station)) p.push(`item ${it.id}: unknown station ${it.station}`);
    if (cats.size && !cats.has(it.cat)) p.push(`item ${it.id}: unknown category ${it.cat}`);
    for (const g of it.groups || []) if (!groups[g]) p.push(`item ${it.id}: unknown group ${g}`);
    for (const a of it.allergens || []) if (!ALLERGENS[a]) p.push(`item ${it.id}: unknown allergen ${a}`);
  }
  if (c.cashRounding != null && ![1, 5, 10].includes(c.cashRounding)) p.push('cashRounding must be 1, 5 or 10');
  if (c.pilotMode != null && !['full', 'kds-only'].includes(c.pilotMode)) p.push('pilotMode must be full or kds-only');
  if (c.requireDeviceTokens != null && typeof c.requireDeviceTokens !== 'boolean') p.push('requireDeviceTokens must be true or false');
  if (c.offlineLogin != null && typeof c.offlineLogin !== 'boolean') p.push('offlineLogin must be true or false');
  if (!(c.staff || []).some((st) => st.id === 'kitchen')) p.push('staff needs an id "kitchen" (used by kitchen screens without a login)');
  return p;
}

// PINs are stored and compared as a hash bound to the location (never in plain text on tablets).
export const pinHash = (config, pin) => sha256(`tf-pin:${config.location?.id || ''}:${pin}`);

// The config without secrets, as tablets receive it from the server.
export function publicConfig(config) {
  const lens = new Set();
  const staff = (config.staff || []).map((st) => { if (st.pin) lens.add(String(st.pin).length); return { id: st.id, name: st.name, role: st.role }; });
  const pinLengths = lens.size ? [...lens].sort((a, b) => a - b) : [4];
  return { ...config, staff, pinLengths, configVersion: configVersion(config) };
}

// Hour of day in the restaurant's time zone (the same on every device, whatever its clock settings).
const hourFmt = {};
export function hourOf(at, tz = 'Europe/Brussels') {
  const f = (hourFmt[tz] ||= new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }));
  return Number(f.format(new Date(at)));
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
export function buildLine(config, item, { lineId, qty = 1, sel = [], seat = 0, course, note = '' }, { noForcedChoices = false } = {}) {
  const errs = noForcedChoices && !sel.length ? [] : validateMods(config.menu, item.groups || [], sel);
  if (errs.length) throw new Error(errs.join('; '));
  const line = {
    lineId, itemId: item.id, name: item.name, qty,
    unit: item.price + modsPrice(config.menu, sel),
    mods: modsLabel(config.menu, sel), sel,
    vatClass: item.vat, station: item.station || 'kitchen',
    course: course ?? item.course ?? 1, seat, note,
  };
  if (item.allergens?.length) line.allergens = [...item.allergens];
  return line;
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
    stock: {},           // stock item id -> {name, unit, supplier, min, qty, countedAt, countedBy, hidden}; never cleared
    serviceLog: [],      // one summary per closed service or day (last 120), for the manager dashboard
    onlineSeen: [],      // online order ids already taken in (last 2000), so a resend is not cooked twice
    receipts: [],        // receipts of the current business day
    chain: {},           // device -> {seq, hash}  (receipt numbering + hash chain, never reset)
    clock: {},           // staffId -> {in, breakStart, breakMs}
    clockLog: [],        // finished shifts of the current day
    drawers: {},         // device -> {float, openedAt, by}
    drawerLog: [],       // closed drawers of the current day
    voids: [],           // voided lines of the current day
    refunds: [],         // refunds of the current day
    rejectedPayments: [],// payments a device took that were not accepted (today): staff must sort these out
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
  // Cash rounding applies to the amount the guest pays in cash when it settles the bill.
  const rounding = method === 'cash' && amt === t.due ? roundCash(amt, config.cashRounding || 1) - amt : 0;
  const toPay = amt + rounding + tip;
  if (method === 'cash' && tendered && tendered < toPay) throw new Error('Cash given is less than the amount');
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
  if (rounding) receipt.rounding = rounding;
  receipt.hash = sha256(ch.hash + '|' + JSON.stringify({ ...receipt, prevHash: undefined }));
  return { paymentId, orderId, method, amount: amt, tip, tendered, change: method === 'cash' && tendered ? tendered - toPay : 0, rounding, alloc, pick: pick || null, receipt };
}

// Build a refund for a receipt of today. Refunds are new negative receipts in the same chain:
// the original receipt is never changed. VAT is reversed per rate in proportion to what is left.
export function prepareRefund(config, state, { receiptNo, amount, device, at, refundId, staff, approvedBy, method, reason }) {
  const orig = state.receipts.find((r) => r.no === receiptNo && r.kind !== 'refund');
  if (!orig) throw new Error('Receipt not found in today\'s receipts');
  const left = refundableByRate(state, orig);
  const max = Object.values(left).reduce((a, b) => a + b, 0);
  const amt = amount ?? max;
  if (!Number.isInteger(amt) || amt <= 0) throw new Error('Nothing to refund');
  if (amt > max) throw new Error('More than what is left to refund on this receipt');
  const alloc = amt === max ? left : allocate(amt, left);
  const ch = state.chain[device] || { seq: 0, hash: '0'.repeat(64) };
  const seq = ch.seq + 1;
  const byRate = Object.entries(alloc).map(([r, g]) => {
    const x = splitVat(g, Number(r));
    return { rate: Number(r), net: -x.net, vat: -x.vat, gross: -x.gross };
  }).sort((a, b) => a.rate - b.rate);
  const receipt = {
    no: `${device}-${String(seq).padStart(6, '0')}`, seq, device, at, orderId: orig.orderId,
    table: orig.table, type: orig.type, staff, method: method || orig.method, amount: -amt, tip: 0,
    byRate, lines: [], kind: 'refund', refundOf: orig.no, reason, approvedBy: approvedBy || null, prevHash: ch.hash,
  };
  receipt.hash = sha256(ch.hash + '|' + JSON.stringify({ ...receipt, prevHash: undefined }));
  return { refundId, receiptNo, amount: amt, alloc, method: receipt.method, reason, approvedBy: approvedBy || null, receipt };
}

// What is still refundable on a receipt, per VAT rate (cents).
export function refundableByRate(state, orig) {
  const left = {};
  for (const b of orig.byRate) left[b.rate] = (left[b.rate] || 0) + b.gross;
  for (const f of state.refunds || []) if (f.receiptNo === orig.no) for (const [r, g] of Object.entries(f.alloc)) left[r] -= g;
  for (const r of Object.keys(left)) if (left[r] <= 0) delete left[r];
  return left;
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

H['order.covers'] = (s, e) => {
  if (!Number.isInteger(e.covers) || e.covers < 0 || e.covers > 500) throw new Error('Bad number of guests');
  openOrder(s, e.orderId).covers = e.covers;
};

H['lines.add'] = (s, e, c) => {
  const o = openOrder(s, e.orderId);
  if (!Array.isArray(e.lines) || !e.lines.length || e.lines.length > 200) throw new Error('Bad line');
  for (const l of e.lines) {
    if (!l || typeof l !== 'object') throw new Error('Bad line');
    if (o.lines.some((x) => x.lineId === l.lineId)) continue;
    if (!Number.isInteger(l.qty) || l.qty <= 0 || l.qty > 999 || !isCents(l.unit)) throw new Error('Bad line');
    if (typeof l.lineId !== 'string' || !ID_RE.test(l.lineId)) throw new Error('Bad line id');
    // The line is rebuilt from the menu: price, name, VAT class and station never come from the tablet.
    const item = (c.menu?.items || []).find((i) => i.id === l.itemId);
    if (!item) throw new Error('Unknown menu item');
    if (item.hidden) throw new Error(`${item.name} is not on the menu right now`);
    if (s.soldOut[item.id]) throw new Error(`${item.name} is sold out`);
    if (l.course != null && !(Number.isInteger(l.course) && (c.courses ? String(l.course) in c.courses : l.course >= 0 && l.course <= 9))) throw new Error('Unknown course');
    if (l.seat != null && !(Number.isInteger(l.seat) && l.seat >= 0 && l.seat <= 99)) throw new Error('Bad seat');
    if (l.note != null && (typeof l.note !== 'string' || l.note.length > 200)) throw new Error('Note is too long');
    const ref = buildLine(c, item, { lineId: l.lineId, qty: l.qty, sel: Array.isArray(l.sel) ? l.sel : [], seat: l.seat || 0, course: l.course ?? undefined, note: l.note || '' });
    if (ref.unit !== l.unit || ref.name !== l.name || ref.vatClass !== l.vatClass || ref.station !== l.station) throw new Error(`${item.name}: price or details do not match the menu`);
    vatRate(c, o.type, ref.vatClass); // throws if unknown
    o.lines.push({ ...ref, status: 'pending', paidQty: 0, addedAt: e.at, by: e.staff });
  }
};

H['line.update'] = (s, e, c) => {
  const o = openOrder(s, e.orderId);
  const l = o.lines.find((x) => x.lineId === e.lineId);
  if (!l) throw new Error('Unknown line');
  if (l.status !== 'pending') throw new Error('Line already sent: void it instead');
  if (e.qty !== undefined) {
    if (e.qty <= 0) { o.lines = o.lines.filter((x) => x !== l); return; }
    l.qty = e.qty;
  }
  if (e.qty !== undefined && (!Number.isInteger(e.qty) || e.qty > 999)) throw new Error('Bad quantity');
  if (e.seat !== undefined) { if (!(Number.isInteger(e.seat) && e.seat >= 0 && e.seat <= 99)) throw new Error('Bad seat'); l.seat = e.seat; }
  if (e.course !== undefined) { if (!Number.isInteger(e.course) || (c.courses && !(String(e.course) in c.courses))) throw new Error('Unknown course'); l.course = e.course; }
  if (e.note !== undefined) { if (typeof e.note !== 'string' || e.note.length > 200) throw new Error('Note is too long'); l.note = e.note; }
};

H['line.void'] = (s, e, c) => {
  const o = openOrder(s, e.orderId);
  const l = o.lines.find((x) => x.lineId === e.lineId);
  if (!l) throw new Error('Unknown line');
  if (l.status === 'void') return;
  if (l.paidQty > 0) throw new Error('Line already paid');
  if (!e.reason) throw new Error('A reason is needed to void');
  if (l.status === 'pending') { o.lines = o.lines.filter((x) => x !== l); return; }
  if (c.staff?.length && !managerOnEvent(c, e)) throw new Error('Voiding a sent item needs a manager');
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
      server: o.server, lines: lines.map((l) => ({ lineId: l.lineId, qty: l.qty, name: l.name, mods: l.mods, note: l.note, seat: l.seat, ...(l.allergens ? { allergens: l.allergens } : {}) })),
      times: {},
    };
  }
};

// ---------- online orders (website, delivery platforms) ----------
// An order placed online comes in as ONE event: it opens a takeaway order, rebuilds every line from
// this restaurant's menu (the website's prices are kept only to compare), and sends it to the kitchen
// at once. Only the server makes this event, from an integration key (see server/app.js); tablets
// cannot. No phone, e-mail or address is stored: the website keeps those.
export const ONLINE_STAFF = 'online';
export const ONLINE_SOURCES = ['web', 'app', 'platform'];
const EXT_ID_RE = /^[A-Za-z0-9._:-]{1,60}$/;
export const onlineOrderId = (source, externalId) => `${source}:${externalId}`;
H['online.order'] = (s, e, c) => {
  if (e.staff !== ONLINE_STAFF) throw new Error('Online orders come from an integration only');
  if (!ONLINE_SOURCES.includes(e.source)) throw new Error('Unknown order source');
  if (typeof e.externalId !== 'string' || !EXT_ID_RE.test(e.externalId)) throw new Error('Bad external order id');
  if (e.orderId !== onlineOrderId(e.source, e.externalId)) throw new Error('Bad order id');
  s.onlineSeen ||= [];
  if (s.orders[e.orderId] || s.onlineSeen.includes(e.orderId)) return; // the same order sent twice: keep the first one
  if (e.fulfil !== 'takeaway' && e.fulfil !== 'delivery') throw new Error('Order type must be takeaway or delivery');
  if (!Array.isArray(e.lines) || !e.lines.length || e.lines.length > 100) throw new Error('Bad lines');
  const name = typeof e.name === 'string' ? e.name.trim().slice(0, 40) : '';
  const note = typeof e.note === 'string' ? e.note.slice(0, 500) : '';
  if (e.readyAt != null && !Number.isFinite(Date.parse(e.readyAt))) throw new Error('Bad ready time');
  const o = {
    id: e.orderId, tableId: null, type: 'takeaway', name: name || 'Online', covers: 0, server: ONLINE_STAFF, openedAt: e.at,
    lines: [], payments: [], status: 'open',
    online: { source: e.source, externalId: e.externalId, fulfil: e.fulfil, readyAt: e.readyAt || null, note, extTotal: isCents(e.extTotal) ? e.extTotal : null, warnings: [] },
  };
  e.lines.forEach((l, i) => {
    if (!l || typeof l !== 'object') throw new Error('Bad line');
    if (!Number.isInteger(l.qty) || l.qty <= 0 || l.qty > 50) throw new Error('Bad quantity');
    const item = (c.menu?.items || []).find((x) => x.id === l.itemId);
    if (!item) throw new Error(`Unknown menu item: ${String(l.itemId).slice(0, 60)}`);
    // The guest already ordered and the website did not know: the kitchen sees it, nothing is refused.
    if (item.hidden) o.online.warnings.push(`${item.name} is hidden on the menu`);
    if (s.soldOut[item.id]) o.online.warnings.push(`${item.name} is sold out`);
    // The website does not ask TableFlow's choices (noodles, doneness...): the kitchen sees what is missing.
    const missing = validateMods(c.menu, item.groups || [], []);
    if (missing.length) o.online.warnings.push(`${item.name}: ${missing.join('; ')} (not asked online)`);
    const ref = buildLine(c, item, { lineId: `${e.orderId}.${i + 1}`, qty: l.qty, sel: [], seat: 0, course: 1, note: typeof l.note === 'string' ? l.note.slice(0, 200) : '' }, { noForcedChoices: true });
    vatRate(c, 'takeaway', ref.vatClass);
    o.lines.push({ ...ref, status: 'pending', paidQty: 0, addedAt: e.at, by: ONLINE_STAFF });
  });
  const total = o.lines.reduce((a, l) => a + l.unit * l.qty, 0);
  // Money, not the kitchen's business: kept on the order for the till, not printed on the ticket.
  if (o.online.extTotal != null && o.online.extTotal !== total) o.online.priceDiff = { website: o.online.extTotal, menu: total };
  s.orders[o.id] = o;
  s.onlineSeen = [...s.onlineSeen.slice(-1999), o.id]; // kept after end of service, so a late resend is not cooked twice
  if (!s.day.openedAt) s.day.openedAt = e.at;
  H['order.send'](s, { id: e.id, orderId: o.id, at: e.at, fire: 9 });
  for (const t of Object.values(s.tickets)) {
    if (t.orderId !== o.id) continue;
    t.online = { source: e.source, fulfil: e.fulfil, readyAt: o.online.readyAt, note, warnings: o.online.warnings };
    t.label = `${e.source === 'web' ? 'Web' : 'Online'} · ${o.name}`;
  }
};

// What the website should show the guest: accepted once the kitchen starts, ready when every ticket
// is ready, done when the order is closed, cancelled when it was cancelled. null = still new.
export function onlineStatus(state, orderId) {
  const o = state.orders[orderId];
  if (!o) return null;
  if (o.status === 'cancelled') return 'cancelled';
  if (o.status !== 'open') return 'done';
  const ks = Object.values(state.tickets).filter((k) => k.orderId === orderId);
  if (ks.length && ks.every((k) => k.status === 'ready' || k.status === 'served')) return 'ready';
  if (ks.some((k) => k.status !== 'new')) return 'accepted';
  return null;
}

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
  if (!r || typeof r !== 'object' || r.device !== e.device) throw new Error('Receipt does not belong to this device');
  if (!['cash', 'card', 'qr'].includes(e.method)) throw new Error('Unknown payment method');
  // The receipt is built on the device: check it matches the payment before it counts in the Z-report.
  if (!Number.isInteger(e.amount) || e.amount <= 0) throw new Error('Payment amount must be a positive number of cents');
  if (!Number.isInteger(e.tip || 0) || (e.tip || 0) < 0) throw new Error('Tip must be zero or more');
  if (r.amount !== e.amount || r.orderId !== o.id || (r.tip || 0) !== (e.tip || 0) || r.method !== e.method || (r.rounding || 0) !== (e.rounding || 0)) throw new Error('Receipt does not match the payment');
  if (Math.abs(e.rounding || 0) > 4 || (e.rounding && e.method !== 'cash')) throw new Error('Bad rounding');
  if (!Array.isArray(r.byRate) || r.byRate.reduce((a, b) => a + b.gross, 0) !== r.amount) throw new Error('Receipt VAT lines do not add up');
  if (sha256(r.prevHash + '|' + JSON.stringify({ ...r, hash: undefined, prevHash: undefined })) !== r.hash) throw new Error('Receipt hash is wrong');
  const t = orderTotals(c, o);
  if (e.amount > t.due) throw new Error('Payment is more than what is due');
  if (o.lines.some((l) => l.status === 'pending')) throw new Error('Send or remove unsent items first');
  // The VAT split must match the receipt and what is still unpaid per rate.
  const left = unpaidByRate(c, o);
  const alloc = e.alloc || {};
  if (Object.values(alloc).reduce((a, g) => a + g, 0) !== e.amount) throw new Error('Payment VAT split does not add up');
  for (const [rate, g] of Object.entries(alloc)) if (!Number.isInteger(g) || g < 0 || g > (left[rate] || 0)) throw new Error('Payment VAT split is more than what is due at that rate');
  for (const b of r.byRate) if (alloc[b.rate] !== b.gross) throw new Error('Receipt VAT lines do not match the payment');
  if (e.pick && itemsAmount(c, o, e.pick).amount !== e.amount) throw new Error('Paid items do not match the amount');
  if (e.pick) {
    for (const [id, q] of Object.entries(e.pick)) {
      const l = o.lines.find((x) => x.lineId === id);
      if (l) l.paidQty = Math.min(l.qty, (l.paidQty || 0) + q);
    }
  }
  const rec = chainReceipt(s, r);
  o.payments.push({ paymentId: e.paymentId, method: e.method, amount: e.amount, tip: e.tip || 0, tendered: e.tendered || 0, change: e.change || 0, rounding: e.rounding || 0, alloc: e.alloc, pick: e.pick || null, at: e.at, by: e.staff, receiptNo: rec.no });
  if (t.due - e.amount <= 0) closeOrder(s, o, e.at);
};

H['payment.refund'] = (s, e) => {
  if ((s.refunds || []).some((f) => f.refundId === e.refundId)) return;
  if (!e.reason || typeof e.reason !== 'string') throw new Error('A reason is needed for a refund');
  if (!['cash', 'card', 'qr'].includes(e.method)) throw new Error('Unknown payment method');
  const orig = s.receipts.find((r) => r.no === e.receiptNo && r.kind !== 'refund');
  if (!orig) throw new Error('Receipt not found in today\'s receipts');
  const left = refundableByRate(s, orig);
  if (!Number.isInteger(e.amount) || e.amount <= 0) throw new Error('Bad amount');
  let sum = 0;
  for (const [r, g] of Object.entries(e.alloc || {})) {
    if (!Number.isInteger(g) || g < 0 || g > (left[r] || 0)) throw new Error('More than what is left to refund on this receipt');
    sum += g;
  }
  if (sum !== e.amount) throw new Error('Refund split does not add up');
  const r = e.receipt;
  if (!r || r.kind !== 'refund' || r.device !== e.device || r.amount !== -e.amount || r.refundOf !== orig.no || r.method !== e.method) throw new Error('Receipt does not match the refund');
  for (const b of r.byRate || []) if (-b.gross !== e.alloc[b.rate]) throw new Error('Receipt VAT lines do not match the refund');
  if ((r.byRate || []).reduce((a, b) => a + b.gross, 0) !== r.amount) throw new Error('Receipt VAT lines do not add up');
  if (sha256(r.prevHash + '|' + JSON.stringify({ ...r, hash: undefined, prevHash: undefined })) !== r.hash) throw new Error('Receipt hash is wrong');
  const rec = chainReceipt(s, r);
  (s.refunds ||= []).push({ refundId: e.refundId, receiptNo: orig.no, orderId: orig.orderId, amount: e.amount, alloc: e.alloc, method: e.method, reason: e.reason, by: e.staff, approvedBy: e.approvedBy || null, at: e.at, refundNo: rec.no });
  const o = s.orders[orig.orderId];
  if (o) o.refunded = (o.refunded || 0) + e.amount;
};

// Put an accepted receipt on the device's chain. Normally the device already numbered it right.
// When an earlier receipt from the same device was rejected (e.g. two tablets paid the same bill
// while offline), the device's numbers are one ahead: the receipt is renumbered here, the same way
// on every device, so one rejected payment never blocks the ones after it. The number the device
// printed is kept in renumberedFrom.
function chainReceipt(s, r) {
  const ch = s.chain[r.device] || { seq: 0, hash: '0'.repeat(64) };
  let rec = r;
  if (r.seq !== ch.seq + 1 || r.prevHash !== ch.hash) {
    const seq = ch.seq + 1;
    rec = { ...r, seq, no: `${r.device}-${String(seq).padStart(6, '0')}`, prevHash: ch.hash, renumberedFrom: r.no };
    delete rec.hash;
    rec.hash = sha256(ch.hash + '|' + JSON.stringify({ ...rec, prevHash: undefined }));
  }
  s.chain[r.device] = { seq: rec.seq, hash: rec.hash };
  s.receipts.push(rec);
  return rec;
}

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

// Kitchen-screen pilot: the bill was settled on the main (certified) till. Frees the table.
H['order.close'] = (s, e) => {
  const o = openOrder(s, e.orderId);
  if (o.lines.some((l) => l.status === 'pending')) throw new Error('Send or remove unsent items first');
  closeOrder(s, o, e.at);
  o.settledElsewhere = true;
};

// Kitchen-screen pilot: end of service. Clears tickets and finished orders. No Z-report: the
// certified till makes the legal one.
H['service.end'] = (s, e, c) => {
  const open = Object.values(s.orders).filter((o) => o.status === 'open');
  if (open.length) throw new Error(`${open.length} open order(s): close them first`);
  // The website still needs to hear how each online order ended (closed at the till or cancelled).
  s.onlineEnded = Object.fromEntries(Object.values(s.orders).filter((o) => o.online).map((o) => [o.id, o.status === 'cancelled' ? 'cancelled' : 'done']));
  s.serviceLog = [...(s.serviceLog || []).slice(-119), serviceSummary(c, s, e.at, 'service')];
  s.orders = {}; s.tickets = {}; s.voids = [];
  for (const t of Object.values(s.tables)) { t.orderId = null; t.reserved = false; }
  s.lastServiceEnd = e.at;
};

// A manager confirms that a rejected payment was sorted out (refunded, or charged again).
H['rejected.resolve'] = (s, e) => {
  const x = (s.rejectedPayments || []).find((r) => r.id === e.rejectedId);
  if (!x) throw new Error('Unknown rejected payment');
  if (!e.note || typeof e.note !== 'string') throw new Error('Say how it was sorted out');
  x.resolved = { at: e.at, by: e.approvedBy || e.staff, note: e.note.slice(0, 200) };
};

// ---------- stock (simple counts, no recipes) ----------
// A manager keeps the list (name, unit, supplier, minimum). Anyone, the kitchen too, counts.
// "Low" = counted at or below the minimum; "out" = counted 0. The daily stock mail reads this.
const STOCK_ID = /^[a-z0-9-]{1,40}$/;
const qtyOk = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e6;
H['stock.item'] = (s, e) => {
  s.stock ||= {};
  const x = e.item || {};
  if (typeof x.id !== 'string' || !STOCK_ID.test(x.id)) throw new Error('Bad stock item id');
  const cur = s.stock[x.id];
  const name = x.name ?? cur?.name;
  if (typeof name !== 'string' || !name.trim() || name.length > 60) throw new Error('Stock item needs a name');
  const min = x.min ?? cur?.min ?? 0;
  if (!qtyOk(min)) throw new Error('Minimum must be 0 or more');
  const unit = String(x.unit ?? cur?.unit ?? '').slice(0, 12);
  const supplier = String(x.supplier ?? cur?.supplier ?? '').slice(0, 60);
  const group = String(x.group ?? cur?.group ?? '').slice(0, 30); // where it is kept or counted (Vis, Drank...), for the count list
  s.stock[x.id] = { id: x.id, name: name.trim(), unit, supplier, group, min, qty: cur?.qty ?? null, countedAt: cur?.countedAt ?? null, countedBy: cur?.countedBy ?? null, hidden: x.hidden ?? cur?.hidden ?? false };
};
H['stock.count'] = (s, e) => {
  const it = s.stock?.[e.itemId];
  if (!it || it.hidden) throw new Error('Unknown stock item');
  if (!qtyOk(e.qty)) throw new Error('Count must be 0 or more');
  it.qty = Math.round(e.qty * 100) / 100; it.countedAt = e.at; it.countedBy = e.staff;
};
// What to order: out, low, and items not counted for `staleDays`. Grouped by supplier.
export function stockReport(state, nowIso, staleDays = 3) {
  const now = Date.parse(nowIso);
  const items = Object.values(state.stock || {}).filter((x) => !x.hidden);
  const status = (x) => (x.qty == null ? 'uncounted' : x.qty <= 0 ? 'out' : x.qty <= x.min ? 'low' : 'ok');
  const rows = items.map((x) => ({ ...x, status: status(x), stale: !x.countedAt || now - Date.parse(x.countedAt) > staleDays * 86400e3 }));
  const bySupplier = {};
  for (const r of rows.filter((x) => x.status === 'out' || x.status === 'low')) (bySupplier[r.supplier || 'No supplier'] ||= []).push(r);
  for (const list of Object.values(bySupplier)) list.sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'out' ? -1 : 1));
  return { out: rows.filter((x) => x.status === 'out').length, low: rows.filter((x) => x.status === 'low').length, stale: rows.filter((x) => x.stale).map((x) => x.name), bySupplier, items: rows.sort((a, b) => a.name.localeCompare(b.name)) };
}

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
  if (!isCents(e.float)) throw new Error('Bad float amount');
  s.drawers[e.device] = { float: e.float, openedAt: e.at, by: e.staff };
};
H['drawer.close'] = (s, e) => {
  const d = s.drawers[e.device]; if (!d) throw new Error('Drawer not open');
  if (!isCents(e.counted)) throw new Error('Bad counted amount');
  const cash = cashTaken(s, e.device, d.openedAt);
  const expected = d.float + cash;
  s.drawerLog.push({ device: e.device, float: d.float, openedAt: d.openedAt, closedAt: e.at, cashSales: cash, expected, counted: e.counted, variance: e.counted - expected, by: e.staff });
  delete s.drawers[e.device];
};

export function cashTaken(s, device, since) {
  let c = 0;
  for (const r of s.receipts) if (r.device === device && r.method === 'cash' && r.at >= since) c += r.amount + (r.tip || 0) + (r.rounding || 0);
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
  s.onlineEnded = Object.fromEntries(Object.values(s.orders).filter((o) => o.online).map((o) => [o.id, o.status === 'cancelled' ? 'cancelled' : 'done']));
  s.serviceLog = [...(s.serviceLog || []).slice(-119), serviceSummary(c, s, e.at, 'day')];
  s.orders = {}; s.tickets = {}; s.receipts = []; s.voids = []; s.refunds = []; s.rejectedPayments = []; s.clockLog = []; s.drawerLog = [];
  for (const t of Object.values(s.tables)) { t.orderId = null; t.reserved = false; }
};

export function apply(config, state, event) {
  const h = H[event.type];
  if (!h) return state;
  const next = clone(state);
  try {
    authorize(next, event, config);
    h(next, event, config);
    return next;
  } catch (err) {
    // keep the old state, remember why the event was rejected
    const out = { ...state, errors: [...(state.errors || []).slice(-49), { id: event.id, type: event.type, msg: err.message }] };
    // A rejected payment means money was taken that the report does not show: keep it for the day.
    if (event.type === 'payment.add' || event.type === 'payment.refund') {
      out.rejectedPayments = [...(state.rejectedPayments || []), { id: event.id, type: event.type, at: event.at, device: event.device, staff: event.staff,
        orderId: event.orderId || null, receiptNo: event.receipt?.no || event.receiptNo || null, method: event.method || null,
        amount: Number.isInteger(event.amount) ? event.amount : null, tip: Number.isInteger(event.tip) ? event.tip : 0, msg: err.message }];
    }
    return out;
  }
}

// Same as apply but throws (used by the POS before emitting, so staff see the error).
export function check(config, state, event) {
  const h = H[event.type];
  if (!h) throw new Error('Unknown event ' + event.type);
  const next = clone(state);
  authorize(next, event, config);
  h(next, event, config);
  return next;
}

export const reduce = (config, events, state = initialState(config)) => events.reduce((s, e) => apply(config, s, e), state);

// ---------- menu editor ----------
// A manager edits the menu on a tablet. Each change is applied to a copy of the config and the
// result must pass validateConfig, or nothing changes. Prices of lines already ordered never change.
const ITEM_FIELDS = ['name', 'nameNl', 'price', 'cat', 'vat', 'station', 'course', 'allergens', 'allergensChecked', 'hidden', 'desc'];
export function applyMenuChange(config, ch) {
  const c = clone(config);
  const items = c.menu.items;
  if (!ch || typeof ch !== 'object') throw new Error('Bad menu change');
  if (ch.op === 'item.update') {
    const it = items.find((i) => i.id === ch.id);
    if (!it) throw new Error('Unknown menu item');
    for (const [k, v] of Object.entries(ch.fields || {})) {
      if (!ITEM_FIELDS.includes(k)) throw new Error(`Field ${k} cannot be changed here`);
      if (v === null) delete it[k]; else it[k] = v;
    }
    if (typeof it.name !== 'string' || !it.name.trim() || it.name.length > 80) throw new Error('Name is needed (at most 80 characters)');
  } else if (ch.op === 'item.add') {
    const it = ch.item || {};
    if (typeof it.id !== 'string' || !/^[a-z0-9-]{1,60}$/.test(it.id)) throw new Error('Bad item id');
    if (items.some((i) => i.id === it.id)) throw new Error('This id is already on the menu');
    if (typeof it.name !== 'string' || !it.name.trim() || it.name.length > 80) throw new Error('Name is needed (at most 80 characters)');
    const clean = Object.fromEntries(Object.entries(it).filter(([k]) => k === 'id' || ITEM_FIELDS.includes(k)));
    items.push({ course: 1, ...clean });
  } else if (ch.op === 'cat.add') {
    const cat = ch.cat || {};
    if (typeof cat.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(cat.id)) throw new Error('Bad category id');
    if (c.menu.categories.some((x) => x.id === cat.id)) throw new Error('This category already exists');
    if (typeof cat.name !== 'string' || !cat.name.trim() || cat.name.length > 60) throw new Error('Category name is needed');
    c.menu.categories.push({ id: cat.id, name: cat.name.trim() });
  } else throw new Error('Unknown menu change');
  const problems = validateConfig(c);
  if (problems.length) throw new Error(problems[0]);
  return c;
}
// Import a menu from another system (for example the restaurant's website), as a list of changes a
// manager can review before saving. `exported` = {categories: [{id, name}], items: [{id, cat, name,
// nameNl, price (cents), vat, station, course, allergens, allergensChecked, desc}]}. Only the fields
// TableFlow knows are taken; modifiers and kitchen settings already in TableFlow are kept.
// Items in TableFlow but not in the import are hidden only with {hideMissing: true}.
const IMPORT_FIELDS = ['name', 'nameNl', 'price', 'cat', 'vat', 'station', 'course', 'allergens', 'allergensChecked', 'desc'];
const sameVal = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export function menuImportChanges(config, exported, { hideMissing = false } = {}) {
  if (!exported || !Array.isArray(exported.items)) throw new Error('The import has no items');
  if (exported.items.length > 2000) throw new Error('Too many items');
  const changes = []; const skipped = [];
  const cats = new Set(config.menu.categories.map((x) => x.id));
  for (const cat of Array.isArray(exported.categories) ? exported.categories : []) {
    if (!cat || cats.has(cat.id)) continue;
    const name = typeof cat.name === 'string' ? cat.name : cat.name?.en || cat.name?.nl || cat.id;
    changes.push({ op: 'cat.add', cat: { id: cat.id, name } }); cats.add(cat.id);
  }
  const seen = new Set();
  for (const raw of exported.items) {
    if (!raw || typeof raw.id !== 'string' || !/^[a-z0-9-]{1,60}$/.test(raw.id) || seen.has(raw.id)) { skipped.push({ id: raw?.id ?? null, why: 'bad or duplicate id' }); continue; }
    seen.add(raw.id);
    const inc = Object.fromEntries(IMPORT_FIELDS.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));
    if (!Number.isInteger(inc.price) || inc.price < 0) { skipped.push({ id: raw.id, why: 'price must be in cents' }); continue; }
    const cur = config.menu.items.find((i) => i.id === raw.id);
    if (!cur) { changes.push({ op: 'item.add', item: { id: raw.id, ...inc } }); continue; }
    const fields = {};
    for (const [k, v] of Object.entries(inc)) if (!sameVal(cur[k], v)) fields[k] = v;
    if (cur.hidden) fields.hidden = null; // back on the menu
    if (Object.keys(fields).length) changes.push({ op: 'item.update', id: raw.id, fields });
  }
  if (hideMissing) for (const it of config.menu.items) if (!seen.has(it.id) && !it.hidden) changes.push({ op: 'item.update', id: it.id, fields: { hidden: true } });
  // Keep only changes that are valid one after the other, so the preview is exactly what will be saved.
  let cfg = config; const ok = [];
  for (const ch of changes) {
    try { cfg = applyMenuChange(cfg, ch); ok.push(ch); }
    catch (err) { skipped.push({ id: ch.id || ch.item?.id || ch.cat?.id, why: err.message }); }
  }
  changes.length = 0; changes.push(...ok);
  return { changes, skipped, counts: { add: changes.filter((x) => x.op === 'item.add').length, update: changes.filter((x) => x.op === 'item.update' && !x.fields.hidden).length, hide: changes.filter((x) => x.fields?.hidden === true).length, categories: changes.filter((x) => x.op === 'cat.add').length } };
}
export const slugId = (name, taken = []) => {
  const base = String(name).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'item';
  let id = base; for (let i = 2; taken.includes(id); i++) id = `${base}-${i}`;
  return id;
};

// After the restaurant's config changed (new tables, a new menu): bring the saved state in line.
// New tables are added. Removed tables stay while an order is still open on them, so nothing is lost.
export function adoptConfig(config, state) {
  const s = clone(state);
  const ids = new Set((config.tables || []).map((t) => t.id));
  for (const id of ids) if (!s.tables[id]) s.tables[id] = { reserved: false, orderId: null };
  for (const id of Object.keys(s.tables)) {
    const key = s.tables[id].orderId ? null : id;
    if (key != null && !ids.has(Number(id)) && !ids.has(id)) delete s.tables[id];
  }
  for (const k of ['refunds', 'rejectedPayments', 'serviceLog']) if (!Array.isArray(s[k])) s[k] = [];
  if (!s.stock || typeof s.stock !== 'object') s.stock = {};
  return s;
}

// A short fingerprint of a config, so tablets notice when the server's config changed.
export const configVersion = (config) => sha256(JSON.stringify({ ...config, configVersion: undefined })).slice(0, 16);


// ---------- manager dashboard ----------
// Kitchen speed from the tickets: minutes from sent (or fired) to ready, per station.
export function kitchenStats(state, nowIso, lateMin = 20) {
  const now = Date.parse(nowIso);
  const st = {}; let done = 0; let sum = 0; let late = 0; let open = 0; let lateOpen = 0;
  for (const t of Object.values(state.tickets || {})) {
    if (t.held) continue;
    const start = Date.parse(t.firedAt || t.createdAt);
    const ready = t.times?.ready || t.times?.served;
    const x = (st[t.station] ||= { station: t.station, tickets: 0, done: 0, sumMin: 0, late: 0 });
    x.tickets++;
    if (ready) {
      const m = Math.max(0, (Date.parse(ready) - start) / 60000);
      x.done++; x.sumMin += m; done++; sum += m;
      if (m >= lateMin) { x.late++; late++; }
    } else {
      open++;
      if ((now - start) / 60000 >= lateMin) lateOpen++;
    }
  }
  const stations = Object.values(st).map((x) => ({ station: x.station, tickets: x.tickets, avgMin: x.done ? Math.round(x.sumMin / x.done * 10) / 10 : null, late: x.late }));
  return { tickets: done + open, done, open, lateOpen, late, avgMin: done ? Math.round(sum / done * 10) / 10 : null, stations };
}
// One line per closed service or day: what the dashboard shows for the week. Uses only the event's time.
function serviceSummary(c, s, at, kind) {
  const orders = Object.values(s.orders);
  const k = kitchenStats(s, at, c.kdsLateMinutes || 20);
  const sales = kind === 'day' ? s.receipts.reduce((a, r) => a + r.amount, 0) : null;
  return {
    at, kind, openedAt: s.day.openedAt || null,
    orders: orders.filter((o) => o.status !== 'cancelled').length,
    online: orders.filter((o) => o.online && o.status !== 'cancelled').length,
    covers: orders.reduce((a, o) => a + (o.covers || 0), 0),
    sales, voids: s.voids.length,
    kitchen: { tickets: k.tickets, avgMin: k.avgMin, late: k.late },
  };
}
// Everything the manager's dashboard shows, from the live state. `nowIso` comes from the caller.
export function dashboard(config, state, nowIso) {
  const pilotOnly = kdsOnly(config);
  const today = serviceSummary(config, state, nowIso, pilotOnly ? 'service' : 'day');
  today.live = true;
  const k = kitchenStats(state, nowIso, config.kdsLateMinutes || 20);
  const now = Date.parse(nowIso); const DAY = 86400e3;
  const inDays = (from, to) => (state.serviceLog || []).filter((x) => { const t = now - Date.parse(x.at); return t >= from * DAY && t < to * DAY; });
  const sum = (xs) => xs.reduce((a, x) => ({ orders: a.orders + x.orders, online: a.online + x.online, covers: a.covers + x.covers, sales: x.sales == null ? a.sales : (a.sales || 0) + x.sales, tickets: a.tickets + (x.kitchen?.tickets || 0), services: a.services + 1 }), { orders: 0, online: 0, covers: 0, sales: null, tickets: 0, services: 0 });
  const thisWeek = sum(inDays(0, 7)); const lastWeek = sum(inDays(7, 14));
  const openOrders = Object.values(state.orders).filter((o) => o.status === 'open');
  return {
    pilot: pilotOnly, today, kitchen: k,
    open: { orders: openOrders.length, tables: openOrders.filter((o) => o.tableId != null).length, online: openOrders.filter((o) => o.online).length },
    report: pilotOnly ? null : buildReport(config, state),
    week: { thisWeek, lastWeek, days: inDays(0, 7).slice().reverse() },
    alerts: {
      rejectedPayments: (state.rejectedPayments || []).filter((x) => !x.resolved).length,
      soldOut: Object.keys(state.soldOut || {}).length,
      lateTickets: k.lateOpen,
    },
  };
}

// A readable line for the activity log. Never shows PINs or session tokens (they are never stored).
export function describeEvent(config, e) {
  const who = e.staff === ONLINE_STAFF ? 'Online' : (config.staff || []).find((x) => x.id === e.staff)?.name || e.staff || '?';
  const appr = e.approvedBy ? ` (approved by ${(config.staff || []).find((x) => x.id === e.approvedBy)?.name || e.approvedBy})` : '';
  const item = (id) => (config.menu?.items || []).find((i) => i.id === id)?.name || id;
  const tbl = e.tableId != null ? `table ${e.tableId}` : 'takeaway';
  const m = (v) => (Number.isInteger(v) ? eur(v) : '');
  const T = {
    'order.open': () => ['order', `opened ${tbl}${e.name ? ' · ' + e.name : ''}`],
    'lines.add': () => ['order', `added ${(e.lines || []).map((l) => `${l.qty}× ${l.name || item(l.itemId)}`).join(', ')}`],
    'line.update': () => ['order', 'changed an item'],
    'line.void': () => ['money', `voided an item: ${e.reason || ''}${appr}`],
    'order.send': () => ['kitchen', 'sent an order to the kitchen'],
    'order.fire': () => ['kitchen', `fired course ${e.course}`],
    'order.move': () => ['order', `moved an order to table ${e.toTable}`],
    'order.covers': () => ['order', `set ${e.covers} guests`],
    'order.cancel': () => ['order', 'cancelled an order'],
    'order.close': () => ['order', 'closed an order (paid on the main till)'],
    'online.order': () => ['online', `website order ${e.externalId} for ${e.name || 'a guest'}: ${(e.lines || []).map((l) => `${l.qty}× ${item(l.itemId)}`).join(', ')}`],
    'ticket.bump': () => ['kitchen', `ticket ${e.to ? 'set to ' + e.to : 'moved on'}`],
    'ticket.recall': () => ['kitchen', 'recalled a ticket'],
    'item.soldout': () => ['kitchen', `${item(e.itemId)} ${e.soldOut ? 'sold out' : 'back on'}`],
    'table.reserve': () => ['order', `${e.reserved ? 'reserved' : 'freed'} table ${e.tableId}`],
    'payment.add': () => ['money', `took ${m(e.amount)} ${e.method || ''}${e.tip ? ' + tip ' + m(e.tip) : ''}${e.receipt?.no ? ' · receipt ' + e.receipt.no : ''}`],
    'payment.refund': () => ['money', `refunded ${m(e.amount)}${e.reason ? ': ' + e.reason : ''}${appr}`],
    'drawer.open': () => ['money', `opened the cash drawer with ${m(e.float)}`],
    'drawer.close': () => ['money', `closed the cash drawer, counted ${m(e.counted)}`],
    'day.close': () => ['money', `closed the day (Z)${appr}`],
    'service.end': () => ['kitchen', `ended the service${appr}`],
    'rejected.resolve': () => ['money', `sorted out a refused payment: ${e.note || ''}`],
    'stock.item': () => ['stock', `set stock item ${e.item?.name || e.item?.id || ''}${e.item?.min != null ? ' (minimum ' + e.item.min + ')' : ''}`],
    'stock.count': () => ['stock', `counted stock: ${e.itemId} = ${e.qty}`],
    'clock.in': () => ['staff', `clocked in${appr}`],
    'clock.out': () => ['staff', 'clocked out'],
    'break.start': () => ['staff', 'started a break'],
    'break.end': () => ['staff', 'ended a break'],
  };
  const [kind, text] = (T[e.type] || (() => ['other', e.type]))();
  return { seq: e.seq ?? null, at: e.at, device: e.device, who, kind, text };
}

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
  let gross = 0; let tips = 0; let rounding = 0; let refundCount = 0; let refundAmount = 0;
  const tz = config.location?.tz || 'Europe/Brussels';
  for (const r of receipts) {
    gross += r.amount; tips += r.tip || 0; rounding += r.rounding || 0;
    if (r.kind === 'refund') { refundCount++; refundAmount += -r.amount; }
    for (const b of r.byRate) {
      const x = (byRate[b.rate] ||= { rate: b.rate, net: 0, vat: 0, gross: 0 });
      x.net += b.net; x.vat += b.vat; x.gross += b.gross;
    }
    const m = (byMethod[r.method] ||= { method: r.method, count: 0, amount: 0, tips: 0 });
    m.count++; m.amount += r.amount; m.tips += r.tip || 0;
    const h = hourOf(r.at, tz);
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
  const ranges = {};
  for (const r of receipts) { const x = (ranges[r.device] ||= { device: r.device, first: r.no, last: r.no, count: 0 }); x.count++; if (r.no < x.first) x.first = r.no; if (r.no > x.last) x.last = r.no; }
  return {
    day: state.day.no, openedAt: state.day.openedAt, receipts: receipts.length,
    firstReceipt: seqs[0] || null, lastReceipt: seqs[seqs.length - 1] || null, receiptRanges: Object.values(ranges),
    gross, tips, byRate: Object.values(byRate).sort((a, b) => a.rate - b.rate),
    byMethod: Object.values(byMethod), orders: orders.length, covers,
    avgPerCover: covers ? Math.round(gross / covers) : 0, avgPerOrder: orders.length ? Math.round(gross / orders.length) : 0,
    voids: { count: state.voids.length, amount: voidAmount }, hourly,
    refunds: { count: refundCount, amount: refundAmount }, rounding,
    rejectedPayments: (state.rejectedPayments || []).map((x) => ({ at: x.at, device: x.device, staff: x.staff, receiptNo: x.receiptNo, method: x.method, amount: x.amount, msg: x.msg, resolved: x.resolved || null })),
    renumbered: receipts.filter((r) => r.renumberedFrom).map((r) => ({ no: r.no, printedAs: r.renumberedFrom })),
    topItems: Object.values(items).sort((a, b) => b.amount - a.amount).slice(0, 10),
    perStaff: Object.values(perStaff), drawers: state.drawerLog, shifts: state.clockLog,
    chainProblems: verifyChain(receipts),
  };
}

// Add up several Z-reports (a week, a month) into one period report. Top items are merged from
// each day's top 10, so a dish that never made a daily top 10 is missing: treat it as indicative.
export function mergeReports(zs) {
  const out = { days: zs.length, fromZ: null, toZ: null, from: null, to: null, receipts: 0, gross: 0, tips: 0, rounding: 0, orders: 0, covers: 0,
    byRate: [], byMethod: [], voids: { count: 0, amount: 0 }, refunds: { count: 0, amount: 0 }, hourly: {}, topItems: [], perStaff: [], perDay: [], chainProblems: [] };
  const rates = {}; const methods = {}; const items = {}; const staff = {};
  for (const z of [...zs].sort((a, b) => a.zNo - b.zNo)) {
    out.fromZ ??= z.zNo; out.toZ = z.zNo; out.from ??= z.openedAt; out.to = z.closedAt;
    out.receipts += z.receipts; out.gross += z.gross; out.tips += z.tips; out.rounding += z.rounding || 0;
    out.orders += z.orders; out.covers += z.covers;
    out.voids.count += z.voids?.count || 0; out.voids.amount += z.voids?.amount || 0;
    out.refunds.count += z.refunds?.count || 0; out.refunds.amount += z.refunds?.amount || 0;
    for (const b of z.byRate || []) { const x = (rates[b.rate] ||= { rate: b.rate, net: 0, vat: 0, gross: 0 }); x.net += b.net; x.vat += b.vat; x.gross += b.gross; }
    for (const m of z.byMethod || []) { const x = (methods[m.method] ||= { method: m.method, count: 0, amount: 0, tips: 0 }); x.count += m.count; x.amount += m.amount; x.tips += m.tips; }
    for (const [h, v] of Object.entries(z.hourly || {})) out.hourly[h] = (out.hourly[h] || 0) + v;
    for (const i of z.topItems || []) { const x = (items[i.name] ||= { name: i.name, qty: 0, amount: 0 }); x.qty += i.qty; x.amount += i.amount; }
    for (const p of z.perStaff || []) { const x = (staff[p.staff] ||= { staff: p.staff, receipts: 0, amount: 0, tips: 0 }); x.receipts += p.receipts; x.amount += p.amount; x.tips += p.tips; }
    out.perDay.push({ zNo: z.zNo, closedAt: z.closedAt, gross: z.gross, orders: z.orders, covers: z.covers });
    for (const c of z.chainProblems || []) out.chainProblems.push(`Z${z.zNo}: ${c}`);
  }
  out.byRate = Object.values(rates).sort((a, b) => a.rate - b.rate);
  out.byMethod = Object.values(methods);
  out.topItems = Object.values(items).sort((a, b) => b.amount - a.amount).slice(0, 15);
  out.perStaff = Object.values(staff);
  out.avgPerCover = out.covers ? Math.round(out.gross / out.covers) : 0;
  out.avgPerOrder = out.orders ? Math.round(out.gross / out.orders) : 0;
  out.avgPerDay = out.days ? Math.round(out.gross / out.days) : 0;
  return out;
}
