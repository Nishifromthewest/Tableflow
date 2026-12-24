// seed-any.js: sample service for a demo on any restaurant's menu (demo/build.py <folder>).
// It picks dishes by course, so it needs no dish ids. Guests, amounts and stock counts are invented.
globalThis.TF_SEED = ({ store, C, uid, ctx }) => {
  const cfg = store.config;
  const T = (minAgo) => new Date(Date.now() - minAgo * 60000).toISOString();
  const d = (type, p, staff = 'ana') => { try { store.dispatch(type, p, ctx(staff)); } catch (e) { console.warn('seed', type, e.message); } };

  // First allowed option for every forced choice, so any dish can be ordered.
  const sel = (ids = []) => ids.flatMap((g) => {
    const grp = cfg.menu.modifierGroups[g];
    return grp.options.slice(0, grp.min || 0).map((o) => ({ g, o: o.id, sub: sel(o.groups) }));
  });
  const L = (item, qty = 1, note) => C.buildLine(cfg, item, { lineId: uid('S'), qty, sel: sel(item.groups), ...(note ? { note } : {}) });
  // Take turns over the categories, so the sample orders are varied.
  const pool = (test) => {
    const byCat = cfg.menu.categories.map((c) => cfg.menu.items.filter((i) => i.cat === c.id && !i.hidden && test(i))).filter((l) => l.length);
    const flat = [];
    for (let n = 0; byCat.some((l) => l.length > n); n++) for (const l of byCat) if (l[n]) flat.push(l[n]);
    let at = 0;
    return () => flat[at++ % flat.length];
  };
  const isFood = (i) => i.vat === 'food' && i.price >= 300 && i.price <= 4500;
  const food = pool(isFood);
  const hasDrinks = cfg.menu.items.some((i) => i.vat !== 'food' && !i.hidden);
  const drink = hasDrinks ? pool((i) => i.vat !== 'food' && i.price <= 1500) : null;
  const lines = (dishes, drinks = 0) => [...Array.from({ length: dishes }, () => L(food())), ...(drink && drinks ? [L(drink(), drinks)] : [])];

  const order = (tableId, covers, ls, minAgo, staff, extra = {}) => {
    const id = uid('O');
    d('order.open', { orderId: id, tableId, covers, at: T(minAgo), ...extra }, staff);
    d('lines.add', { orderId: id, lines: ls, at: T(minAgo - 1) }, staff);
    d('order.send', { orderId: id, at: T(minAgo - 2) }, staff);
    return id;
  };
  const pay = (orderId, minAgo, staff, opts) => {
    const pm = C.preparePayment(cfg, store.state, { orderId, device: ctx(staff).device, staff, at: T(minAgo), paymentId: uid('P'), ...opts });
    d('payment.add', { ...pm, at: T(minAgo) }, staff);
  };
  const tickets = (orderId) => Object.values(store.state.tickets).filter((t) => t.orderId === orderId && !t.held);
  const bump = (orderId, states, minAgo) => {
    for (const { id } of tickets(orderId)) states.forEach((to, i) => d('ticket.bump', { ticketId: id, to, at: T(minAgo - i * 6) }));
  };
  const table = cfg.tables.map((t) => t.id);

  ['ana', 'marc', 'sam'].forEach((s, i) => d('clock.in', { staff: s, at: T(190 - i * 10) }, s));
  d('drawer.open', { float: 15000, at: T(185) }, 'sam');

  // earlier tables, already paid (they feed the reports)
  const a = order(table[0], 2, lines(3, 2), 170, 'ana');
  bump(a, ['preparing', 'ready', 'served'], 160);
  pay(a, 120, 'ana', { method: 'card', tip: 300 });
  const b = order(table[3], 4, lines(6, 4), 150, 'marc');
  d('order.fire', { orderId: b, course: 2, at: T(130) }, 'marc');
  bump(b, ['preparing', 'ready', 'served'], 118);
  pay(b, 80, 'marc', { method: 'card' });

  // live tables
  bump(order(table[2], 2, lines(3, 2), 42, 'ana'), ['preparing', 'ready'], 35);
  order(table[5], 4, lines(5, 4), 24, 'marc');
  bump(order(table[7], 6, lines(6, 6), 11, 'ana'), ['preparing'], 8);
  order(null, 0, lines(2), 5, 'marc', { orderType: 'takeaway', name: 'Lotte' });

  // two website orders: they come in by themselves and go straight to the kitchen screen
  [['DEMO-1', 'Lena', -20, 9, 'Extra ginger please'], ['DEMO-2', 'Ward', -35, 2, '']].forEach(([no, name, ready, ago, note]) => {
    const externalId = `ORD-${no}`;
    d('online.order', { source: 'web', externalId, orderId: 'web:' + externalId, fulfil: 'takeaway', name, readyAt: T(ready), note, lines: [food(), food()].map((i) => ({ itemId: i.id, qty: 1 })), at: T(ago) }, 'online');
  });

  // stock: a few common products with sample counts
  [['zalm', 'Salmon', 'kg', 3, 1.5], ['tonijn', 'Tuna', 'kg', 2, 2.8], ['nori', 'Nori', 'pack', 4, 0], ['rijst', 'Sushi rice', 'bag', 2, 6], ['avocado', 'Avocado', 'piece', 10, 7]]
    .forEach(([id, name, unit, min, qty]) => { d('stock.item', { item: { id, name, unit, supplier: 'Sample supplier', min }, at: T(300) }, 'sam'); d('stock.count', { itemId: id, qty, at: T(200) }, 'kitchen'); });

  // invented fortnight for the dashboard (in real use each closed day adds one line)
  const days = [[1, 2310, 61, 118, 9, 14.1], [2, 1980, 52, 96, 7, 15.3], [4, 2640, 70, 131, 11, 16.8], [5, 3120, 83, 160, 14, 17.9], [6, 2875, 76, 149, 12, 16.2], [8, 2205, 58, 104, 8, 15.0], [9, 1850, 47, 90, 6, 14.4], [11, 2480, 64, 120, 10, 16.0], [12, 2990, 79, 150, 13, 18.4], [13, 2700, 71, 138, 9, 15.9]];
  store.base.state.serviceLog = days.reverse().map(([ago, sales, orders, covers, online, avgMin]) => ({ at: T(ago * 1440), kind: 'day', openedAt: T(ago * 1440 + 360), orders, online, covers, sales: sales * 100, voids: 1, kitchen: { tickets: orders * 2, avgMin, late: Math.round(orders / 12) } }));
  store._view = null;
  d('table.reserve', { tableId: table[10], reserved: true }, 'sam');
};
