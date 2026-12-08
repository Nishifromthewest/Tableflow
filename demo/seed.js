// seed.js: sample service for the single-file demo (only loaded by demo/build).
globalThis.TF_SEED = ({ store, C, uid, ctx }) => {
  const cfg = store.config;
  const T = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
  const item = (id) => cfg.menu.items.find((i) => i.id === id);
  const L = (id, opts = {}) => C.buildLine(cfg, item(id), { lineId: uid('S'), ...opts });
  const d = (type, p, staff = 'ana') => { try { store.dispatch(type, p, ctx(staff)); } catch (e) { console.warn('seed', type, e.message); } };
  const order = (tableId, covers, lines, minAgo, staff, extra = {}) => {
    const id = uid('O');
    d('order.open', { orderId: id, tableId, covers, at: T(minAgo), ...extra }, staff);
    d('lines.add', { orderId: id, lines, at: T(minAgo - 1) }, staff);
    d('order.send', { orderId: id, at: T(minAgo - 2) }, staff);
    return id;
  };
  const pay = (orderId, minAgo, staff, opts) => {
    const pm = C.preparePayment(cfg, store.state, { orderId, device: ctx(staff).device, staff, at: T(minAgo), paymentId: uid('P'), ...opts });
    d('payment.add', { ...pm, at: T(minAgo) }, staff);
  };
  const tickets = (orderId) => Object.values(store.state.tickets).filter((t) => t.orderId === orderId && !t.held);

  ['ana', 'marc', 'sam'].forEach((s, i) => d('clock.in', { staff: s, at: T(190 - i * 10) }, s));
  d('drawer.open', { float: 15000, at: T(185) }, 'sam');

  // earlier tables, already paid (they feed the reports). Dishes are NANI's real menu.
  const nigiri = { sel: [{ g: 'nigiristyle', o: 'nigiri' }] }, sashimi = { sel: [{ g: 'nigiristyle', o: 'sashimi' }] };
  const a = order(1, 2, [L('tori-teppanyaki'), L('sake-teriyaki'), L('cola', { qty: 2 })], 170, 'ana');
  tickets(a).forEach((t) => { d('ticket.bump', { ticketId: t.id, at: T(160) }); d('ticket.bump', { ticketId: t.id, at: T(150) }); d('ticket.bump', { ticketId: t.id, at: T(148) }); });
  pay(a, 120, 'ana', { method: 'card', tip: 300 });
  const b = order(4, 4, [L('edamame'), L('gyoza-fried-e', { qty: 2 }), L('sake-2', sashimi), L('dragon', { qty: 2 }), L('asahi-japanese-bier', { qty: 4 }), L('deluxe-boot-plateau')], 150, 'marc');
  d('order.fire', { orderId: b, course: 2, at: T(130) }, 'marc');
  Object.values(store.state.tickets).filter((t) => t.orderId === b).forEach((t) => ['preparing', 'ready', 'served'].forEach((to, i) => d('ticket.bump', { ticketId: t.id, to, at: T(118 - i * 6) })));
  pay(b, 80, 'marc', { method: 'card', amount: Math.ceil(C.orderTotals(cfg, store.state.orders[b]).due / 2) });
  pay(b, 79, 'marc', { method: 'cash', tendered: 10000 });
  const c = order(21, 1, [L('sake-2', { qty: 2, ...nigiri }), L('iced-matcha-latte')], 100, 'ana');
  pay(c, 70, 'ana', { method: 'qr' });

  // live tables
  const t3 = order(3, 2, [L('miso-soep', { qty: 2 }), L('sake-2', nigiri), L('maguro', sashimi), L('kirin-japanese-bier', { qty: 2 })], 42, 'ana');
  tickets(t3).forEach((t) => { d('ticket.bump', { ticketId: t.id, at: T(35) }); d('ticket.bump', { ticketId: t.id, at: T(30) }); });
  order(6, 4, [L('gyoza-fried-e'), L('tori-karage'), L('gebakken-rijst-noodles-met-keuze-veg-tori-karage-of-kip', { sel: [{ g: 'friedbase', o: 'noodles' }, { g: 'friedwith', o: 'karaage' }], note: 'no spring onion' }), L('volcano-roll'), L('huiswijn-rood-merlot-of-carignan', { qty: 2, sel: [{ g: 'redgrape', o: 'merlot' }] }), L('water-plat-bruis-0-5-l', { sel: [{ g: 'water', o: 'sparkling' }] })], 24, 'marc');
  const t8 = order(8, 6, [L('edamame-spicy', { qty: 2 }), L('yakitori-kip', { qty: 3 }), L('sashimi-combo-zalm-tonijn-16-stuks'), L('sake-warm-koud', { qty: 3, sel: [{ g: 'saketemp', o: 'hot' }] }), L('hendricks', { sel: [{ g: 'tonic', o: 'fentimans' }] })], 11, 'ana');
  tickets(t8).filter((t) => t.station === 'kitchen').forEach((t) => d('ticket.bump', { ticketId: t.id, at: T(8) }));
  order(null, 0, [L('california-maki', { qty: 2 }), L('cola')], 5, 'marc', { orderType: 'takeaway', name: 'Lotte' });
  // two website orders (v0.5): they come in by themselves and go straight to the kitchen screen
  d('online.order', { source: 'web', externalId: 'ORD-261206-7KQ2D', orderId: 'web:ORD-261206-7KQ2D', fulfil: 'takeaway', name: 'Lena', readyAt: T(-20), note: 'Spicy: medium', lines: [{ itemId: 'tori-karage', qty: 2 }, { itemId: 'rainbow', qty: 1 }], extTotal: 3300, at: T(9) }, 'online');
  Object.values(store.state.tickets).filter((t) => t.orderId === 'web:ORD-261206-7KQ2D' && t.station === 'kitchen').forEach((t) => d('ticket.bump', { ticketId: t.id, at: T(6) }));
  d('online.order', { source: 'web', externalId: 'ORD-261206-3MX8B', orderId: 'web:ORD-261206-3MX8B', fulfil: 'takeaway', name: 'Ward', readyAt: T(-35), note: '', lines: [{ itemId: 'drunken-shrimp', qty: 1 }, { itemId: 'nani-special', qty: 1 }, { itemId: 'pikante-zalm', qty: 1 }], at: T(2) }, 'online');
  // stock (v0.6)
  [['zalm', 'Salmon', 'kg', 'Fish supplier', 3, 1.5], ['tonijn', 'Tuna', 'kg', 'Fish supplier', 2, 2.8], ['nori', 'Nori', 'pack', 'Asian wholesaler', 4, 0],
    ['rijst', 'Sushi rice', 'bag', 'Asian wholesaler', 2, 6], ['asahi', 'Asahi', 'crate', 'Drinks', 2, 5], ['avocado', 'Avocado', 'piece', 'Greengrocer', 10, 7]]
    .filter(() => !globalThis.TF_STOCK)
    .forEach(([id, name, unit, supplier, min, qty]) => { d('stock.item', { item: { id, name, unit, supplier, min }, at: T(300) }, 'sam'); d('stock.count', { itemId: id, qty, at: T(200) }, 'kitchen'); });
  // A restaurant's own stock list, when the demo is built with one (TF_DEMO_STOCK=file python3 demo/build.py).
  // Sample counts: twice the minimum, a few low or out so the list shows its colours.
  const lowSample = { zalm: 2, 'nori-vol': 1, avocado: 0, asahi: 1 };
  for (const x of globalThis.TF_STOCK || []) {
    d('stock.item', { item: x, at: T(300) }, 'sam');
    if (x.min > 0) d('stock.count', { itemId: x.id, qty: lowSample[x.id] ?? x.min * 2, at: T(200) }, 'kitchen');
  }
  // sample week for the dashboard (demo only: in real use each closed day adds one line)
  const days = [[1, 2310, 61, 118, 9, 14.1], [2, 1980, 52, 96, 7, 15.3], [3, 0, 0, 0, 0, null], [4, 2640, 70, 131, 11, 16.8], [5, 3120, 83, 160, 14, 17.9], [6, 2875, 76, 149, 12, 16.2], [8, 2205, 58, 104, 8, 15.0], [9, 1850, 47, 90, 6, 14.4], [11, 2480, 64, 120, 10, 16.0], [12, 2990, 79, 150, 13, 18.4], [13, 2700, 71, 138, 9, 15.9]];
  store.base.state.serviceLog = days.filter((x) => x[1]).reverse().map(([ago, sales, orders, covers, online, avgMin]) => ({ at: T(ago * 1440), kind: 'day', openedAt: T(ago * 1440 + 360), orders, online, covers, sales: sales * 100, voids: 1, kitchen: { tickets: orders * 2, avgMin, late: Math.round(orders / 12) } }));
  store._view = null;
  d('table.reserve', { tableId: 11, reserved: true }, 'sam');
  d('item.soldout', { itemId: 'unagi-kabayaki', soldOut: true }, 'sam');
};
