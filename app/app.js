// app.js: TableFlow tablet UI (POS, kitchen display, reports, staff, settings).
import * as C from './core.js';
import { Store, LS, uid, download } from './store.js';

const store = new Store();
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = C.eur;
const hm = (iso) => (iso ? new Date(iso).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' }) : '');
const mins = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000)) : 0);

// ---------- device + session ----------
const device = LS.get('device', null) || (() => { const d = 'POS' + Math.random().toString(36).slice(2, 5).toUpperCase(); LS.set('device', d); return d; })();
const ui = {
  tab: LS.get('tab', 'floor'), tableId: null, orderId: null, cat: null,
  kdsStations: LS.get('kdsStations', []), kdsMode: LS.get('kdsMode', false),
  user: null, lastActivity: Date.now(), reportView: null,
};
const ctx = () => ({ device, staff: ui.user?.id || (ui.kdsMode ? 'kitchen' : 'unknown') });
const cfg = () => store.config;
const S = () => store.state;
const staffName = (id) => cfg().staff.find((s) => s.id === id)?.name || id || '';
const isManager = () => ui.user && ['manager', 'admin'].includes(ui.user.role);
const itemById = (id) => cfg().menu.items.find((i) => i.id === id);

function act(type, payload = {}) {
  try {
    const e = store.dispatch(type, payload, ctx());
    return e;
  } catch (err) { toast(err.message, 'err'); return null; }
}

// ---------- toasts / modal ----------
function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg;
  $('toasts').appendChild(t); setTimeout(() => t.remove(), kind === 'err' ? 5000 : 2500);
}
let modalState = null;
function openModal(render, state = {}, wide = false) {
  modalState = { render, ...state };
  $('modal-card').className = 'modal-card' + (wide ? ' wide' : '');
  $('modal').classList.add('open'); renderModal();
}
function renderModal() { if (modalState) $('modal-card').innerHTML = modalState.render(modalState); }
function closeModal() { modalState = null; $('modal').classList.remove('open'); $('modal-card').innerHTML = ''; }

function confirmBox(title, text, okLabel, onOk, danger = false) {
  openModal(() => `<div class="modal-title">${esc(title)}</div><div class="modal-sub">${esc(text)}</div>
    <div class="row"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn grow ${danger ? 'red' : 'primary'}" data-act="modal-ok">${esc(okLabel)}</button></div>`, { onOk });
}
function promptBox(title, label, { value = '', type = 'text', okLabel = 'OK', onOk, inputmode = '' }) {
  openModal(() => `<div class="modal-title">${esc(title)}</div><div class="modal-sub">${esc(label)}</div>
    <input id="prompt-in" type="${type}" value="${esc(value)}" ${inputmode ? `inputmode="${inputmode}"` : ''} autocomplete="off">
    <div class="row" style="margin-top:12px"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn grow primary" data-act="prompt-ok">${esc(okLabel)}</button></div>`, { onOk });
  setTimeout(() => $('prompt-in')?.focus(), 50);
}

// Manager approval: resolves with the approving staff, or null.
function requireManager(reason, then) {
  if (isManager()) return then(ui.user);
  pinModal(`Manager approval: ${reason}`, (st) => {
    if (!['manager', 'admin'].includes(st.role)) { toast('Needs a manager PIN', 'err'); return; }
    then(st);
  });
}
function pinModal(title, onOk, staffId = null) {
  openModal((m) => `<div class="modal-title">${esc(title)}</div><div class="modal-sub">Enter PIN</div>
    <div class="pin-dots">${[0, 1, 2, 3].map((i) => `<i class="${m.pin.length > i ? 'f' : ''}"></i>`).join('')}</div>
    <div class="pinpad" style="margin-top:16px">${[1, 2, 3, 4, 5, 6, 7, 8, 9, 'C', 0, '⌫'].map((k) => `<button data-act="mpin" data-k="${k}">${k}</button>`).join('')}</div>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button></div>`, { pin: '', onPin: onOk, staffId });
}
function modalPinKey(k) {
  const m = modalState; if (!m) return;
  if (k === 'C') m.pin = ''; else if (k === '⌫') m.pin = m.pin.slice(0, -1); else if (m.pin.length < 6) m.pin += k;
  if (m.pin.length >= 4) {
    const st = cfg().staff.find((s) => s.pin === m.pin && (!m.staffId || s.id === m.staffId));
    if (st) { const fn = m.onPin; closeModal(); fn(st); return; }
    if (m.pin.length >= 6 || cfg().staff.every((s) => s.pin.length <= m.pin.length)) { toast('Wrong PIN', 'err'); m.pin = ''; }
  }
  renderModal();
}

// ---------- lock screen ----------
let lockPin = '';
function renderLock() {
  const el = $('lock');
  if (ui.user || ui.kdsMode) { el.classList.remove('open'); return; }
  el.classList.add('open');
  el.innerHTML = `<div class="logo" style="font-size:22px;display:block">tableflow <em>OS</em></div>
    <div class="muted">${esc(cfg().location.name)} · device ${esc(device)}</div>
    <div class="pin-dots">${[0, 1, 2, 3].map((i) => `<i class="${lockPin.length > i ? 'f' : ''}"></i>`).join('')}</div>
    <div class="pinpad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, 'C', 0, '⌫'].map((k) => `<button data-act="lpin" data-k="${k}">${k}</button>`).join('')}</div>
    ${globalThis.TF_DEMO ? '<div class="note" style="max-width:420px;text-align:center">Demo PINs: Ana 1111 · Marc 2222 · Sam (manager) 9999 · Kitchen 0000</div>' : ''}
    ${cfg().fiscalMode !== 'certified' ? '<div class="dim" style="font-size:12px;max-width:420px;text-align:center">Training mode. Receipts from this system are not valid VAT till receipts.</div>' : ''}`;
}
function lockKey(k) {
  if (k === 'C') lockPin = ''; else if (k === '⌫') lockPin = lockPin.slice(0, -1); else if (lockPin.length < 6) lockPin += k;
  if (lockPin.length >= 4) {
    const st = cfg().staff.find((s) => s.pin === lockPin);
    if (st) { ui.user = st; lockPin = ''; ui.lastActivity = Date.now(); if (st.role === 'kitchen') ui.tab = 'kitchen'; render(); return; }
    if (cfg().staff.every((s) => s.pin.length <= lockPin.length)) { toast('Wrong PIN', 'err'); lockPin = ''; }
  }
  renderLock();
}

// ---------- top bar ----------
function tabs() {
  if (ui.kdsMode) return [['kitchen', 'Kitchen'], ['settings', 'Settings']];
  const t = [['floor', 'Floor'], ['order', 'Order'], ['kitchen', 'Kitchen'], ['reports', 'Reports'], ['staff', 'Staff & cash'], ['settings', 'Settings']];
  if (ui.user?.role === 'kitchen') return t.filter(([k]) => ['kitchen', 'staff'].includes(k));
  return t;
}
function renderTop() {
  const newCount = Object.values(S().tickets).filter((t) => t.status === 'new' && !t.held).length;
  $('nav').innerHTML = tabs().map(([k, l]) => `<button class="nav-tab ${ui.tab === k ? 'active' : ''}" data-act="tab" data-tab="${k}">${l}${k === 'kitchen' && newCount ? ` <span class="badge">${newCount}</span>` : ''}</button>`).join('');
  const sy = $('sync');
  if (store.mode === 'local') { sy.className = 'sync local'; sy.textContent = 'This device only'; }
  else if (store.online && !store.outbox.length) { sy.className = 'sync ok'; sy.textContent = '● Synced'; }
  else { sy.className = 'sync wait'; sy.textContent = store.online ? `Sending ${store.outbox.length}` : `Offline · ${store.outbox.length} waiting`; }
  $('who').textContent = ui.kdsMode ? 'KDS' : (ui.user?.name || '—');
}

// ---------- FLOOR ----------
function orderOfTable(id) { const t = S().tables[id]; return t?.orderId ? S().orders[t.orderId] : null; }
function renderFloor() {
  const s = S(); const c = cfg();
  const zones = Object.entries(c.zones);
  const takeaways = Object.values(s.orders).filter((o) => o.status === 'open' && o.tableId == null);
  const st = (id) => C.tableStatus(s, id);
  const counts = { occupied: 0, ready: 0, available: 0, reserved: 0 };
  c.tables.forEach((t) => counts[st(t.id)]++);
  let html = `<div class="pane"><div class="row wrap" style="margin-bottom:6px"><div class="grow muted">${counts.occupied + counts.ready} in use · ${counts.available} free · ${counts.ready} food ready · ${counts.reserved} reserved</div>
    <button class="btn sm primary" data-act="new-takeaway">+ Takeaway</button></div>`;
  for (const [z, name] of zones) {
    const list = c.tables.filter((t) => t.zone === z);
    if (!list.length) continue;
    html += `<div class="h-label">${esc(name)}</div><div class="tables">`;
    for (const t of list) {
      const status = st(t.id); const o = orderOfTable(t.id);
      const tot = o ? C.orderTotals(c, o) : null;
      const dot = { available: 'var(--text3)', ready: 'var(--green)', occupied: 'var(--accent)', reserved: 'var(--purple)' }[status];
      html += `<div class="tcard ${status} ${ui.tableId === t.id ? 'selected' : ''}" data-act="table" data-id="${t.id}">
        <div class="tdot" style="background:${dot}"></div><div class="tnum">${t.id}</div>
        <div class="tinfo">${o ? `${o.covers || '?'}/${t.seats} · ${esc(staffName(o.server))}<br>${mins(o.openedAt)} min · <span class="mono" style="white-space:nowrap">${eur(tot.due)}</span>` : status === 'reserved' ? 'Reserved' : `${t.seats} ${t.seats === 1 ? 'seat' : 'seats'}`}</div></div>`;
    }
    html += '</div>';
  }
  if (takeaways.length) {
    html += '<div class="h-label">Takeaway</div><div class="tables">';
    for (const o of takeaways) {
      html += `<div class="tcard occupied ${ui.orderId === o.id && ui.tableId == null ? 'selected' : ''}" data-act="open-order" data-id="${o.id}"><div class="tnum" style="font-size:15px">${esc(o.name || 'Takeaway')}</div><div class="tinfo">${mins(o.openedAt)} min · <span class="mono">${eur(C.orderTotals(c, o).due)}</span></div></div>`;
    }
    html += '</div>';
  }
  html += '</div>' + orderSide('floor');
  return html;
}

function currentOrder() {
  const s = S();
  if (ui.tableId != null) { const o = orderOfTable(ui.tableId); ui.orderId = o?.id || null; return o; }
  const o = ui.orderId ? s.orders[ui.orderId] : null;
  if (o && o.status !== 'open') { ui.orderId = null; return null; }
  return o;
}

function lineHtml(o, l, editable) {
  const c = cfg();
  const course = c.courses[l.course] || (l.course === 0 ? 'Drinks' : 'C' + l.course);
  const tools = editable && l.status === 'pending' ? `<div class="line-tools">
      <button class="mini" data-act="qty" data-line="${l.lineId}" data-d="-1">−</button>
      <button class="mini" data-act="qty" data-line="${l.lineId}" data-d="1">+</button>
      <button class="mini ${l.seat ? 'on' : ''}" data-act="seat" data-line="${l.lineId}">Seat ${l.seat || '–'}</button>
      <button class="mini" data-act="course" data-line="${l.lineId}">${esc(course)}</button>
      <button class="mini ${l.note ? 'on' : ''}" data-act="note" data-line="${l.lineId}">Note</button></div>`
    : editable && l.status === 'sent' && !(l.paidQty > 0) ? `<div class="line-tools"><button class="mini" data-act="void" data-line="${l.lineId}">Void</button></div>` : '';
  return `<div class="line ${l.status}"><span class="q">${l.qty}×</span><div class="n"><div class="nm">${esc(l.name)}</div>
    ${l.mods ? `<div class="md">${esc(l.mods)}</div>` : ''}${l.note ? `<div class="md" style="color:var(--orange)">! ${esc(l.note)}</div>` : ''}
    <div class="md dim">${l.status === 'pending' ? 'Not sent' : l.status === 'void' ? 'Void' : 'Sent'}${l.seat ? ' · seat ' + l.seat : ''} · ${esc(course)}${l.paidQty ? ` · ${l.paidQty} paid` : ''}</div>${tools}</div>
    <span class="p">${eur(l.unit * l.qty)}</span></div>`;
}

function orderSide(where) {
  const o = currentOrder(); const c = cfg();
  if (ui.tableId == null && !o) return `<aside class="side"><div class="side-head"><div class="side-title">Select a table</div><div class="side-sub">Tap a table or start a takeaway</div></div><div class="side-body"><div class="empty">Nothing selected</div></div></aside>`;
  const title = o?.tableId != null || ui.tableId != null ? `Table ${o?.tableId ?? ui.tableId}` : (o?.name || 'Takeaway');
  if (!o) {
    const reserved = S().tables[ui.tableId]?.reserved;
    return `<aside class="side"><div class="side-head"><div class="side-title">${title}</div><div class="side-sub">${reserved ? 'Reserved' : 'Free'}</div></div>
      <div class="side-body"><div class="empty">No open order</div></div>
      <div class="side-foot"><button class="btn primary block" data-act="open-table">Open table</button>
      <button class="btn ghost block" data-act="reserve">${reserved ? 'Remove reservation' : 'Mark reserved'}</button></div></aside>`;
  }
  const t = C.orderTotals(c, o);
  const pending = o.lines.filter((l) => l.status === 'pending').length;
  const held = Object.values(S().tickets).filter((k) => k.orderId === o.id && k.held);
  const nextCourse = held.length ? Math.min(...held.map((k) => k.course)) : null;
  const lines = o.lines.length ? o.lines.map((l) => lineHtml(o, l, true)).join('') : '<div class="empty">No items yet</div>';
  const vatRows = Object.entries(t.byRate).map(([r, g]) => { const v = C.splitVat(g, Number(r)); return `<div class="tr"><span>incl. VAT ${r}%</span><span class="mono">${eur(v.vat)}</span></div>`; }).join('');
  return `<aside class="side"><div class="side-head row"><div class="grow"><div class="side-title">${esc(title)}</div>
      <div class="side-sub">${o.type === 'takeaway' ? 'Takeaway' : `${o.covers || '?'} covers`} · ${esc(staffName(o.server))} · since ${hm(o.openedAt)}</div></div>
      ${o.type === 'dinein' ? '<button class="btn sm ghost" data-act="covers">Covers</button>' : ''}
      ${o.tableId != null ? '<button class="btn sm ghost" data-act="move">Move</button>' : ''}</div>
    <div class="side-body">${lines}</div>
    <div class="side-foot"><div class="totals">${vatRows}${t.paid ? `<div class="tr"><span>Paid</span><span class="mono">${eur(t.paid)}</span></div>` : ''}
      <div class="tr grand"><span>${t.paid ? 'Left to pay' : 'Total'}</span><span>${eur(t.due)}</span></div></div>
      ${nextCourse ? `<button class="btn block" data-act="fire" data-course="${nextCourse}">Fire ${esc(c.courses[nextCourse] || 'course ' + nextCourse)}</button>` : ''}
      <div class="row">${where === 'floor' ? '<button class="btn grow" data-act="tab" data-tab="order">+ Add items</button>' : ''}
        <button class="btn grow primary" data-act="send" ${pending ? '' : 'disabled'}>Send${pending ? ` (${pending})` : ''}</button></div>
      <div class="row"><button class="btn grow green" data-act="pay" ${t.due > 0 && !pending ? '' : 'disabled'}>Pay ${eur(t.due)}</button>
        ${!o.lines.some((l) => l.status === 'sent') && !o.payments.length ? '<button class="btn red sm" data-act="cancel-order">Cancel</button>' : ''}</div>
    </div></aside>`;
}

// ---------- ORDER (menu) ----------
function renderOrder() {
  const c = cfg(); const s = S(); const o = currentOrder();
  if (!o) return `<div class="pane"><div class="empty">Pick a table on the floor plan or start a takeaway first.<br><br><button class="btn primary" data-act="tab" data-tab="floor">Go to floor plan</button></div></div>${orderSide('order')}`;
  const cats = c.menu.categories;
  if (!ui.cat) ui.cat = cats[0].id;
  const counts = {}; o.lines.forEach((l) => { if (l.status !== 'void') counts[l.itemId] = (counts[l.itemId] || 0) + l.qty; });
  const items = c.menu.items.filter((i) => i.cat === ui.cat);
  return `<div class="pane"><div class="cats">${cats.map((k) => `<button class="chip ${ui.cat === k.id ? 'active' : ''}" data-act="cat" data-id="${k.id}">${esc(k.name)}</button>`).join('')}</div>
    <div class="menu-grid">${items.map((i) => `<button class="mi ${s.soldOut[i.id] ? 'out' : ''}" data-act="item" data-id="${i.id}">
      ${counts[i.id] ? `<span class="cnt">${counts[i.id]}</span>` : ''}<div class="nm">${esc(i.name)}</div>
      <div class="row"><span class="pr grow">${eur(i.price)}</span><span class="tag">${s.soldOut[i.id] ? 'sold out' : i.groups?.length ? 'options' : ''}</span></div></button>`).join('')}</div></div>${orderSide('order')}`;
}

function addItem(itemId) {
  const o = currentOrder(); const item = itemById(itemId);
  if (!o || !item) return;
  if (item.groups?.length) return openModifiers(item);
  pushLine(o, item, { sel: [] });
}
function pushLine(o, item, { sel, qty = 1, note = '' }) {
  try {
    const line = C.buildLine(cfg(), item, { lineId: uid(device), qty, sel, note });
    // merge with an identical pending line (same item, same options, no note)
    const same = o.lines.find((l) => l.status === 'pending' && l.itemId === item.id && l.mods === line.mods && !l.note && !note && !l.seat);
    if (same) return act('line.update', { orderId: o.id, lineId: same.lineId, qty: same.qty + qty });
    act('lines.add', { orderId: o.id, lines: [line] });
  } catch (err) { toast(err.message, 'err'); }
}

function openModifiers(item) {
  const menu = cfg().menu;
  const groupHtml = (gids, sel, path) => gids.map((gid) => {
    const g = menu.modifierGroups[gid];
    const chosen = sel.filter((x) => x.g === gid);
    const rule = g.min === 1 && g.max === 1 ? 'choose 1' : g.min ? `choose ${g.min}–${g.max}` : `optional, up to ${g.max}`;
    return `<div class="mod-group"><div class="gname">${esc(g.name)} <span>${rule}</span></div><div class="opts">${g.options.map((op) => {
      const on = chosen.some((x) => x.o === op.id);
      return `<button class="opt ${on ? 'on' : ''}" data-act="mod" data-path="${esc(path)}" data-g="${gid}" data-o="${op.id}">${esc(op.name)}${op.price ? `<span class="pp">${op.price > 0 ? '+' : ''}${eur(op.price).replace('€ ', '')}</span>` : ''}</button>`;
    }).join('')}</div>${chosen.map((x, i) => {
      const op = g.options.find((o2) => o2.id === x.o);
      return op?.groups?.length ? `<div class="nested">${groupHtml(op.groups, x.sub || (x.sub = []), path + '/' + sel.indexOf(x))}</div>` : '';
    }).join('')}</div>`;
  }).join('');
  openModal((m) => {
    const errs = C.validateMods(menu, item.groups, m.sel);
    const price = (item.price + C.modsPrice(menu, m.sel)) * m.qty;
    return `<div class="modal-title">${esc(item.name)}</div><div class="modal-sub">${eur(item.price)} · ${esc(cfg().stations[item.station] || item.station)}</div>
      ${groupHtml(item.groups, m.sel, '')}
      <div class="mod-group"><div class="gname">Note for the kitchen</div><input id="mod-note" value="${esc(m.note)}" placeholder="e.g. no sesame, allergy" autocomplete="off"></div>
      <div class="errors">${esc(errs[0] || '')}</div>
      <div class="row"><button class="mini" data-act="mqty" data-d="-1" style="height:48px;width:48px">−</button><span class="mono" style="min-width:30px;text-align:center">${m.qty}</span><button class="mini" data-act="mqty" data-d="1" style="height:48px;width:48px">+</button>
      <button class="btn grow" data-act="modal-close">Cancel</button><button class="btn grow primary" data-act="mod-add" ${errs.length ? 'disabled' : ''}>Add ${eur(price)}</button></div>`;
  }, { item, sel: [], qty: 1, note: '' });
}
function selAt(sel, path) {
  // path like "" or "/0/1": index into chosen entries, descending through .sub
  let cur = sel;
  for (const p of path.split('/').filter(Boolean)) cur = cur[Number(p)].sub;
  return cur;
}
function toggleMod(path, gid, oid) {
  const m = modalState; m.note = $('mod-note')?.value ?? m.note;
  const list = selAt(m.sel, path);
  const g = cfg().menu.modifierGroups[gid];
  const idx = list.findIndex((x) => x.g === gid && x.o === oid);
  if (idx >= 0) list.splice(idx, 1);
  else {
    const inGroup = list.filter((x) => x.g === gid);
    if (g.max === 1 && inGroup.length) list.splice(list.indexOf(inGroup[0]), 1);
    else if (inGroup.length >= g.max) { toast(`${g.name}: at most ${g.max}`, 'err'); return; }
    list.push({ g: gid, o: oid, sub: [] });
  }
  renderModal();
}

// ---------- KITCHEN ----------
function renderKitchen() {
  const c = cfg(); const s = S();
  const stations = Object.keys(c.stations);
  const filt = ui.kdsStations.length ? ui.kdsStations : stations;
  const all = Object.values(s.tickets).filter((t) => t.status !== 'served' && filt.includes(t.station));
  all.sort((a, b) => (a.held - b.held) || ((a.firedAt || a.createdAt) < (b.firedAt || b.createdAt) ? -1 : 1));
  const served = Object.values(s.tickets).filter((t) => t.status === 'served' && filt.includes(t.station)).sort((a, b) => (a.times.served < b.times.served ? 1 : -1));
  const n = (st) => all.filter((t) => t.status === st && !t.held).length;
  const label = { new: 'Start', preparing: 'Ready', ready: 'Served' };
  const warn = c.kdsWarnMinutes || 12; const late = c.kdsLateMinutes || 20;
  return `<div class="pane"><div class="kds-top">${stations.map((k) => `<button class="chip ${ui.kdsStations.includes(k) ? 'active' : ''}" data-act="kds-station" data-id="${k}">${esc(c.stations[k])}</button>`).join('')}
    <span class="grow"></span><span class="muted">New <b class="mono">${n('new')}</b> · Cooking <b class="mono">${n('preparing')}</b> · Ready <b class="mono">${n('ready')}</b></span>
    ${served.length ? '<button class="btn sm ghost" data-act="recall">Recall last</button>' : ''}
    <button class="btn sm ghost" data-act="soldout">Sold out…</button></div>
    ${all.length ? `<div class="tickets">${all.map((t) => {
      const m = mins(t.firedAt || t.createdAt);
      const cls = t.held ? 'held' : t.status;
      return `<div class="ticket ${cls} ${!t.held && t.status !== 'ready' && m >= late ? 'late' : ''}">
        <div class="tk-head"><div><div class="tk-label">${esc(t.label)}</div><div class="tk-meta">${esc(c.stations[t.station] || t.station)} · ${esc(c.courses[t.course] || (t.course === 0 ? 'Drinks' : 'Course ' + t.course))}</div></div>
        <div style="text-align:right"><div class="tk-meta" style="color:${t.held ? 'var(--text3)' : m >= late ? 'var(--red)' : m >= warn ? 'var(--orange)' : 'var(--text2)'}" data-since="${t.firedAt || t.createdAt}">${t.held ? 'held' : m + ' min'}</div><span class="chip-st">${t.held ? 'wait' : t.status}</span></div></div>
        <div class="tk-body">${t.lines.map((l) => `<div class="tk-line ${l.void ? 'void' : ''}"><b class="mono">${l.qty}×</b> ${esc(l.name)}${l.seat ? ` <span class="dim">· s${l.seat}</span>` : ''}${l.mods ? `<div class="md">${esc(l.mods)}</div>` : ''}${l.note ? `<div class="nt">! ${esc(l.note)}</div>` : ''}</div>`).join('')}</div>
        <div class="tk-foot"><button class="bump" data-act="bump" data-id="${t.id}" ${t.held ? 'disabled' : ''}>${t.held ? 'Waiting for fire' : label[t.status]}</button></div></div>`;
    }).join('')}</div>` : '<div class="empty">No open tickets</div>'}</div>`;
}

function soldOutModal() {
  openModal(() => {
    const s = S();
    return `<div class="modal-title">Sold out</div><div class="modal-sub">Tap to switch an item off or on for everyone.</div>
      <div class="opts">${cfg().menu.items.map((i) => `<button class="opt ${s.soldOut[i.id] ? 'on' : ''}" data-act="toggle-86" data-id="${i.id}">${esc(i.name)}${s.soldOut[i.id] ? ' <span class="pp">OUT</span>' : ''}</button>`).join('')}</div>
      <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Done</button></div>`;
  }, {}, true);
}

// ---------- PAYMENT ----------
function openPay() {
  const o = currentOrder(); if (!o) return;
  const amountPaid = o.payments.some((p) => !p.pick);
  openModal(renderPay, { orderId: o.id, mode: 'full', method: 'card', tip: 0, tendered: '', ways: Math.max(2, o.covers || 2), pick: {}, seat: null, itemsAllowed: !amountPaid, printServer: false }, true);
}
function payAmount(m, o) {
  const c = cfg(); const t = C.orderTotals(c, o);
  if (m.mode === 'split') return Math.ceil(t.due / Math.max(1, m.ways));
  if (m.mode === 'items' || m.mode === 'seat') return C.itemsAmount(c, o, m.pick).amount;
  return t.due;
}
function renderPay(m) {
  const c = cfg(); const o = S().orders[m.orderId];
  if (!o || o.status !== 'open') return `<div class="modal-title">Order closed</div><div class="row"><button class="btn grow" data-act="modal-close">Close</button></div>`;
  const t = C.orderTotals(c, o);
  const amount = payAmount(m, o);
  const unpaid = o.lines.filter((l) => l.status !== 'void' && l.qty > (l.paidQty || 0));
  const seats = [...new Set(unpaid.map((l) => l.seat).filter(Boolean))].sort((a, b) => a - b);
  const modes = [['full', 'Full bill'], ['split', 'Split equally'], ...(m.itemsAllowed ? [['items', 'By item'], ...(seats.length ? [['seat', 'By seat']] : [])] : [])];
  let body = '';
  if (m.mode === 'split') body = `<div class="row" style="justify-content:center;margin:6px 0"><span class="muted">People left to pay</span><button class="mini" data-act="ways" data-d="-1" style="height:44px;width:44px">−</button><b class="mono" style="font-size:20px">${m.ways}</b><button class="mini" data-act="ways" data-d="1" style="height:44px;width:44px">+</button></div>`;
  if (m.mode === 'items') body = `<div class="col" style="max-height:220px;overflow:auto">${unpaid.map((l) => { const left = l.qty - (l.paidQty || 0); const q = m.pick[l.lineId] || 0; return `<div class="row"><span class="grow">${esc(l.name)} <span class="dim">${esc(l.mods)}</span></span><span class="mono dim">${eur(l.unit)}</span><button class="mini" data-act="pick" data-line="${l.lineId}" data-d="-1">−</button><b class="mono">${q}/${left}</b><button class="mini" data-act="pick" data-line="${l.lineId}" data-d="1">+</button></div>`; }).join('')}</div>`;
  if (m.mode === 'seat') body = `<div class="opts">${seats.map((s) => `<button class="opt ${m.seat === s ? 'on' : ''}" data-act="pay-seat" data-seat="${s}">Seat ${s}</button>`).join('')}</div>`;
  const tipOpts = [0, Math.round(amount * 0.05), Math.round(amount * 0.1), (Math.ceil((amount + 1) / 500) * 500) - amount];
  const tendered = C.toCents(m.tendered || 0);
  const change = m.method === 'cash' && tendered ? tendered - amount - m.tip : 0;
  return `<div class="row"><div class="grow"><div class="modal-title">Pay · ${o.tableId != null ? 'Table ' + o.tableId : esc(o.name || 'Takeaway')}</div>
      <div class="modal-sub">Bill ${eur(t.total)}${t.paid ? ` · paid ${eur(t.paid)} · left ${eur(t.due)}` : ''}</div></div></div>
    <div class="opts">${modes.map(([k, l]) => `<button class="opt ${m.mode === k ? 'on' : ''}" data-act="pay-mode" data-mode="${k}">${l}</button>`).join('')}</div>
    <div style="margin-top:10px">${body}</div>
    <div class="big-amount">${eur(amount)}${m.tip ? `<span class="muted" style="font-size:16px"> + tip ${eur(m.tip)}</span>` : ''}</div>
    <div class="h-label">Method</div><div class="opts">${[['card', 'Card'], ['cash', 'Cash'], ['qr', 'QR / app']].map(([k, l]) => `<button class="opt ${m.method === k ? 'on' : ''}" data-act="pay-method" data-m="${k}">${l}</button>`).join('')}</div>
    <div class="h-label">Tip</div><div class="opts">${tipOpts.map((v, i) => `<button class="opt ${m.tip === v ? 'on' : ''}" data-act="pay-tip" data-v="${v}">${['None', '5%', '10%', 'Round up'][i]} ${v ? `<span class="pp">${eur(v)}</span>` : ''}</button>`).join('')}<button class="opt" data-act="pay-tip-custom">Other</button></div>
    ${m.method === 'cash' ? `<div class="h-label">Cash given</div><div class="row"><input id="tendered" inputmode="decimal" value="${esc(m.tendered)}" placeholder="0,00">${[2000, 5000, 10000].map((v) => `<button class="btn sm" data-act="tender" data-v="${v}">${eur(v)}</button>`).join('')}</div>
      ${tendered ? `<div class="big-amount" style="font-size:22px;color:${change < 0 ? 'var(--red)' : 'var(--green)'}">Change ${eur(Math.max(0, change))}</div>` : ''}` : ''}
    ${m.method === 'card' ? '<div class="note" style="margin-top:10px">Take the payment on the card terminal first, then confirm here. (Terminal link: next phase.)</div>' : ''}
    <label class="row" style="margin-top:12px"><input type="checkbox" style="width:auto" data-act="print-toggle" ${m.printServer ? 'checked' : ''}> <span class="muted">Print receipt on the receipt printer</span></label>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button>
      <button class="btn grow green" data-act="charge" ${amount > 0 && change >= 0 ? '' : 'disabled'}>Confirm ${eur(amount + m.tip)}</button></div>`;
}
function charge() {
  const m = modalState; const o = S().orders[m.orderId];
  if (m.method === 'cash') m.tendered = $('tendered')?.value || m.tendered;
  const amount = payAmount(m, o);
  try {
    const pm = C.preparePayment(cfg(), S(), {
      orderId: o.id, device, staff: ctx().staff, method: m.method, tip: m.tip, tendered: C.toCents(m.tendered || 0),
      amount: m.mode === 'items' || m.mode === 'seat' ? undefined : amount,
      pick: m.mode === 'items' || m.mode === 'seat' ? m.pick : undefined,
      at: new Date().toISOString(), paymentId: uid(device),
    });
    const e = act('payment.add', { ...pm, print: m.printServer });
    if (!e) return;
    const still = S().orders[o.id]?.status === 'open';
    showReceipt(pm.receipt, pm.change, still);
    if (!still && ui.tableId != null) { /* table freed */ }
  } catch (err) { toast(err.message, 'err'); }
}
function receiptText(r) {
  const c = cfg(); const L = []; const W = 40;
  const cols = (a, b) => a.slice(0, W - b.length - 1).padEnd(W - b.length) + b;
  L.push(c.location.name, c.location.address, 'BTW ' + c.location.vatNo, '-'.repeat(W), `Ticket ${r.no}`, new Date(r.at).toLocaleString('nl-BE'), (r.table != null ? 'Tafel ' + r.table : 'Afhaal') + ' · ' + staffName(r.staff), '-'.repeat(W));
  for (const l of r.lines) { L.push(cols(`${l.qty} x ${l.name}`, eur(l.qty * l.unit).replace('€ ', ''))); if (l.mods) L.push('   ' + l.mods); }
  L.push('-'.repeat(W));
  if (r.partial) { L.push(cols('Totaal rekening', eur(r.orderTotal)), cols('Dit deel', eur(r.amount))); }
  L.push(cols('TOTAAL', eur(r.amount)));
  if (r.tip) L.push(cols('Fooi', eur(r.tip)));
  L.push(cols('Betaald (' + r.method + ')', eur(r.amount + (r.tip || 0))), '-'.repeat(W), 'BTW%       Excl.       BTW       Incl.');
  for (const b of r.byRate) L.push(`${String(b.rate).padStart(3)}% ${eur(b.net).padStart(11)} ${eur(b.vat).padStart(9)} ${eur(b.gross).padStart(11)}`);
  L.push('-'.repeat(W));
  if (c.fiscalMode !== 'certified') L.push('GEEN GELDIG BTW-KASTICKET', 'Testmodus / niet-gecertificeerd');
  L.push('Hash ' + r.hash.slice(0, 16));
  return L.join('\n');
}
function showReceipt(r, change, still) {
  openModal(() => `<div class="modal-title">Paid ${eur(r.amount + (r.tip || 0))}</div>
    <div class="modal-sub">${change > 0 ? `Give back <b>${eur(change)}</b> · ` : ''}${still ? 'Part of the bill is still open.' : 'Bill closed, table is free.'}</div>
    <div class="receipt">${esc(receiptText(r))}</div>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="print-receipt">Print here</button>
    ${still ? '<button class="btn grow primary" data-act="pay-again">Next payment</button>' : '<button class="btn grow primary" data-act="modal-close">Done</button>'}</div>`, { receipt: r });
  if (!still) { ui.tableId = null; ui.orderId = null; }
}
function printText(text) {
  if (globalThis.TF_DEMO) { // the demo page cannot print: show what would come out of the printer
    openModal(() => `<div class="modal-title">Printout</div><div class="receipt">${esc(text)}</div><div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button></div>`);
    return;
  }
  $('print-area').textContent = text; window.print();
}

// ---------- REPORTS ----------
function reportHtml(rep, title, live) {
  const c = cfg();
  const hours = Object.keys(rep.hourly).map(Number);
  const hmin = hours.length ? Math.min(...hours) : 17; const hmax = hours.length ? Math.max(...hours) : 22;
  const range = []; for (let h = hmin; h <= hmax; h++) range.push(h);
  const maxV = Math.max(1, ...Object.values(rep.hourly));
  const vatTotal = rep.byRate.reduce((a, b) => a + b.vat, 0);
  return `<div class="row wrap" style="margin-bottom:12px"><div class="grow"><div style="font-size:18px;font-weight:600">${esc(title)}</div><div class="muted">Business day ${rep.day}${rep.openedAt ? ' · opened ' + new Date(rep.openedAt).toLocaleString('nl-BE') : ''}${rep.closedAt ? ' · closed ' + new Date(rep.closedAt).toLocaleString('nl-BE') : ''}</div></div>
    ${live ? `<button class="btn sm" data-act="export-csv">Export CSV</button><button class="btn sm" data-act="print-x">Print X</button><button class="btn sm red" data-act="close-day">Close day (Z)</button>` : `<button class="btn sm" data-act="print-z" data-z="${rep.zNo}">Print Z</button><button class="btn sm ghost" data-act="report-live">Back to today</button>`}</div>
    ${rep.chainProblems?.length ? `<div class="warn" style="margin-bottom:12px">Receipt chain problems: ${esc(rep.chainProblems.join('; '))}</div>` : ''}
    <div class="kpis"><div class="kpi"><div class="l">Sales incl. VAT</div><div class="v">${eur(rep.gross)}</div></div>
      <div class="kpi"><div class="l">Receipts</div><div class="v">${rep.receipts}</div></div>
      <div class="kpi"><div class="l">Covers</div><div class="v">${rep.covers}</div></div>
      <div class="kpi"><div class="l">Per cover</div><div class="v">${eur(rep.avgPerCover)}</div></div>
      <div class="kpi"><div class="l">Tips</div><div class="v">${eur(rep.tips)}</div></div>
      <div class="kpi"><div class="l">Voids</div><div class="v">${rep.voids.count} <span style="font-size:13px" class="muted">${eur(rep.voids.amount)}</span></div></div></div>
    <div class="grid2"><div class="card"><div class="h-label">VAT</div><table class="t"><tr><th>Rate</th><th class="n">Excl.</th><th class="n">VAT</th><th class="n">Incl.</th></tr>
      ${rep.byRate.map((b) => `<tr><td>${b.rate}%</td><td class="n">${eur(b.net)}</td><td class="n">${eur(b.vat)}</td><td class="n">${eur(b.gross)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td class="n">${eur(rep.gross - vatTotal)}</td><td class="n">${eur(vatTotal)}</td><td class="n"><b>${eur(rep.gross)}</b></td></tr></table></div>
    <div class="card"><div class="h-label">Payments</div><table class="t"><tr><th>Method</th><th class="n">#</th><th class="n">Amount</th><th class="n">Tips</th></tr>
      ${rep.byMethod.map((m) => `<tr><td>${esc(m.method)}</td><td class="n">${m.count}</td><td class="n">${eur(m.amount)}</td><td class="n">${eur(m.tips)}</td></tr>`).join('') || '<tr><td colspan="4" class="dim">No payments yet</td></tr>'}</table>
      <div class="dim" style="font-size:12px;margin-top:8px">Receipts ${esc(rep.firstReceipt || '–')} to ${esc(rep.lastReceipt || '–')}</div></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Sales per hour</div><div class="bars">${range.map((h) => `<div class="b" style="height:${Math.round(((rep.hourly[h] || 0) / maxV) * 100)}%" title="${h}:00 ${eur(rep.hourly[h] || 0)}"></div>`).join('')}</div>
      <div class="bars-l">${range.map((h) => `<span>${h}</span>`).join('')}</div></div>
    <div class="card"><div class="h-label">Top dishes</div><table class="t">${rep.topItems.map((i) => `<tr><td>${esc(i.name)}</td><td class="n">${i.qty}</td><td class="n">${eur(i.amount)}</td></tr>`).join('') || '<tr><td class="dim">No sales yet</td></tr>'}</table></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Staff</div><table class="t"><tr><th>Name</th><th class="n">Receipts</th><th class="n">Sales</th><th class="n">Tips</th></tr>
      ${rep.perStaff.map((p) => `<tr><td>${esc(staffName(p.staff))}</td><td class="n">${p.receipts}</td><td class="n">${eur(p.amount)}</td><td class="n">${eur(p.tips)}</td></tr>`).join('')}</table>
      ${rep.shifts.length ? `<div class="h-label">Hours</div><table class="t">${rep.shifts.map((sh) => `<tr><td>${esc(staffName(sh.staff))}</td><td>${hm(sh.in)}–${hm(sh.out)}</td><td class="n">${(sh.workedMs / 3600e3).toFixed(2)} h</td></tr>`).join('')}</table>` : ''}</div>
    <div class="card"><div class="h-label">Cash drawers</div>${rep.drawers.length ? `<table class="t"><tr><th>Device</th><th class="n">Expected</th><th class="n">Counted</th><th class="n">Diff.</th></tr>${rep.drawers.map((d) => `<tr><td>${esc(d.device)}</td><td class="n">${eur(d.expected)}</td><td class="n">${eur(d.counted)}</td><td class="n" style="color:${d.variance ? 'var(--orange)' : 'var(--green)'}">${eur(d.variance)}</td></tr>`).join('')}</table>` : '<div class="dim">No drawer closed yet</div>'}</div></div>`;
}
function renderReports() {
  const s = S();
  let html = '<div class="pane">';
  if (cfg().fiscalMode !== 'certified') html += '<div class="warn" style="margin-bottom:12px">Training mode: these are management reports, not the official GKS Z-reports. A certified cash register is still required for VAT in Belgian horeca.</div>';
  if (ui.reportView != null) {
    const z = s.zReports.find((x) => x.zNo === ui.reportView);
    html += z ? reportHtml(z, `Z-report ${z.zNo}`, false) : '';
  } else {
    html += reportHtml(C.buildReport(cfg(), s), 'X-report (today, live)', true);
  }
  if (s.zReports.length) html += `<div class="card"><div class="h-label">Closed days</div><div class="opts">${s.zReports.slice(-30).reverse().map((z) => `<button class="opt" data-act="view-z" data-z="${z.zNo}">Z${z.zNo} · ${new Date(z.closedAt).toLocaleDateString('nl-BE')} · ${eur(z.gross)}</button>`).join('')}</div></div>`;
  return html + '</div>';
}
function reportText(rep, title) {
  const L = [cfg().location.name, title, `Dag ${rep.day}${rep.closedAt ? ' gesloten ' + new Date(rep.closedAt).toLocaleString('nl-BE') : ''}`, '-'.repeat(40)];
  L.push(`Omzet incl. BTW   ${eur(rep.gross)}`, `Tickets           ${rep.receipts} (${rep.firstReceipt || '-'} .. ${rep.lastReceipt || '-'})`, `Couverts          ${rep.covers}`, `Fooien            ${eur(rep.tips)}`, `Annulaties        ${rep.voids.count} / ${eur(rep.voids.amount)}`, '-'.repeat(40), 'BTW%       Excl.       BTW       Incl.');
  for (const b of rep.byRate) L.push(`${String(b.rate).padStart(3)}% ${eur(b.net).padStart(11)} ${eur(b.vat).padStart(9)} ${eur(b.gross).padStart(11)}`);
  L.push('-'.repeat(40));
  for (const m of rep.byMethod) L.push(`${m.method.padEnd(8)} ${String(m.count).padStart(4)}  ${eur(m.amount).padStart(12)}`);
  if (cfg().fiscalMode !== 'certified') L.push('-'.repeat(40), 'Beheersrapport, geen fiscaal Z-rapport');
  return L.join('\n');
}
function exportCsv() {
  const s = S(); const rows = [['receipt', 'time', 'table', 'staff', 'method', 'amount', 'tip', 'vat_rate', 'net', 'vat', 'gross', 'hash']];
  for (const r of s.receipts) for (const b of r.byRate) rows.push([r.no, r.at, r.table ?? 'takeaway', staffName(r.staff), r.method, (r.amount / 100).toFixed(2), ((r.tip || 0) / 100).toFixed(2), b.rate, (b.net / 100).toFixed(2), (b.vat / 100).toFixed(2), (b.gross / 100).toFixed(2), r.hash]);
  const csv = rows.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(';')).join('\n');
  download(`tableflow-day${s.day.no}-receipts.csv`, csv);
}

// ---------- STAFF & CASH ----------
function renderStaff() {
  const s = S(); const c = cfg();
  const dr = s.drawers[device];
  const cash = dr ? C.cashTaken(s, device, dr.openedAt) : 0;
  return `<div class="pane"><div class="grid2"><div class="card"><div class="h-label">Clock in / out</div><table class="t">${c.staff.map((st) => {
      const cl = s.clock[st.id];
      const state = !cl ? 'Off' : cl.breakStart ? `On break since ${hm(cl.breakStart)}` : `In since ${hm(cl.in)}`;
      return `<tr><td><b>${esc(st.name)}</b><div class="dim" style="font-size:12px">${esc(st.role)}</div></td><td>${state}</td><td class="n">
        ${!cl ? `<button class="btn sm" data-act="clock" data-ev="clock.in" data-staff="${st.id}">Clock in</button>` : `${cl.breakStart ? `<button class="btn sm" data-act="clock" data-ev="break.end" data-staff="${st.id}">End break</button>` : `<button class="btn sm" data-act="clock" data-ev="break.start" data-staff="${st.id}">Break</button>`} <button class="btn sm" data-act="clock" data-ev="clock.out" data-staff="${st.id}">Clock out</button>`}</td></tr>`;
    }).join('')}</table>
    <div class="dim" style="font-size:12px;margin-top:8px">Each person confirms with their own PIN. A manager can confirm for anyone.</div></div>
    <div class="card"><div class="h-label">Cash drawer · ${esc(device)}</div>
      ${dr ? `<div class="totals"><div class="tr"><span>Opened</span><span>${hm(dr.openedAt)} by ${esc(staffName(dr.by))}</span></div><div class="tr"><span>Float</span><span class="mono">${eur(dr.float)}</span></div><div class="tr"><span>Cash taken (incl. tips)</span><span class="mono">${eur(cash)}</span></div><div class="tr grand"><span>Expected in drawer</span><span>${eur(dr.float + cash)}</span></div></div>
        <button class="btn primary block" style="margin-top:12px" data-act="drawer-close">Count and close drawer</button>`
      : '<div class="muted">Drawer is closed.</div><button class="btn primary block" style="margin-top:12px" data-act="drawer-open">Open drawer with float</button>'}</div></div>
    ${s.clockLog.length ? `<div class="card"><div class="h-label">Today's finished shifts</div><table class="t">${s.clockLog.map((x) => `<tr><td>${esc(staffName(x.staff))}</td><td>${hm(x.in)}–${hm(x.out)}</td><td class="n">break ${Math.round(x.breakMs / 60000)} min</td><td class="n">${(x.workedMs / 3600e3).toFixed(2)} h</td></tr>`).join('')}</table></div>` : ''}</div>`;
}

// ---------- SETTINGS ----------
function renderSettings() {
  const c = cfg(); const s = S();
  const errs = (s.errors || []).slice(-5).reverse();
  return `<div class="pane"><div class="grid2"><div class="card"><div class="h-label">This device</div>
      <div class="col"><label class="muted">Device name (used in receipt numbers)</label><div class="row"><input id="dev-name" value="${esc(device)}" maxlength="8"><button class="btn sm" data-act="dev-rename">Save</button></div>
      <label class="row"><input type="checkbox" style="width:auto" data-act="kds-mode" ${ui.kdsMode ? 'checked' : ''}> <span>Use this device as a kitchen screen (no login, kitchen only)</span></label>
      <div class="muted" style="font-size:12px">Stations shown on the kitchen screen are picked on the Kitchen tab.</div></div></div>
    <div class="card"><div class="h-label">Sync</div>
      <div class="muted">${store.mode === 'server' ? `Connected to the TableFlow server · ${store.online ? 'online' : 'offline'} · ${store.outbox.length} waiting · event ${store.base.seq}` : 'This device works on its own (no server). Data stays on this tablet.'}</div>
      <div class="row wrap" style="margin-top:10px">${store.mode === 'server' ? '<button class="btn sm" data-act="mode-local">Work without server</button>' : '<button class="btn sm" data-act="mode-server">Look for server</button>'}
      <button class="btn sm" data-act="set-key">Server key</button></div></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Printers</div><div class="muted" style="font-size:13px">Set printer addresses on the server in data/printers.json. Test each one here.</div>
      <div class="opts" style="margin-top:10px">${[...Object.keys(c.stations), 'receipt'].map((k) => `<button class="opt" data-act="print-test" data-t="${k}">${esc(c.stations[k] || 'Receipt')}</button>`).join('')}</div></div>
    <div class="card"><div class="h-label">Data</div><div class="row wrap"><button class="btn sm" data-act="export-all">Export everything (JSON)</button><button class="btn sm red" data-act="reset-device">Reset this device</button></div>
      <div class="dim" style="font-size:12px;margin-top:8px">TableFlow ${C.VERSION} · ${esc(c.location.name)} · fiscal mode: ${esc(c.fiscalMode)}</div></div></div>
    ${errs.length ? `<div class="card"><div class="h-label">Last rejected actions</div>${errs.map((e) => `<div class="dim" style="font-size:12px">${esc(e.type)}: ${esc(e.msg)}</div>`).join('')}</div>` : ''}
    <div class="note">${esc(c.fiscalNote || '')}</div></div>`;
}

// ---------- render ----------
const PANELS = { floor: renderFloor, order: renderOrder, kitchen: renderKitchen, reports: renderReports, staff: renderStaff, settings: renderSettings };
function render() {
  if (!store.config) return;
  if (!tabs().some(([k]) => k === ui.tab)) ui.tab = tabs()[0][0];
  LS.set('tab', ui.tab);
  renderTop();
  const scroll = document.querySelector('.pane')?.scrollTop || 0;
  const sideScroll = document.querySelector('.side-body')?.scrollTop || 0;
  $('main').innerHTML = PANELS[ui.tab]();
  const p = document.querySelector('.pane'); if (p) p.scrollTop = scroll;
  const sb = document.querySelector('.side-body'); if (sb) sb.scrollTop = sideScroll;
  renderLock();
  if (modalState) renderModal();
}

// ---------- actions ----------
const A = {
  'tab': (d) => { ui.tab = d.tab; ui.reportView = null; render(); },
  'lock': () => { if (ui.kdsMode) return; ui.user = null; render(); },
  'lpin': (d) => lockKey(d.k),
  'mpin': (d) => modalPinKey(d.k),
  'modal-close': () => { closeModal(); render(); },
  'modal-ok': () => { const fn = modalState.onOk; closeModal(); fn(); render(); },
  'prompt-ok': () => { const v = $('prompt-in').value; const fn = modalState.onOk; closeModal(); fn(v); render(); },
  'table': (d) => { ui.tableId = Number(d.id); ui.orderId = null; render(); },
  'open-order': (d) => { ui.tableId = null; ui.orderId = d.id; render(); },
  'open-table': () => {
    const t = cfg().tables.find((x) => x.id === ui.tableId);
    openModal(() => `<div class="modal-title">Open table ${t.id}</div><div class="modal-sub">How many guests?</div>
      <div class="opts">${Array.from({ length: Math.max(t.seats + 2, 6) }, (_, i) => i + 1).map((n) => `<button class="opt" data-act="covers-pick" data-n="${n}" style="min-width:56px">${n}</button>`).join('')}</div>
      <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button></div>`, { open: true });
  },
  'covers-pick': (d) => {
    const n = Number(d.n); const isOpen = modalState?.open; closeModal();
    if (isOpen) { const id = uid(device); if (act('order.open', { orderId: id, tableId: ui.tableId, covers: n })) { ui.orderId = id; ui.tab = 'order'; } }
    else { const o = currentOrder(); if (o) act('order.covers', { orderId: o.id, covers: n }); }
    render();
  },
  'covers': () => { const o = currentOrder(); openModal(() => `<div class="modal-title">Covers</div><div class="opts">${Array.from({ length: 12 }, (_, i) => i + 1).map((n) => `<button class="opt ${o.covers === n ? 'on' : ''}" data-act="covers-pick" data-n="${n}" style="min-width:56px">${n}</button>`).join('')}</div><div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button></div>`); },
  'new-takeaway': () => promptBox('New takeaway', 'Name of the guest (for the kitchen ticket)', { okLabel: 'Start', onOk: (name) => { const id = uid(device); if (act('order.open', { orderId: id, tableId: null, orderType: 'takeaway', name: name.trim() || 'Takeaway' })) { ui.tableId = null; ui.orderId = id; ui.tab = 'order'; } } }),
  'reserve': () => act('table.reserve', { tableId: ui.tableId, reserved: !S().tables[ui.tableId].reserved }),
  'cat': (d) => { ui.cat = d.id; render(); },
  'item': (d) => addItem(d.id),
  'qty': (d) => { const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line); act('line.update', { orderId: o.id, lineId: l.lineId, qty: l.qty + Number(d.d) }); },
  'seat': (d) => { const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line); const max = Math.max(o.covers || 1, 1); act('line.update', { orderId: o.id, lineId: l.lineId, seat: (l.seat || 0) >= max ? 0 : (l.seat || 0) + 1 }); },
  'course': (d) => { const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line); const order = [0, 1, 2, 3]; act('line.update', { orderId: o.id, lineId: l.lineId, course: order[(order.indexOf(l.course) + 1) % order.length] }); },
  'note': (d) => { const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line); promptBox('Note for the kitchen', l.name, { value: l.note, onOk: (v) => act('line.update', { orderId: o.id, lineId: l.lineId, note: v.trim() }) }); },
  'void': (d) => {
    const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line);
    promptBox(`Void ${l.qty}× ${l.name}`, 'Reason (kept in the report)', { okLabel: 'Void', onOk: (reason) => {
      if (!reason.trim()) return toast('A reason is needed', 'err');
      requireManager('void ' + l.name, (mgr) => { act('line.void', { orderId: o.id, lineId: l.lineId, reason: reason.trim(), approvedBy: mgr.id }); render(); });
    } });
  },
  'send': () => {
    const o = currentOrder(); if (!o) return;
    if (act('order.send', { orderId: o.id })) { toast('Sent to the kitchen', 'ok'); }
  },
  'fire': (d) => { const o = currentOrder(); if (act('order.fire', { orderId: o.id, course: Number(d.course) })) toast('Fired', 'ok'); },
  'move': () => {
    const o = currentOrder();
    const free = cfg().tables.filter((t) => !S().tables[t.id].orderId);
    openModal(() => `<div class="modal-title">Move to table</div><div class="opts">${free.map((t) => `<button class="opt" data-act="move-to" data-id="${t.id}" style="min-width:56px">${t.id}</button>`).join('')}</div><div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button></div>`, { orderId: o.id });
  },
  'move-to': (d) => { const id = modalState.orderId; closeModal(); if (act('order.move', { orderId: id, toTable: Number(d.id) })) ui.tableId = Number(d.id); render(); },
  'cancel-order': () => { const o = currentOrder(); confirmBox('Cancel this order?', 'Nothing was sent or paid, so it is removed.', 'Cancel order', () => { if (act('order.cancel', { orderId: o.id })) { ui.orderId = null; } }, true); },
  'pay': () => openPay(),
  'pay-again': () => { closeModal(); openPay(); },
  'pay-mode': (d) => { modalState.mode = d.mode; modalState.pick = {}; modalState.seat = null; modalState.tip = 0; renderModal(); },
  'pay-method': (d) => { modalState.method = d.m; renderModal(); },
  'pay-tip': (d) => { modalState.tip = Number(d.v); renderModal(); },
  'pay-tip-custom': () => { if ($('tendered')) modalState.tendered = $('tendered').value; tipInline(); },
  'ways': (d) => { modalState.ways = Math.max(1, modalState.ways + Number(d.d)); renderModal(); },
  'pick': (d) => { const m = modalState; const o = S().orders[m.orderId]; const l = o.lines.find((x) => x.lineId === d.line); const left = l.qty - (l.paidQty || 0); m.pick[d.line] = Math.max(0, Math.min(left, (m.pick[d.line] || 0) + Number(d.d))); if (!m.pick[d.line]) delete m.pick[d.line]; renderModal(); },
  'pay-seat': (d) => { const m = modalState; const o = S().orders[m.orderId]; m.seat = Number(d.seat); m.pick = {}; o.lines.filter((l) => l.seat === m.seat && l.status !== 'void').forEach((l) => { const left = l.qty - (l.paidQty || 0); if (left > 0) m.pick[l.lineId] = left; }); renderModal(); },
  'tender': (d) => { modalState.tendered = (Number(d.v) / 100).toFixed(2).replace('.', ','); renderModal(); },
  'print-toggle': (d, el) => { modalState.printServer = el.checked; },
  'charge': () => charge(),
  'print-receipt': () => printText(receiptText(modalState.receipt)),
  'bump': (d) => act('ticket.bump', { ticketId: d.id }),
  'recall': () => { const t = Object.values(S().tickets).filter((x) => x.status === 'served').sort((a, b) => (a.times.served < b.times.served ? 1 : -1))[0]; if (t) act('ticket.recall', { ticketId: t.id }); },
  'kds-station': (d) => { const i = ui.kdsStations.indexOf(d.id); if (i >= 0) ui.kdsStations.splice(i, 1); else ui.kdsStations.push(d.id); LS.set('kdsStations', ui.kdsStations); render(); },
  'soldout': () => soldOutModal(),
  'toggle-86': (d) => { act('item.soldout', { itemId: d.id, soldOut: !S().soldOut[d.id] }); renderModal(); },
  'export-csv': () => exportCsv(),
  'print-x': () => printText(reportText(C.buildReport(cfg(), S()), 'X-RAPPORT')),
  'print-z': (d) => { const z = S().zReports.find((x) => x.zNo === Number(d.z)); if (z) printText(reportText(z, 'Z-RAPPORT ' + z.zNo)); },
  'view-z': (d) => { ui.reportView = Number(d.z); render(); },
  'report-live': () => { ui.reportView = null; render(); },
  'close-day': () => requireManager('close the day', () => confirmBox('Close the day?', 'This stores the Z-report and starts a new business day. Open orders and open cash drawers block it.', 'Close day', () => {
    const rep = C.buildReport(cfg(), S());
    if (store.mode === 'local') exportCsv();
    if (act('day.close', {})) { toast('Day closed', 'ok'); printText(reportText({ ...rep, closedAt: new Date().toISOString() }, 'Z-RAPPORT ' + rep.day)); }
  }, true)),
  'clock': (d) => {
    const go = () => { act(d.ev, { staff: d.staff }); render(); };
    if (isManager() || ui.user?.id === d.staff) return go();
    pinModal(`${staffName(d.staff)}: confirm`, (st) => { if (st.id === d.staff || ['manager', 'admin'].includes(st.role)) go(); else toast('Wrong person', 'err'); });
  },
  'drawer-open': () => promptBox('Open cash drawer', 'Float (cash in the drawer at the start)', { value: '150,00', inputmode: 'decimal', okLabel: 'Open', onOk: (v) => act('drawer.open', { float: C.toCents(v) }) }),
  'drawer-close': () => promptBox('Close cash drawer', 'Count the cash in the drawer and enter the total', { inputmode: 'decimal', okLabel: 'Close drawer', onOk: (v) => { if (act('drawer.close', { counted: C.toCents(v) })) { const d = S().drawerLog.at(-1); toast(d.variance === 0 ? 'Drawer is exact' : `Difference ${eur(d.variance)}`, d.variance === 0 ? 'ok' : 'err'); } } }),
  'dev-rename': () => { const v = $('dev-name').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''); if (!v) return; if (S().chain[device]?.seq) return toast('This device already made receipts: keep its name', 'err'); LS.set('device', v); location.reload(); },
  'kds-mode': (d, el) => { LS.set('kdsMode', el.checked); location.reload(); },
  'mode-local': () => confirmBox('Work without the server?', 'Only do this if there is no TableFlow server. Waiting events stay on this device.', 'Switch', () => store.setMode('local'), true),
  'mode-server': () => store.setMode('auto'),
  'set-key': () => promptBox('Server key', 'Only needed if the server was started with TF_KEY', { value: store.key, onOk: (v) => { store.setKey(v.trim()); location.reload(); } }),
  'print-test': async (d) => {
    if (store.mode !== 'server') return toast('Printing to printers needs the server', 'err');
    try { const r = await fetch('api/print-test', { method: 'POST', headers: store.headers(), body: JSON.stringify({ target: d.t }) }); const j = await r.json(); toast(j.configured ? 'Test sent' : 'No printer set for this: written to the print log', j.configured ? 'ok' : 'err'); } catch { toast('Server not reachable', 'err'); }
  },
  'export-all': () => download(`tableflow-${device}-${new Date().toISOString().slice(0, 10)}.json`, { device, base: store.base, outbox: store.outbox, config: cfg() }),
  'reset-device': () => requireManager('reset this device', () => confirmBox('Reset this device?', store.outbox.length ? `${store.outbox.length} events are not sent yet and will be lost.` : 'Local data is removed. Server data stays.', 'Reset', () => store.resetDevice(), true)),
  'mod': (d) => toggleMod(d.path, d.g, d.o),
  'mqty': (d) => { modalState.note = $('mod-note')?.value ?? modalState.note; modalState.qty = Math.max(1, modalState.qty + Number(d.d)); renderModal(); },
  'mod-add': () => { const m = modalState; const note = $('mod-note')?.value.trim() || ''; const o = currentOrder(); closeModal(); pushLine(o, m.item, { sel: m.sel, qty: m.qty, note }); render(); },
};
function tipInline() {
  const m = modalState;
  promptBox('Tip', 'Tip amount', { inputmode: 'decimal', okLabel: 'Set tip', onOk: (v) => { const back = { ...m, tip: C.toCents(v) }; openModal(renderPay, back, true); } });
}

document.addEventListener('click', (ev) => {
  ui.lastActivity = Date.now();
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const fn = A[el.dataset.act];
  if (!fn) return;
  if (el.tagName !== 'INPUT') ev.preventDefault();
  try { fn(el.dataset, el); } catch (err) { console.error(err); toast(err.message, 'err'); }
});
document.addEventListener('input', (ev) => { if (ev.target.id === 'tendered' && modalState) { modalState.tendered = ev.target.value; } });
document.addEventListener('change', (ev) => { if (ev.target.id === 'tendered' && modalState) renderModal(); });
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && $('prompt-in') && document.activeElement === $('prompt-in')) A['prompt-ok']();
  if (ev.key === 'Escape' && modalState) A['modal-close']();
});

// ---------- boot ----------
let lastErrCount = 0;
store.on((info) => {
  if (store.lastError) { toast(store.lastError, 'err'); store.lastError = null; }
  for (const e of info.sys || []) if (e.type === 'sys.printError') toast(`Printer ${e.target}: ${e.msg}`, 'err');
  // new tickets ping on the kitchen screen
  if (info.remote && ui.tab === 'kitchen' && info.remote.some((e) => e.type === 'order.send' || e.type === 'order.fire')) beep();
  const n = (store.state.errors || []).length; if (n !== lastErrCount) lastErrCount = n;
  render();
});
function beep() {
  try { const a = new (window.AudioContext || window.webkitAudioContext)(); const o = a.createOscillator(); o.frequency.value = 880; o.connect(a.destination); o.start(); setTimeout(() => { o.stop(); a.close(); }, 180); } catch { /* no audio */ }
}
setInterval(() => {
  $('clock').textContent = new Date().toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' });
  // auto-lock after 5 minutes without a tap (not on the kitchen screen)
  if (ui.user && !ui.kdsMode && Date.now() - ui.lastActivity > (cfg()?.autoLockMinutes || 5) * 60000 && !modalState) { ui.user = null; render(); }
}, 1000);
setInterval(() => { if (!modalState && (ui.tab === 'kitchen' || ui.tab === 'floor')) render(); }, 30000);
window.addEventListener('online', () => store.flush());
window.addEventListener('tf-download', (ev) => {
  const { name, data } = ev.detail; const text = typeof data === 'string' ? data : JSON.stringify(data, null, 1);
  openModal(() => `<div class="modal-title">${esc(name)}</div><div class="modal-sub">Downloads are off in the demo. This is the file content.</div><div class="receipt" style="max-height:50vh;overflow:auto">${esc(text.slice(0, 20000))}</div><div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button></div>`, {}, true);
});

store.init().then(() => { if (globalThis.TF_SEED && !Object.keys(store.state.orders).length && !store.state.zReports.length) globalThis.TF_SEED({ store, C, uid, ctx: (staff) => ({ device, staff }) }); render(); }).catch((err) => { document.body.innerHTML = `<div class="empty">Could not start: ${esc(err.message)}</div>`; });
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
