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

  // earlier tables, already paid (they feed the reports)
  const a = order(1, 2, [L('katsu'), L('ramen', { sel: [{ g: 'noodle', o: 'hard' }, { g: 'ramenextra', o: 'egg' }] }), L('cola', { qty: 2 })], 170, 'ana');
  tickets(a).forEach((t) => { d('ticket.bump', { ticketId: t.id, at: T(160) }); d('ticket.bump', { ticketId: t.id, at: T(150) }); d('ticket.bump', { ticketId: t.id, at: T(148) }); });
  pay(a, 120, 'ana', { method: 'card', tip: 300 });
  const b = order(4, 4, [L('edamame', { sel: [{ g: 'salt', o: 'sea' }] }), L('gyoza', { qty: 2, sel: [{ g: 'gyozafill', o: 'pork' }] }), L('sashimi'), L('wagyu', { qty: 2, sel: [{ g: 'doneness', o: 'mr' }] }), L('asahi', { qty: 4 }), L('mochi', { sel: [{ g: 'mochiflavour', o: 'matcha' }, { g: 'mochiflavour', o: 'yuzu' }] })], 150, 'marc');
  d('order.fire', { orderId: b, course: 3, at: T(120) }, 'marc');
  Object.values(store.state.tickets).filter((t) => t.orderId === b).forEach((t) => ['preparing', 'ready', 'served'].forEach((to, i) => d('ticket.bump', { ticketId: t.id, to, at: T(118 - i * 6) })));
  pay(b, 80, 'marc', { method: 'card', amount: Math.ceil(C.orderTotals(cfg, store.state.orders[b]).due / 2) });
  pay(b, 79, 'marc', { method: 'cash', tendered: 10000 });
  const c = order(21, 1, [L('salmon-nigiri', { qty: 2 }), L('greentea')], 100, 'ana');
  pay(c, 70, 'ana', { method: 'qr' });

  // live tables
  const t3 = order(3, 2, [L('miso', { qty: 2 }), L('salmon-nigiri'), L('tuna-nigiri'), L('asahi', { qty: 2 })], 42, 'ana');
  tickets(t3).forEach((t) => { d('ticket.bump', { ticketId: t.id, at: T(35) }); d('ticket.bump', { ticketId: t.id, at: T(30) }); });
  order(6, 4, [L('gyoza', { sel: [{ g: 'gyozafill', o: 'veg' }] }), L('karaage'), L('ramen', { sel: [{ g: 'noodle', o: 'hard' }, { g: 'ramenextra', o: 'chashu', sub: [{ g: 'chashustyle', o: 'torched' }] }], note: 'no spring onion' }), L('katsu'), L('wine-glass', { qty: 2, sel: [{ g: 'winecolour', o: 'red' }] }), L('water', { sel: [{ g: 'water', o: 'sparkling' }] })], 24, 'marc');
  const t8 = order(8, 6, [L('edamame', { qty: 2, sel: [{ g: 'salt', o: 'spicy' }] }), L('yakitori', { qty: 3, sel: [{ g: 'tare', o: 'tare' }] }), L('sashimi'), L('sake', { qty: 3, sel: [{ g: 'saketemp', o: 'warm' }] })], 11, 'ana');
  tickets(t8).filter((t) => t.station === 'kitchen').forEach((t) => d('ticket.bump', { ticketId: t.id, at: T(8) }));
  order(null, 0, [L('maki', { qty: 2, sel: [{ g: 'makifill', o: 'sake' }] }), L('cola')], 5, 'marc', { orderType: 'takeaway', name: 'Lotte' });
  // two website orders (v0.5): they come in by themselves and go straight to the kitchen screen
  d('online.order', { source: 'web', externalId: 'ORD-261206-7KQ2D', orderId: 'web:ORD-261206-7KQ2D', fulfil: 'takeaway', name: 'Lena', readyAt: T(-20), note: 'Spicy: medium', lines: [{ itemId: 'karaage', qty: 2 }, { itemId: 'salmon-nigiri', qty: 1 }], extTotal: 2900, at: T(9) }, 'online');
  Object.values(store.state.tickets).filter((t) => t.orderId === 'web:ORD-261206-7KQ2D' && t.station === 'kitchen').forEach((t) => d('ticket.bump', { ticketId: t.id, at: T(6) }));
  d('online.order', { source: 'web', externalId: 'ORD-261206-3MX8B', orderId: 'web:ORD-261206-3MX8B', fulfil: 'takeaway', name: 'Ward', readyAt: T(-35), note: '', lines: [{ itemId: 'ramen', qty: 1 }, { itemId: 'gyoza', qty: 1 }], at: T(2) }, 'online');
  d('table.reserve', { tableId: 11, reserved: true }, 'sam');
  d('item.soldout', { itemId: 'matcha-tiramisu', soldOut: true }, 'sam');
};
