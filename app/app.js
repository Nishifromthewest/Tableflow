// app.js: TableFlow tablet UI (POS, kitchen display, reports, staff, settings).
import * as C from './core.js';
import * as R from './reservations.js';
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
  user: null, token: null, lastActivity: Date.now(), reportView: null,
};
// auth: PIN sessions from the server for the person doing it ({staff}) and for an approving manager ({approver}).
const ctx = (auth) => ({ device, staff: ui.user?.id || (ui.kdsMode ? 'kitchen' : 'unknown'), auth: { staff: ui.token, ...(auth || {}) } });
const pilot = () => C.kdsOnly(cfg());
const cfg = () => store.config;
const S = () => store.state;
const staffName = (id) => (id === C.ONLINE_STAFF ? 'Online' : cfg().staff.find((s) => s.id === id)?.name || id || '');
const isManager = () => ui.user && ['manager', 'admin'].includes(ui.user.role);
const itemById = (id) => cfg().menu.items.find((i) => i.id === id);

function act(type, payload = {}, auth) {
  try {
    const e = store.dispatch(type, payload, ctx(auth));
    return e;
  } catch (err) { toast(err.message, 'err'); return null; }
}

// ---------- toasts / modal ----------
function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg;
  $('toasts').appendChild(t); setTimeout(() => t.remove(), kind === 'err' ? 5000 : 2500);
}
let modalState = null;

// ---------- keyboard and screen readers ----------
// Every change redraws the screen, which would throw away the focus (and what is being typed) each
// time. So a redraw remembers both and puts them back.
const actKey = (el) => (el.id ? '#' + el.id : el.dataset?.act ? JSON.stringify({ ...el.dataset }) : null);
const byKey = (root, key) => (!key ? null : key[0] === '#' ? $(key.slice(1)) : [...root.querySelectorAll('[data-act]')].find((x) => actKey(x) === key));
function draw(root, html) {
  const at = root.contains(document.activeElement) && document.activeElement !== root ? document.activeElement : null;
  const key = at && actKey(at); const act0 = at?.dataset?.act;
  const nth = act0 ? [...root.querySelectorAll(`[data-act="${act0}"]`)].indexOf(at) : -1;
  const caret = at && /^(text|password)$/.test(at.type) ? [at.selectionStart, at.selectionEnd] : null;
  const typed = [...root.querySelectorAll('input[id]')].map((i) => [i.id, i.defaultValue, i.value, i.defaultChecked, i.checked]);
  root.innerHTML = html;
  for (const [id, was, value, wasOn, on] of typed) { // typed but not stored yet: keep it
    const i = $(id); if (!i || !root.contains(i)) continue;
    if (i.defaultValue === was && value !== was) i.value = value;
    if (i.defaultChecked === wasOn) i.checked = on;
  }
  for (const b of root.querySelectorAll('button[data-act]')) if (TOGGLES.has(b.dataset.act)) b.setAttribute('aria-pressed', /\b(on|active|selected)\b/.test(b.className) ? 'true' : 'false');
  if (!at) return;
  const same = act0 ? [...root.querySelectorAll(`[data-act="${act0}"]`)] : [];
  const usable = (x) => x && !x.disabled;
  const next = [byKey(root, key), same[Math.min(nth, same.length - 1)]].find(usable) || root; // a finished ticket is gone: take the next one
  next.focus({ preventScroll: true });
  if (caret && next.id === at.id) next.setSelectionRange(...caret);
}
const TOGGLES = new Set(['table', 'open-order', 'cat', 'menu-cat', 'kds-station', 'mod', 'mi-al', 'toggle-86', 'pay-mode', 'pay-method', 'pay-tip', 'pay-seat', 'act-kind']);
// What lies behind a dialog or the lock screen cannot be reached with the keyboard.
function setBehind() {
  const locked = $('lock').classList.contains('open');
  for (const el of [document.querySelector('.topbar'), $('alerts'), $('main')]) el.inert = locked || !!modalState;
}
const ONE_KEY = { C: 'Clear', '⌫': 'Delete the last digit' };
const pinPad = (act0, len) => `<div class="pin-dots" role="img" aria-label="${len} digits entered">${Array.from({ length: Math.max(...pinLengths()) }, (_, i) => `<i class="${len > i ? 'f' : ''}"></i>`).join('')}</div>
    <div class="pinpad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, 'C', 0, '⌫'].map((k) => `<button data-act="${act0}" data-k="${k}"${ONE_KEY[k] ? ` aria-label="${ONE_KEY[k]}"` : ''}>${k}</button>`).join('')}</div>`;

function openModal(render, state = {}, wide = false) {
  const back = modalState ? modalState.back : actKey(document.activeElement);
  modalState = { render, ...state, back };
  $('modal-card').innerHTML = ''; // a new dialog never takes over what was typed in the last one
  $('modal-card').className = 'modal-card' + (wide ? ' wide' : '');
  $('modal').classList.add('open'); renderModal(); setBehind();
  $('modal-card').focus({ preventScroll: true });
}
function renderModal() {
  if (!modalState) return;
  draw($('modal-card'), modalState.render(modalState));
  const h = $('modal-card').querySelector('.modal-title'); if (h) h.id = 'modal-title';
}
function closeModal() {
  const back = modalState?.back;
  modalState = null; $('modal').classList.remove('open'); $('modal-card').innerHTML = ''; setBehind();
  if (back) (byKey($('main'), back) || $('main')).focus({ preventScroll: true });
}

function confirmBox(title, text, okLabel, onOk, danger = false) {
  openModal(() => `<div class="modal-title">${esc(title)}</div><div class="modal-sub">${esc(text)}</div>
    <div class="row"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn grow ${danger ? 'red' : 'primary'}" data-act="modal-ok">${esc(okLabel)}</button></div>`, { onOk });
}
function promptBox(title, label, { value = '', type = 'text', okLabel = 'OK', onOk, inputmode = '' }) {
  openModal(() => `<div class="modal-title">${esc(title)}</div><div class="modal-sub">${esc(label)}</div>
    <input id="prompt-in" aria-label="${esc(label)}" type="${type}" value="${esc(value)}" ${inputmode ? `inputmode="${inputmode}"` : ''} autocomplete="off">
    <div class="row" style="margin-top:12px"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn grow primary" data-act="prompt-ok">${esc(okLabel)}</button></div>`, { onOk });
  setTimeout(() => $('prompt-in')?.focus(), 50);
}

// ---------- PIN check ----------
// With a server the PIN is checked there (PINs never reach the tablet) and we get a session token.
// Without network, a PIN that was checked on this tablet before still unlocks it (hash kept on the
// device), but actions that need a server PIN check wait until the network is back.
const pinLengths = () => cfg().pinLengths || [...new Set(cfg().staff.map((s) => String(s.pin || '').length).filter((n) => n >= 4))].sort((a, b) => a - b);
const fullStaff = (x) => cfg().staff.find((s) => s.id === x.id) || x;
async function verifyPin(pin) {
  const c = cfg();
  if (store.mode !== 'server') {
    const st = c.staff.find((s) => s.pin && s.pin === pin);
    return st ? { st, token: null } : { error: 'Wrong PIN' };
  }
  try {
    const r = await store.login(pin);
    if (r.error) return { error: r.error };
    if (c.offlineLogin !== false) { const cache = LS.get('pinCache', {}); cache[C.pinHash(c, pin)] = r.staff; LS.set('pinCache', cache); }
    return { st: fullStaff(r.staff), token: r.token };
  } catch {
    if (c.offlineLogin === false) return { error: 'Server not reachable' };
    const hit = LS.get('pinCache', {})[C.pinHash(c, pin)];
    return hit ? { st: fullStaff(hit), token: null, offline: true } : { error: 'Server not reachable, and this PIN was not used on this tablet before' };
  }
}
// Called on each key press. Tries the PIN when it has a valid length. cb(result) when done.
let pinBusy = false;
async function tryPin(pin, onResult) {
  const lens = pinLengths();
  if (pinBusy || !lens.includes(pin.length)) return false;
  pinBusy = true;
  try {
    const r = await verifyPin(pin);
    if (r.st || pin.length >= Math.max(...lens) || r.error !== 'Wrong PIN') { onResult(r); return true; }
    return false; // a longer PIN may still match
  } finally { pinBusy = false; }
}

// Manager approval: then(manager, token).
function requireManager(reason, then) {
  if (isManager()) return then(ui.user, ui.token);
  pinModal(`Manager approval: ${reason}`, (st, token) => then(st, token), null,
    (st) => (['manager', 'admin'].includes(st.role) ? null : 'Needs a manager PIN'));
}
function pinModal(title, onOk, staffId = null, check = null) {
  openModal((m) => `<div class="modal-title">${esc(title)}</div><div class="modal-sub">Enter PIN</div>
    <div class="col" style="gap:16px">${pinPad('mpin', m.pin.length)}</div>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button></div>`, { pin: '', onPin: onOk, staffId, check });
}
function modalPinKey(k) {
  const m = modalState; if (!m || pinBusy) return;
  if (k === 'C') m.pin = ''; else if (k === '⌫') m.pin = m.pin.slice(0, -1); else if (m.pin.length < Math.max(...pinLengths())) m.pin += k;
  renderModal();
  tryPin(m.pin, (r) => {
    if (modalState !== m) return;
    const why = !r.st ? r.error : m.staffId && r.st.id !== m.staffId ? 'Wrong person' : m.check ? m.check(r.st) : null;
    if (!why) { const fn = m.onPin; closeModal(); fn(r.st, r.token); render(); return; }
    toast(why, 'err'); m.pin = ''; renderModal();
  });
}

// ---------- lock screen ----------
let lockPin = '';
function renderLock() {
  const el = $('lock');
  const open = !ui.user && !ui.kdsMode;
  el.classList.toggle('open', open); setBehind();
  if (!open) { el.innerHTML = ''; return; }
  draw(el, `<div class="logo" style="font-size:22px;display:block">noren <em>OS</em></div>
    <div class="muted">${esc(cfg().location.name)} · device ${esc(device)}</div>
    ${pinPad('lpin', lockPin.length)}
    ${globalThis.TF_DEMO ? '<div class="note" style="max-width:420px;text-align:center">Demo PINs: Ana 1111 · Marc 2222 · Sam (manager) 9999 · Kitchen 0000</div>' : ''}
    ${pilot() ? '<div class="pilot" style="max-width:420px;text-align:center">Kitchen-screen pilot. Payments, cash and hours stay on the main till.</div>' : cfg().fiscalMode !== 'certified' ? '<div class="dim" style="font-size:12px;max-width:420px;text-align:center">Training mode. Receipts from this system are not valid VAT till receipts.</div>' : ''}`);
}
function lockKey(k) {
  if (pinBusy) return;
  if (k === 'C') lockPin = ''; else if (k === '⌫') lockPin = lockPin.slice(0, -1); else if (lockPin.length < Math.max(...pinLengths())) lockPin += k;
  renderLock();
  tryPin(lockPin, (r) => {
    lockPin = '';
    if (!r.st) { toast(r.error, 'err'); renderLock(); return; }
    ui.user = r.st; ui.token = r.token; ui.lastActivity = Date.now();
    if (r.offline) toast('Offline sign-in: orders work, manager actions wait for the network', 'err');
    if (r.st.role === 'kitchen') ui.tab = 'kitchen';
    render();
  });
}

// ---------- top bar ----------
function tabs() {
  if (ui.kdsMode) return [['kitchen', 'Kitchen'], ['stock', 'Stock'], ['settings', 'Settings']];
  let t = [['floor', 'Floor'], ['order', 'Order'], ['kitchen', 'Kitchen'], ['dashboard', 'Dashboard'], ['stock', 'Stock'], ['reports', 'Reports'], ['staff', 'Staff & cash'], ['settings', 'Settings']];
  if (pilot()) t = t.filter(([k]) => !['reports', 'staff'].includes(k)); // money and hours stay on the main till
  if (!isManager()) t = t.filter(([k]) => k !== 'dashboard');
  if (ui.user?.role === 'kitchen') return t.filter(([k]) => ['kitchen', 'stock', 'staff'].includes(k));
  return t;
}
function renderTop() {
  const newCount = Object.values(S().tickets).filter((t) => t.status === 'new' && !t.held).length;
  draw($('nav'), tabs().map(([k, l]) => `<button class="nav-tab ${ui.tab === k ? 'active" aria-current="page' : ''}" data-act="tab" data-tab="${k}">${l}${k === 'kitchen' && newCount ? ` <span class="badge">${newCount}<span class="sr-only"> new</span></span>` : ''}</button>`).join(''));
  const sy = $('sync');
  if (store.mode === 'local') { sy.className = 'sync local'; sy.textContent = 'This device only'; }
  else if (store.online && !store.outbox.length) { sy.className = 'sync ok'; sy.textContent = '● Synced'; }
  else { sy.className = 'sync wait'; sy.textContent = store.online ? `Sending ${store.outbox.length}` : `Offline · ${store.outbox.length} waiting`; }
  $('who').textContent = ui.kdsMode ? 'KDS' : (ui.user?.name || '—');
  $('who').setAttribute('aria-label', ui.kdsMode ? 'Kitchen screen' : `Lock, signed in as ${ui.user?.name || 'nobody'}`);
}

// ---------- BOOKINGS (from the website, see docs/reservations.md) ----------
const guestsText = (n) => `${n} ${n === 1 ? 'guest' : 'guests'}`;
const seatingBooking = () => (ui.seating ? store.reservations.find((r) => r.id === ui.seating && r.status === 'ok') || null : null);
function bookingRow(r, tableId = null) {
  const label = { in: 'Seated', done: 'Left', noshow: 'No-show', wait: 'Waiting list' }[r.status];
  const at = (n, a, cls = 'ghost') => `<button class="btn sm ${cls}" data-act="${a}" data-id="${esc(r.id)}">${n}</button>`;
  const buttons = r.status === 'ok' ? at('Seat', tableId == null ? 'booking-seat' : 'booking-seat-here', 'primary') + (Date.parse(r.at) < Date.now() ? at('No-show', 'booking-noshow') : '')
    : r.status === 'in' ? at('Left', 'booking-left') : r.status === 'noshow' ? at('Undo', 'booking-undo') : '';
  return `<div class="bk ${r.status}"><div class="bk-t mono">${hm(r.at)}</div><div class="grow"><b>${esc(r.name || 'Guest')}</b> · ${guestsText(r.guests)}
    <div class="muted">${r.tables.length ? `Table ${esc(r.tables.join(' + '))}` : 'No table yet'}${label ? ` · ${label}` : ''}</div>${r.note ? `<div class="bk-note">${esc(r.note)}</div>` : ''}</div>${buttons}</div>`;
}
function renderBookings() {
  const list = [...store.reservations].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const n = R.counts(list); const late = store.resv?.error;
  return `<div class="modal-title">Bookings today</div><div class="modal-sub">${n.due} to come, ${guestsText(n.guests)}${n.waiting ? ` · ${n.waiting} on the waiting list` : ''}. New bookings and changes: on the website, under Reservaties.</div>
    ${late ? `<div class="warn">The website cannot be reached (${esc(late)}). This is the last list that came in.</div>` : ''}
    ${list.length ? list.map((r) => bookingRow(r)).join('') : '<div class="empty">No bookings today</div>'}
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button></div>`;
}
// Open the table with the number of guests filled in, and tell the website that they are here.
function seatBooking(r, tableId) {
  const orderId = uid(device);
  if (!act('order.open', { orderId, tableId, covers: r.guests })) return;
  store.setReservation({ id: r.id, status: 'in', tableId, orderId });
  ui.seating = null; ui.tableId = tableId; ui.orderId = orderId; ui.tab = 'order';
}

// ---------- FLOOR ----------
function orderOfTable(id) { const t = S().tables[id]; return t?.orderId ? S().orders[t.orderId] : null; }
function renderFloor() {
  const s = S(); const c = cfg();
  const zones = Object.entries(c.zones);
  const takeaways = Object.values(s.orders).filter((o) => o.status === 'open' && o.tableId == null);
  const now = Date.now(); const resv = store.reservations;
  const st = (id) => { const x = C.tableStatus(s, id); return x === 'available' && R.isSoon(R.nextAt(resv, id, now), now) ? 'reserved' : x; };
  const counts = { occupied: 0, ready: 0, available: 0, reserved: 0 };
  c.tables.forEach((t) => counts[st(t.id)]++);
  let html = `<div class="pane"><div class="row wrap" style="margin-bottom:6px"><div class="grow muted">${counts.occupied + counts.ready} in use · ${counts.available} free · ${counts.ready} food ready · ${counts.reserved} reserved</div>
    ${store.resv ? `<button class="btn sm" data-act="bookings">Bookings <span class="mono">${R.counts(resv).due}</span></button>` : ''}
    <button class="btn sm primary" data-act="new-takeaway">+ Takeaway</button></div>`;
  const seating = seatingBooking();
  if (seating) html += `<div class="note"><span class="grow">Tap a free table for <b>${esc(seating.name)}</b>, ${guestsText(seating.guests)}.</span><button class="btn sm ghost" data-act="seating-stop">Cancel</button></div>`;
  for (const [z, name] of zones) {
    const list = c.tables.filter((t) => t.zone === z);
    if (!list.length) continue;
    html += `<div class="h-label">${esc(name)}</div><div class="tables">`;
    for (const t of list) {
      const status = st(t.id); const o = orderOfTable(t.id);
      const tot = o ? C.orderTotals(c, o) : null;
      const next = R.nextAt(resv, t.id, now);
      const nextLine = next ? `<div class="tnext">${hm(next.at)} ${esc(next.name)} · ${next.guests}</div>` : '';
      const dot = { available: 'var(--text3)', ready: 'var(--green)', occupied: 'var(--accent)', reserved: 'var(--purple)' }[status];
      html += `<button type="button" class="tcard ${status} ${ui.tableId === t.id ? 'selected' : ''}" data-act="table" data-id="${t.id}">
        <div class="tdot" style="background:${dot}"></div><div class="tnum"><span class="sr-only">Table </span>${t.id}<span class="sr-only">, ${{ available: 'free', ready: 'food ready', occupied: 'in use', reserved: 'reserved' }[status]}</span></div>
        <div class="tinfo">${o ? `${o.covers || '?'}/${t.seats} · ${esc(staffName(o.server))}<br>${mins(o.openedAt)} min · <span class="mono" style="white-space:nowrap">${eur(tot.due)}</span>` : status === 'reserved' ? 'Reserved' : `${t.seats} ${t.seats === 1 ? 'seat' : 'seats'}`}</div>${!o || R.isSoon(next, now) ? nextLine : ''}</button>`;
    }
    html += '</div>';
  }
  if (takeaways.length) {
    html += '<div class="h-label">Takeaway</div><div class="tables">';
    for (const o of takeaways) {
      html += `<button type="button" class="tcard occupied ${ui.orderId === o.id && ui.tableId == null ? 'selected' : ''}" data-act="open-order" data-id="${o.id}"><div class="tnum" style="font-size:15px">${o.online ? '<span class="pp">WEB</span> ' : ''}${esc(o.name || 'Takeaway')}</div><div class="tinfo">${o.online?.readyAt ? `ready ${hm(o.online.readyAt)} · ` : ''}${mins(o.openedAt)} min · <span class="mono">${eur(C.orderTotals(c, o).due)}</span></div></button>`;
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
      <button class="mini" data-act="qty" data-line="${l.lineId}" data-d="-1" aria-label="One less: ${esc(l.name)}">−</button>
      <button class="mini" data-act="qty" data-line="${l.lineId}" data-d="1" aria-label="One more: ${esc(l.name)}">+</button>
      <button class="mini ${l.seat ? 'on' : ''}" data-act="seat" data-line="${l.lineId}">Seat ${l.seat || '–'}</button>
      <button class="mini" data-act="course" data-line="${l.lineId}">${esc(course)}</button>
      <button class="mini ${l.note ? 'on' : ''}" data-act="note" data-line="${l.lineId}">Note</button></div>`
    : editable && l.status === 'sent' && !(l.paidQty > 0) ? `<div class="line-tools"><button class="mini" data-act="void" data-line="${l.lineId}" aria-label="Void ${esc(l.name)}">Void</button></div>` : '';
  return `<div class="line ${l.status}"><span class="q">${l.qty}×</span><div class="n"><div class="nm">${esc(l.name)}</div>
    ${l.mods ? `<div class="md">${esc(l.mods)}</div>` : ''}${l.note ? `<div class="md" style="color:var(--orange)">! ${esc(l.note)}</div>` : ''}
    <div class="md dim">${l.status === 'pending' ? 'Not sent' : l.status === 'void' ? 'Void' : 'Sent'}${l.seat ? ' · seat ' + l.seat : ''} · ${esc(course)}${l.paidQty ? ` · ${l.paidQty} paid` : ''}</div>${tools}</div>
    <span class="p">${eur(l.unit * l.qty)}</span></div>`;
}

function tableBookings(tableId) {
  const here = R.atTable(store.reservations, tableId).filter((r) => r.status === 'ok').sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const s = seatingBooking();
  const rows = [...(s && !here.some((r) => r.id === s.id) ? [s] : []), ...here];
  return rows.length ? rows.map((r) => bookingRow(r, tableId)).join('') : '<div class="empty">No open order</div>';
}
function orderSide(where) {
  const o = currentOrder(); const c = cfg();
  if (ui.tableId == null && !o) return `<aside class="side"><div class="side-head"><div class="side-title">Select a table</div><div class="side-sub">Tap a table or start a takeaway</div></div><div class="side-body"><div class="empty">Nothing selected</div></div></aside>`;
  const title = o?.tableId != null || ui.tableId != null ? `Table ${o?.tableId ?? ui.tableId}` : (o?.name || 'Takeaway');
  if (!o) {
    const reserved = S().tables[ui.tableId]?.reserved;
    return `<aside class="side"><div class="side-head"><div class="side-title">${title}</div><div class="side-sub">${reserved ? 'Reserved' : 'Free'}</div></div>
      <div class="side-body">${tableBookings(ui.tableId)}</div>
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
      <div class="side-sub">${o.online ? `Online order ${esc(o.online.externalId)}${o.online.readyAt ? ` · ready ${hm(o.online.readyAt)}` : ''}${o.online.priceDiff ? ` · <span style="color:var(--orange)">website charged ${eur(o.online.priceDiff.website)}, menu says ${eur(o.online.priceDiff.menu)}</span>` : ''}<br>` : ''}${o.type === 'takeaway' ? 'Takeaway' : `${o.covers || '?'} covers`} · ${esc(staffName(o.server))} · since ${hm(o.openedAt)}</div></div>
      ${o.type === 'dinein' ? '<button class="btn sm ghost" data-act="covers">Covers</button>' : ''}
      ${o.tableId != null ? '<button class="btn sm ghost" data-act="move">Move</button>' : ''}</div>
    <div class="side-body">${lines}</div>
    <div class="side-foot"><div class="totals">${vatRows}${t.paid ? `<div class="tr"><span>Paid</span><span class="mono">${eur(t.paid)}</span></div>` : ''}
      <div class="tr grand"><span>${t.paid ? 'Left to pay' : 'Total'}</span><span>${eur(t.due)}</span></div></div>
      ${nextCourse ? `<button class="btn block" data-act="fire" data-course="${nextCourse}">Fire ${esc(c.courses[nextCourse] || 'course ' + nextCourse)}</button>` : ''}
      <div class="row">${where === 'floor' ? '<button class="btn grow" data-act="tab" data-tab="order">+ Add items</button>' : ''}
        <button class="btn grow primary" data-act="send" ${pending ? '' : 'disabled'}>Send${pending ? ` (${pending})` : ''}</button></div>
      <div class="row">${pilot() ? `<button class="btn grow green" data-act="close-elsewhere" ${!pending && o.lines.length ? '' : 'disabled'}>Paid on main till · ${eur(t.due)}</button>` : `<button class="btn grow green" data-act="pay" ${t.due > 0 && !pending ? '' : 'disabled'}>Pay ${eur(t.due)}</button>`}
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
  const items = c.menu.items.filter((i) => i.cat === ui.cat && !i.hidden);
  return `<div class="pane"><div class="cats">${cats.map((k) => `<button class="chip ${ui.cat === k.id ? 'active' : ''}" data-act="cat" data-id="${k.id}">${esc(k.name)}</button>`).join('')}</div>
    <div class="menu-grid">${items.map((i) => `<button class="mi ${s.soldOut[i.id] ? 'out' : ''}" data-act="item" data-id="${i.id}">
      ${counts[i.id] ? `<span class="cnt">${counts[i.id]}</span>` : ''}<div class="nm">${esc(i.name)}</div>${i.allergens?.length ? `<div class="al">${esc(allergenText(i))}</div>` : ''}
      <div class="row"><span class="pr grow">${eur(i.price)}</span><span class="tag">${s.soldOut[i.id] ? 'sold out' : i.groups?.length ? 'options' : ''}</span></div></button>`).join('')}</div></div>${orderSide('order')}`;
}

const allergenText = (item) => item.allergens.map((a) => C.ALLERGENS[a] || a).join(', ') + (item.allergensChecked === false ? ' (not checked yet)' : '');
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
    return `<div class="modal-title">${esc(item.name)}</div><div class="modal-sub">${eur(item.price)} · ${esc(cfg().stations[item.station] || item.station)}${item.allergens?.length ? ` · contains ${esc(allergenText(item))}` : ''}</div>
      ${groupHtml(item.groups, m.sel, '')}
      <div class="mod-group"><label class="gname" for="mod-note" style="display:block">Note for the kitchen</label><input id="mod-note" value="${esc(m.note)}" placeholder="e.g. no sesame, allergy" autocomplete="off"></div>
      <div class="errors">${esc(errs[0] || '')}</div>
      <div class="row"><button class="mini" data-act="mqty" data-d="-1" aria-label="One less" style="height:48px;width:48px">−</button><span class="mono" style="min-width:30px;text-align:center">${m.qty}</span><button class="mini" data-act="mqty" data-d="1" aria-label="One more" style="height:48px;width:48px">+</button>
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
        ${t.online ? `<div class="tk-online"><span class="pp">${t.online.fulfil === 'delivery' ? 'DELIVERY' : 'PICKUP'}</span>${t.online.readyAt ? ` ready <b class="mono">${hm(t.online.readyAt)}</b>` : ''}${t.online.note ? `<div class="nt">! ${esc(t.online.note)}</div>` : ''}${(t.online.warnings || []).map((w) => `<div class="nt">⚠ ${esc(w)}</div>`).join('')}</div>` : ''}
        <div class="tk-body">${t.lines.map((l) => `<div class="tk-line ${l.void ? 'void' : ''}"><b class="mono">${l.qty}×</b> ${esc(l.name)}${l.seat ? ` <span class="dim">· s${l.seat}</span>` : ''}${l.mods ? `<div class="md">${esc(l.mods)}</div>` : ''}${l.note ? `<div class="nt">! ${esc(l.note)}</div>` : ''}</div>`).join('')}</div>
        <div class="tk-foot" style="display:flex;gap:6px"><button class="bump" style="flex:1" data-act="bump" data-id="${t.id}" aria-label="${t.held ? 'Waiting for fire' : label[t.status]}: ${esc(t.label)}" ${t.held ? 'disabled' : ''}>${t.held ? 'Waiting for fire' : label[t.status]}</button>${store.mode === 'server' && !t.held ? `<button class="btn sm ghost" title="Print this ticket again" aria-label="Print again: ${esc(t.label)}" data-act="reprint" data-id="${t.id}">Print</button>` : ''}</div></div>`;
    }).join('')}</div>` : '<div class="empty">No open tickets</div>'}</div>`;
}

function soldOutModal() {
  openModal(() => {
    const s = S();
    return `<div class="modal-title">Sold out</div><div class="modal-sub">Tap to switch an item off or on for everyone.</div>
      <div class="opts">${cfg().menu.items.filter((i) => !i.hidden).map((i) => `<button class="opt ${s.soldOut[i.id] ? 'on' : ''}" data-act="toggle-86" data-id="${i.id}">${esc(i.name)}${s.soldOut[i.id] ? ' <span class="pp">OUT</span>' : ''}</button>`).join('')}</div>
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
  if (m.mode === 'split') body = `<div class="row" style="justify-content:center;margin:6px 0"><span class="muted">People left to pay</span><button class="mini" data-act="ways" data-d="-1" aria-label="One person less" style="height:44px;width:44px">−</button><b class="mono" style="font-size:20px">${m.ways}</b><button class="mini" data-act="ways" data-d="1" aria-label="One person more" style="height:44px;width:44px">+</button></div>`;
  if (m.mode === 'items') body = `<div class="col" style="max-height:220px;overflow:auto">${unpaid.map((l) => { const left = l.qty - (l.paidQty || 0); const q = m.pick[l.lineId] || 0; return `<div class="row"><span class="grow">${esc(l.name)} <span class="dim">${esc(l.mods)}</span></span><span class="mono dim">${eur(l.unit)}</span><button class="mini" data-act="pick" data-line="${l.lineId}" data-d="-1" aria-label="One less: ${esc(l.name)}">−</button><b class="mono">${q}/${left}</b><button class="mini" data-act="pick" data-line="${l.lineId}" data-d="1" aria-label="One more: ${esc(l.name)}">+</button></div>`; }).join('')}</div>`;
  if (m.mode === 'seat') body = `<div class="opts">${seats.map((s) => `<button class="opt ${m.seat === s ? 'on' : ''}" data-act="pay-seat" data-seat="${s}">Seat ${s}</button>`).join('')}</div>`;
  const tipOpts = [0, Math.round(amount * 0.05), Math.round(amount * 0.1), (Math.ceil((amount + 1) / 500) * 500) - amount];
  const tendered = C.toCents(m.tendered || 0);
  const rounding = m.method === 'cash' && amount === t.due ? C.roundCash(amount, c.cashRounding || 1) - amount : 0;
  const change = m.method === 'cash' && tendered ? tendered - amount - rounding - m.tip : 0;
  return `<div class="row"><div class="grow"><div class="modal-title">Pay · ${o.tableId != null ? 'Table ' + o.tableId : esc(o.name || 'Takeaway')}</div>
      <div class="modal-sub">Bill ${eur(t.total)}${t.paid ? ` · paid ${eur(t.paid)} · left ${eur(t.due)}` : ''}</div></div></div>
    <div class="opts">${modes.map(([k, l]) => `<button class="opt ${m.mode === k ? 'on' : ''}" data-act="pay-mode" data-mode="${k}">${l}</button>`).join('')}</div>
    <div style="margin-top:10px">${body}</div>
    <div class="big-amount">${eur(amount)}${m.tip ? `<span class="muted" style="font-size:16px"> + tip ${eur(m.tip)}</span>` : ''}</div>
    <div class="h-label">Method</div><div class="opts">${[['card', 'Card'], ['cash', 'Cash'], ['qr', 'QR / app']].map(([k, l]) => `<button class="opt ${m.method === k ? 'on' : ''}" data-act="pay-method" data-m="${k}">${l}</button>`).join('')}</div>
    <div class="h-label">Tip</div><div class="opts">${tipOpts.map((v, i) => `<button class="opt ${m.tip === v ? 'on' : ''}" data-act="pay-tip" data-v="${v}">${['None', '5%', '10%', 'Round up'][i]} ${v ? `<span class="pp">${eur(v)}</span>` : ''}</button>`).join('')}<button class="opt" data-act="pay-tip-custom">Other</button></div>
    ${rounding ? `<div class="muted" style="text-align:center">Cash, rounded to 5 cents: <b class="mono">${eur(amount + rounding + m.tip)}</b> (${rounding > 0 ? '+' : ''}${eur(rounding).replace('€ ', '')})</div>` : ''}
    ${m.method === 'cash' ? `<div class="h-label">Cash given</div><div class="row"><input id="tendered" aria-label="Cash given" inputmode="decimal" value="${esc(m.tendered)}" placeholder="0,00">${[2000, 5000, 10000].map((v) => `<button class="btn sm" data-act="tender" data-v="${v}">${eur(v)}</button>`).join('')}</div>
      ${tendered ? `<div class="big-amount" style="font-size:22px;color:${change < 0 ? 'var(--red)' : 'var(--green)'}">Change ${eur(Math.max(0, change))}</div>` : ''}` : ''}
    ${m.method === 'card' ? '<div class="note" style="margin-top:10px">Take the payment on the card terminal first, then confirm here. (Terminal link: next phase.)</div>' : ''}
    <label class="row" style="margin-top:12px"><input type="checkbox" style="width:auto" data-act="print-toggle" ${m.printServer ? 'checked' : ''}> <span class="muted">Print receipt on the receipt printer</span></label>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button>
      <button class="btn grow green" data-act="charge" ${amount > 0 && change >= 0 ? '' : 'disabled'}>Confirm ${eur(amount + rounding + m.tip)}</button></div>`;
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
  L.push(c.location.name, c.location.address, 'BTW ' + c.location.vatNo, '-'.repeat(W), ...(r.kind === 'refund' ? ['TERUGBETALING', `Op ticket ${r.refundOf}`, `Reden: ${r.reason || ''}`] : []), `Ticket ${r.no}${r.renumberedFrom ? ` (was ${r.renumberedFrom})` : ''}`, new Date(r.at).toLocaleString('nl-BE'), (r.table != null ? 'Tafel ' + r.table : 'Afhaal') + ' · ' + staffName(r.staff), '-'.repeat(W));
  for (const l of r.lines) { L.push(cols(`${l.qty} x ${l.name}`, eur(l.qty * l.unit).replace('€ ', ''))); if (l.mods) L.push('   ' + l.mods); }
  L.push('-'.repeat(W));
  if (r.partial) { L.push(cols('Totaal rekening', eur(r.orderTotal)), cols('Dit deel', eur(r.amount))); }
  L.push(cols('TOTAAL', eur(r.amount)));
  if (r.tip) L.push(cols('Fooi', eur(r.tip)));
  if (r.rounding) L.push(cols('Afronding', eur(r.rounding)));
  L.push(cols((r.kind === 'refund' ? 'Terugbetaald (' : 'Betaald (') + r.method + ')', eur(r.amount + (r.tip || 0) + (r.rounding || 0))), '-'.repeat(W), 'BTW%       Excl.       BTW       Incl.');
  for (const b of r.byRate) L.push(`${String(b.rate).padStart(3)}% ${eur(b.net).padStart(11)} ${eur(b.vat).padStart(9)} ${eur(b.gross).padStart(11)}`);
  L.push('-'.repeat(W));
  if (c.fiscalMode !== 'certified') L.push('GEEN GELDIG BTW-KASTICKET', 'Testmodus / niet-gecertificeerd');
  L.push('Hash ' + r.hash.slice(0, 16));
  return L.join('\n');
}
function showReceipt(r, change, still, viewOnly = false) {
  openModal(() => `<div class="modal-title">${r.kind === 'refund' ? 'Refunded' : 'Paid'} ${eur(Math.abs(r.amount + (r.tip || 0) + (r.rounding || 0)))}</div>
    <div class="modal-sub">${viewOnly ? esc(r.no) : `${change > 0 ? `Give back <b>${eur(change)}</b> · ` : ''}${r.kind === 'refund' ? 'Give the money back to the guest.' : still ? 'Part of the bill is still open.' : 'Bill closed, table is free.'}`}</div>
    <div class="receipt">${esc(receiptText(r))}</div>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="print-receipt">Print here</button>
    ${still ? '<button class="btn grow primary" data-act="pay-again">Next payment</button>' : '<button class="btn grow primary" data-act="modal-close">Done</button>'}</div>`, { receipt: r });
  if (!still && !viewOnly && r.kind !== 'refund') { ui.tableId = null; ui.orderId = null; }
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
      <div class="kpi"><div class="l">Voids</div><div class="v">${rep.voids.count} <span style="font-size:13px" class="muted">${eur(rep.voids.amount)}</span></div></div>
      <div class="kpi"><div class="l">Refunds</div><div class="v">${rep.refunds?.count || 0} <span style="font-size:13px" class="muted">${eur(rep.refunds?.amount || 0)}</span></div></div></div>
    ${rep.rejectedPayments?.length ? `<div class="warn" style="margin-bottom:12px">${rep.rejectedPayments.length} payment(s) taken on a tablet were not accepted: ${esc(rep.rejectedPayments.map((x) => `${eur(x.amount || 0)} ${x.method || ''} (${x.msg})${x.resolved ? ' · sorted: ' + x.resolved.note : ''}`).join('; '))}</div>` : ''}
    ${rep.renumbered?.length ? `<div class="note" style="margin-bottom:12px">Renumbered receipts: ${esc(rep.renumbered.map((x) => `${x.printedAs} is now ${x.no}`).join(', '))}</div>` : ''}
    <div class="grid2"><div class="card"><div class="h-label">VAT</div><table class="t"><tr><th>Rate</th><th class="n">Excl.</th><th class="n">VAT</th><th class="n">Incl.</th></tr>
      ${rep.byRate.map((b) => `<tr><td>${b.rate}%</td><td class="n">${eur(b.net)}</td><td class="n">${eur(b.vat)}</td><td class="n">${eur(b.gross)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td class="n">${eur(rep.gross - vatTotal)}</td><td class="n">${eur(vatTotal)}</td><td class="n"><b>${eur(rep.gross)}</b></td></tr></table></div>
    <div class="card"><div class="h-label">Payments</div><table class="t"><tr><th>Method</th><th class="n">#</th><th class="n">Amount</th><th class="n">Tips</th></tr>
      ${rep.byMethod.map((m) => `<tr><td>${esc(m.method)}</td><td class="n">${m.count}</td><td class="n">${eur(m.amount)}</td><td class="n">${eur(m.tips)}</td></tr>`).join('') || '<tr><td colspan="4" class="dim">No payments yet</td></tr>'}</table>
      <div class="dim" style="font-size:12px;margin-top:8px">${(rep.receiptRanges || []).map((x) => `${esc(x.device)}: ${esc(x.first)} to ${esc(x.last)}`).join(' · ') || `Receipts ${esc(rep.firstReceipt || '–')} to ${esc(rep.lastReceipt || '–')}`}${rep.rounding ? ` · cash rounding ${eur(rep.rounding)}` : ''}</div></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Sales per hour</div><div class="bars">${range.map((h) => `<div class="b" style="height:${Math.round(((rep.hourly[h] || 0) / maxV) * 100)}%" title="${h}:00 ${eur(rep.hourly[h] || 0)}"></div>`).join('')}</div>
      <div class="bars-l">${range.map((h) => `<span>${h}</span>`).join('')}</div></div>
    <div class="card"><div class="h-label">Top dishes</div><table class="t">${rep.topItems.map((i) => `<tr><td>${esc(i.name)}</td><td class="n">${i.qty}</td><td class="n">${eur(i.amount)}</td></tr>`).join('') || '<tr><td class="dim">No sales yet</td></tr>'}</table></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Staff</div><table class="t"><tr><th>Name</th><th class="n">Receipts</th><th class="n">Sales</th><th class="n">Tips</th></tr>
      ${rep.perStaff.map((p) => `<tr><td>${esc(staffName(p.staff))}</td><td class="n">${p.receipts}</td><td class="n">${eur(p.amount)}</td><td class="n">${eur(p.tips)}</td></tr>`).join('')}</table>
      ${rep.shifts.length ? `<div class="h-label">Hours</div><table class="t">${rep.shifts.map((sh) => `<tr><td>${esc(staffName(sh.staff))}</td><td>${hm(sh.in)}–${hm(sh.out)}</td><td class="n">${(sh.workedMs / 3600e3).toFixed(2)} h</td></tr>`).join('')}</table>` : ''}</div>
    <div class="card"><div class="h-label">Cash drawers</div>${rep.drawers.length ? `<table class="t"><tr><th>Device</th><th class="n">Expected</th><th class="n">Counted</th><th class="n">Diff.</th></tr>${rep.drawers.map((d) => `<tr><td>${esc(d.device)}</td><td class="n">${eur(d.expected)}</td><td class="n">${eur(d.counted)}</td><td class="n" style="color:${d.variance ? 'var(--orange)' : 'var(--green)'}">${eur(d.variance)}</td></tr>`).join('')}</table>` : '<div class="dim">No drawer closed yet</div>'}</div></div>`;
}
// ---------- DASHBOARD (manager) ----------
// Today, this week against last week, kitchen speed, open orders, alerts, and the activity log.
const pct = (a, b) => (b ? `${a >= b ? '+' : '−'}${Math.abs(Math.round((a - b) / b * 100))}%` : '');
function renderDashboard() {
  const c = cfg(); const d = C.dashboard(c, S(), new Date().toISOString());
  const k = d.kitchen; const w = d.week;
  const kpi = (l, v, sub = '') => `<div class="kpi"><div class="l">${l}</div><div class="v">${v}</div>${sub ? `<div class="dim" style="font-size:12px;margin-top:2px">${sub}</div>` : ''}</div>`;
  const alerts = [
    d.alerts.lateTickets ? `${d.alerts.lateTickets} ticket(s) over ${c.kdsLateMinutes || 20} min in the kitchen` : '',
    d.alerts.rejectedPayments ? `${d.alerts.rejectedPayments} refused payment(s) to sort out` : '',
    d.alerts.soldOut ? `${d.alerts.soldOut} dish(es) sold out` : '',
    ...(store.onlineInfo?.held || []).map((h) => `Website order ${h.externalId} is waiting (dish not on the menu)`),
  ].filter(Boolean);
  const maxDay = Math.max(1, ...w.days.map((x) => (d.pilot ? x.orders : x.sales || 0)));
  const items = {};
  for (const o of Object.values(S().orders)) if (o.status !== 'cancelled') for (const l of o.lines) if (l.status !== 'void') (items[l.itemId] ||= { name: l.name, qty: 0 }).qty += l.qty;
  const top = Object.values(items).sort((a, b) => b.qty - a.qty).slice(0, 8);
  const row = (l, a, b, money) => `<tr><td>${l}</td><td class="n mono">${money ? (a == null ? '—' : eur(a)) : a}</td><td class="n mono dim">${money ? (b == null ? '—' : eur(b)) : b}</td><td class="n">${a != null && b ? pct(a, b) : ''}</td></tr>`;
  return `<div class="pane">
    ${alerts.length ? `<div class="warn" style="margin-bottom:12px">${alerts.map(esc).join(' · ')}</div>` : ''}
    <div class="h-label">Today, live</div>
    <div class="kpis">
      ${d.pilot ? kpi('Sales', 'Main till', 'Noren OS takes no money in the pilot') : kpi('Sales incl. VAT', eur(d.report.gross), `${d.report.receipts} receipt(s) · tips ${eur(d.report.tips)}`)}
      ${kpi('Orders', d.today.orders, `${d.open.orders} open now`)}
      ${kpi('Guests', d.today.covers, d.pilot || !d.today.covers ? '' : `${eur(d.report.avgPerCover)} per guest`)}
      ${kpi('Online orders', d.today.online, d.open.online ? `${d.open.online} still open` : '')}
      ${kpi('Kitchen time', k.avgMin == null ? '—' : `${k.avgMin} min`, 'sent to ready, average')}
      ${kpi('Late tickets', k.late + k.lateOpen, `over ${c.kdsLateMinutes || 20} min`)}
    </div>
    <div class="grid2">
      <div class="card"><div class="h-label">This week against last week</div>
        <table class="t"><tr><td></td><td class="n dim">Last 7 days</td><td class="n dim">7 days before</td><td></td></tr>
        ${d.pilot ? '' : row('Sales', w.thisWeek.sales, w.lastWeek.sales, true)}
        ${row('Orders', w.thisWeek.orders, w.lastWeek.orders)}${row('Guests', w.thisWeek.covers, w.lastWeek.covers)}
        ${row('Online orders', w.thisWeek.online, w.lastWeek.online)}${row('Kitchen tickets', w.thisWeek.tickets, w.lastWeek.tickets)}</table>
        <div class="dim" style="font-size:12px;margin-top:6px">Counts closed ${d.pilot ? 'services' : 'days'} only; today is added when it is closed.</div></div>
      <div class="card"><div class="h-label">${d.pilot ? 'Orders' : 'Sales'} per ${d.pilot ? 'service' : 'day'}, last 7 days</div>
        ${w.days.length ? w.days.map((x) => { const v = d.pilot ? x.orders : x.sales || 0; return `<div class="bar-row"><span class="bl">${new Date(x.at).toLocaleDateString('nl-BE', { weekday: 'short', day: 'numeric', month: 'numeric' })}</span><span class="bar"><i style="width:${Math.round(v / maxDay * 100)}%"></i></span><span class="mono bv">${d.pilot ? v : eur(v)}</span></div>`; }).join('') : '<div class="dim">Nothing closed yet this week.</div>'}</div>
    </div>
    <div class="grid2">
      <div class="card"><div class="h-label">Kitchen per station, today</div>
        <table class="t">${k.stations.map((x) => `<tr><td>${esc(c.stations[x.station] || x.station)}</td><td class="n mono">${x.tickets} ticket(s)</td><td class="n mono">${x.avgMin == null ? '—' : x.avgMin + ' min'}</td><td class="n ${x.late ? '' : 'dim'}">${x.late} late</td></tr>`).join('') || '<tr><td class="dim">No tickets yet</td></tr>'}</table></div>
      <div class="card"><div class="h-label">Most ordered today</div>
        <table class="t">${top.map((x) => `<tr><td>${esc(x.name)}</td><td class="n mono">${x.qty}×</td></tr>`).join('') || '<tr><td class="dim">No orders yet</td></tr>'}</table></div>
    </div>
    <div class="card"><div class="row"><div class="h-label grow">Activity log</div>
      <div class="opts">${[['all', 'All'], ['money', 'Money'], ['order', 'Orders'], ['kitchen', 'Kitchen'], ['online', 'Online'], ['stock', 'Stock'], ['staff', 'Staff'], ['menu', 'Menu']].map(([kk, l]) => `<button class="opt ${(ui.actKind || 'all') === kk ? 'on' : ''}" data-act="act-kind" data-k="${kk}">${l}</button>`).join('')}
      <button class="btn sm" data-act="activity">${ui.activity ? 'Refresh' : 'Show'}</button></div></div>
      ${ui.activity ? `<table class="t">${ui.activity.filter((x) => (ui.actKind || 'all') === 'all' || x.kind === ui.actKind).slice(0, 150).map((x) => `<tr><td class="mono dim" style="white-space:nowrap">${hm(x.at)}</td><td><b>${esc(x.who)}</b> ${esc(x.text)}${x.refused ? ' <span style="color:var(--red)">· refused</span>' : ''}</td><td class="n dim">${esc(x.device)}</td></tr>`).join('') || '<tr><td class="dim">Nothing here yet</td></tr>'}</table>`
        : `<div class="dim" style="font-size:13px">${store.mode === 'server' ? 'Who did what and when: orders, payments, voids, kitchen, menu changes.' : 'The activity log needs the Noren OS server.'}</div>`}</div>
  </div>`;
}

// ---------- STOCK ----------
// Count what is there; the list turns orange at the minimum and red at zero. Managers keep the list.
function renderStock() {
  const r = C.stockReport(S(), new Date().toISOString());
  const groups = {};
  // Counted by group (Vis, Drank...) when the list has groups, otherwise by supplier.
  const byGroup = r.items.some((x) => x.group);
  for (const x of r.items) (groups[byGroup ? x.group || 'Other' : x.supplier || 'No supplier'] ||= []).push(x);
  const badge = (x) => x.status === 'out' ? '<span class="st out">Out</span>' : x.status === 'low' ? '<span class="st low">Low</span>' : x.status === 'uncounted' ? '<span class="st">Not counted</span>' : '<span class="st ok">OK</span>';
  return `<div class="pane"><div class="row wrap" style="margin-bottom:12px"><div class="grow"><div style="font-size:18px;font-weight:600">Stock</div>
      <div class="muted">${r.out} out · ${r.low} low${r.stale.length ? ` · ${r.stale.length} not counted in 3 days` : ''}</div></div>
      ${isManager() ? '<button class="btn sm" data-act="stock-mail">Daily mail</button><button class="btn sm" data-act="stock-import">Import list</button><button class="btn sm primary" data-act="stock-new">+ Item</button>' : ''}</div>
    ${r.items.length ? Object.entries(groups).sort(([a], [b]) => a.localeCompare(b)).map(([sup, list]) => `<div class="card"><div class="h-label">${esc(sup)}</div><table class="t">
      ${list.map((x) => `<tr><td><b>${esc(x.name)}</b> ${badge(x)}<div class="dim" style="font-size:12px">minimum ${String(x.min).replace('.', ',')} ${esc(x.unit)}${byGroup && x.supplier ? ` · ${esc(x.supplier)}` : ''}${x.countedAt ? ` · counted ${new Date(x.countedAt).toLocaleDateString('nl-BE')} ${hm(x.countedAt)} by ${esc(staffName(x.countedBy))}` : ''}</div></td>
        <td class="n mono" style="font-size:18px">${x.qty == null ? '—' : String(x.qty).replace('.', ',')} <span class="dim" style="font-size:12px">${esc(x.unit)}</span></td>
        <td class="n" style="white-space:nowrap"><button class="btn sm" data-act="stock-count" data-id="${esc(x.id)}" aria-label="Count ${esc(x.name)}">Count</button>${isManager() ? ` <button class="btn sm ghost" data-act="stock-edit" data-id="${esc(x.id)}" aria-label="Edit ${esc(x.name)}">Edit</button>` : ''}</td></tr>`).join('')}</table></div>`).join('')
      : `<div class="empty">No stock items yet.${isManager() ? ' Add the products you want to keep an eye on, with a minimum.' : ' A manager adds them.'}</div>`}</div>`;
}
function stockItemForm(x, mgr, tok) {
  const isNew = !x;
  openModal(() => `<div class="modal-title">${isNew ? 'New stock item' : 'Edit ' + esc(x.name)}</div>
    <div class="col"><label class="muted" for="si-name">Name</label><input id="si-name" value="${esc(x?.name || '')}" maxlength="60">
    <div class="row"><div class="grow"><label class="muted" for="si-unit">Unit</label><input id="si-unit" value="${esc(x?.unit || '')}" placeholder="kg, pak, fles" maxlength="12"></div>
      <div class="grow"><label class="muted" for="si-min">Minimum</label><input id="si-min" inputmode="decimal" value="${x?.min ?? ''}"></div></div>
    <label class="muted" for="si-sup">Supplier</label><input id="si-sup" value="${esc(x?.supplier || '')}" maxlength="60">
    <label class="muted" for="si-group">Group (where it is counted, e.g. Vis, Drank)</label><input id="si-group" value="${esc(x?.group || '')}" maxlength="30">
    ${isNew ? '' : `<label class="row"><input type="checkbox" style="width:auto" id="si-hide" ${x.hidden ? 'checked' : ''}> <span>Not used any more (hide)</span></label>`}</div>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn primary grow" data-act="stock-save">Save</button></div>`, { id: x?.id || null, mgr, tok });
}
function parseStockFile(text) {
  let rows;
  const t = text.replace(/^\uFEFF/, '').trim();
  if (t.startsWith('[') || t.startsWith('{')) { const j = JSON.parse(t); rows = Array.isArray(j) ? j : j.items; } else {
    const lines = t.split(/\r?\n/).filter((l) => l.trim());
    const head = lines.shift().split(';').map((h) => h.trim().toLowerCase());
    rows = lines.map((l) => Object.fromEntries(l.split(';').map((v, i) => [head[i], v.trim()])));
  }
  if (!Array.isArray(rows) || !rows.length) throw new Error('No products in this file');
  const taken = [];
  return rows.slice(0, 500).map((r) => {
    const name = String(r.name || r.naam || '').trim().slice(0, 60);
    if (!name) throw new Error('Every product needs a name');
    const id = r.id && /^[a-z0-9][a-z0-9-]{0,39}$/.test(r.id) ? r.id : C.slugId(name, taken).slice(0, 40);
    taken.push(id);
    const min = stockNum(r.min ?? r.minimum ?? 0);
    return { id, name, unit: String(r.unit || r.eenheid || '').slice(0, 12), supplier: String(r.supplier || r.leverancier || '').slice(0, 60), group: String(r.group || r.groep || '').slice(0, 30), min: min == null || min < 0 ? 0 : min };
  });
}
const stockNum = (v) => { const n = Number(String(v).replace(',', '.').trim()); return String(v).trim() === '' || !Number.isFinite(n) ? null : n; };

function renderReports() {
  const s = S();
  let html = '<div class="pane">';
  if (cfg().fiscalMode !== 'certified') html += '<div class="warn" style="margin-bottom:12px">Training mode: these are management reports, not the official GKS Z-reports. A certified cash register is still required for VAT in Belgian horeca.</div>';
  if (typeof ui.reportView === 'string') {
    html += periodHtml(ui.reportView);
  } else if (ui.reportView != null) {
    const z = s.zReports.find((x) => x.zNo === ui.reportView);
    html += z ? reportHtml(z, `Z-report ${z.zNo}`, false) : '';
  } else {
    html += reportHtml(C.buildReport(cfg(), s), 'X-report (today, live)', true);
    html += receiptsHtml();
  }
  if (s.zReports.length) html += `<div class="card"><div class="h-label">Closed days</div>
    <div class="opts" style="margin-bottom:8px">${[['p7', 'Last 7 days'], ['p30', 'Last 30 days'], ['pall', 'All closed days']].map(([k, l]) => `<button class="opt ${ui.reportView === k ? 'on' : ''}" data-act="view-period" data-p="${k}">${l}</button>`).join('')}</div>
    <div class="opts">${s.zReports.slice(-30).reverse().map((z) => `<button class="opt" data-act="view-z" data-z="${z.zNo}">Z${z.zNo} · ${new Date(z.closedAt).toLocaleDateString('nl-BE')} · ${eur(z.gross)}</button>`).join('')}</div></div>`;
  return html + '</div>';
}
function periodZs(p) {
  const zs = S().zReports;
  return p === 'pall' ? zs : zs.slice(-(p === 'p7' ? 7 : 30));
}
function periodHtml(p) {
  const zs = periodZs(p); const m = C.mergeReports(zs);
  const vatTotal = m.byRate.reduce((a, b) => a + b.vat, 0);
  const maxDay = Math.max(1, ...m.perDay.map((d) => d.gross));
  return `<div class="row wrap" style="margin-bottom:12px"><div class="grow"><div style="font-size:18px;font-weight:600">${m.days} closed day(s): Z${m.fromZ} to Z${m.toZ}</div>
      <div class="muted">${m.from ? new Date(m.from).toLocaleDateString('nl-BE') : ''} to ${m.to ? new Date(m.to).toLocaleDateString('nl-BE') : ''}</div></div>
      <button class="btn sm" data-act="export-period" data-p="${p}">Export CSV</button><button class="btn sm ghost" data-act="report-live">Back to today</button></div>
    ${m.chainProblems.length ? `<div class="warn" style="margin-bottom:12px">Receipt chain problems: ${esc(m.chainProblems.join('; '))}</div>` : ''}
    <div class="kpis"><div class="kpi"><div class="l">Sales incl. VAT</div><div class="v">${eur(m.gross)}</div></div>
      <div class="kpi"><div class="l">Per day</div><div class="v">${eur(m.avgPerDay)}</div></div>
      <div class="kpi"><div class="l">Covers</div><div class="v">${m.covers}</div></div>
      <div class="kpi"><div class="l">Per cover</div><div class="v">${eur(m.avgPerCover)}</div></div>
      <div class="kpi"><div class="l">Tips</div><div class="v">${eur(m.tips)}</div></div>
      <div class="kpi"><div class="l">Voids / refunds</div><div class="v">${eur(m.voids.amount)} <span style="font-size:13px" class="muted">/ ${eur(m.refunds.amount)}</span></div></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Sales per day</div><div class="bars">${m.perDay.map((d) => `<div class="b" style="height:${Math.round((d.gross / maxDay) * 100)}%" title="Z${d.zNo} ${eur(d.gross)}"></div>`).join('')}</div>
      <div class="bars-l">${m.perDay.map((d) => `<span>${new Date(d.closedAt).toLocaleDateString('nl-BE', { day: 'numeric', month: 'numeric' })}</span>`).join('')}</div></div>
    <div class="card"><div class="h-label">VAT</div><table class="t"><tr><th>Rate</th><th class="n">Excl.</th><th class="n">VAT</th><th class="n">Incl.</th></tr>
      ${m.byRate.map((b) => `<tr><td>${b.rate}%</td><td class="n">${eur(b.net)}</td><td class="n">${eur(b.vat)}</td><td class="n">${eur(b.gross)}</td></tr>`).join('')}
      <tr><td><b>Total</b></td><td class="n">${eur(m.gross - vatTotal)}</td><td class="n">${eur(vatTotal)}</td><td class="n"><b>${eur(m.gross)}</b></td></tr></table></div></div>
    <div class="grid2"><div class="card"><div class="h-label">Payments</div><table class="t">${m.byMethod.map((x) => `<tr><td>${esc(x.method)}</td><td class="n">${x.count}</td><td class="n">${eur(x.amount)}</td></tr>`).join('')}</table></div>
    <div class="card"><div class="h-label">Top dishes (from each day's top 10)</div><table class="t">${m.topItems.map((i) => `<tr><td>${esc(i.name)}</td><td class="n">${i.qty}</td><td class="n">${eur(i.amount)}</td></tr>`).join('')}</table></div></div>`;
}
function receiptsHtml() {
  const s = S(); const list = s.receipts.slice().reverse();
  if (!list.length) return '';
  const refunded = {}; for (const f of s.refunds || []) refunded[f.receiptNo] = (refunded[f.receiptNo] || 0) + f.amount;
  return `<div class="card"><div class="h-label">Receipts today</div><table class="t"><tr><th>Receipt</th><th>Time</th><th>Table</th><th>Method</th><th class="n">Amount</th><th></th></tr>
    ${list.slice(0, 60).map((r) => `<tr><td class="mono">${esc(r.no)}${r.kind === 'refund' ? ` <span class="dim">refund of ${esc(r.refundOf)}</span>` : ''}</td><td>${hm(r.at)}</td><td>${r.table ?? 'takeaway'}</td><td>${esc(r.method)}</td><td class="n">${eur(r.amount)}${refunded[r.no] ? ` <span class="dim">(−${eur(refunded[r.no]).replace('€ ', '')})</span>` : ''}</td>
      <td class="n"><button class="btn sm ghost" data-act="show-receipt" data-no="${esc(r.no)}">View</button>${r.kind !== 'refund' && (refunded[r.no] || 0) < r.amount ? ` <button class="btn sm" data-act="refund" data-no="${esc(r.no)}">Refund</button>` : ''}</td></tr>`).join('')}</table></div>`;
}
function startRefund(no) {
  const r = S().receipts.find((x) => x.no === no); if (!r) return;
  const left = r.amount - (S().refunds || []).filter((f) => f.receiptNo === no).reduce((a, f) => a + f.amount, 0);
  requireManager(`refund on ${no}`, (mgr, tok) => promptBox('Refund', `Amount to give back (at most ${eur(left)})`, {
    value: (left / 100).toFixed(2).replace('.', ','), inputmode: 'decimal', okLabel: 'Next',
    onOk: (v) => setTimeout(() => promptBox('Reason for the refund', 'This is kept with the refund receipt', { okLabel: 'Refund', onOk: (reason) => {
      if (!reason.trim()) return toast('A reason is needed', 'err');
      try {
        const pr = C.prepareRefund(cfg(), S(), { receiptNo: no, amount: C.toCents(v), device, at: new Date().toISOString(), refundId: uid(device), staff: ctx().staff, approvedBy: mgr.id, method: r.method, reason: reason.trim() });
        if (act('payment.refund', pr, { approver: tok })) showReceipt(pr.receipt, 0, false);
      } catch (err) { toast(err.message, 'err'); }
    } }), 0),
  }));
}
function exportPeriod(p) {
  const rows = [['z', 'closed', 'gross', 'orders', 'covers']];
  for (const d of C.mergeReports(periodZs(p)).perDay) rows.push([d.zNo, d.closedAt, (d.gross / 100).toFixed(2), d.orders, d.covers]);
  download(`noren-${p}-days.csv`, rows.map((r) => r.map((x) => `"${String(x).replace(/"/g, '""')}"`).join(';')).join('\n'));
}
function reportText(rep, title) {
  const L = [cfg().location.name, title, `Dag ${rep.day}${rep.closedAt ? ' gesloten ' + new Date(rep.closedAt).toLocaleString('nl-BE') : ''}`, '-'.repeat(40)];
  L.push(`Omzet incl. BTW   ${eur(rep.gross)}`, `Tickets           ${rep.receipts}`, ...(rep.receiptRanges || []).map((x) => `  ${x.device}: ${x.first} .. ${x.last}`), `Terugbetalingen   ${rep.refunds?.count || 0} / ${eur(rep.refunds?.amount || 0)}`, `Afronding cash    ${eur(rep.rounding || 0)}`, ...(rep.rejectedPayments?.length ? [`NIET AANVAARD     ${rep.rejectedPayments.length} betaling(en)`] : []), `Couverts          ${rep.covers}`, `Fooien            ${eur(rep.tips)}`, `Annulaties        ${rep.voids.count} / ${eur(rep.voids.amount)}`, '-'.repeat(40), 'BTW%       Excl.       BTW       Incl.');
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
  download(`noren-day${s.day.no}-receipts.csv`, csv);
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
      <div class="col"><label class="muted" for="dev-name">Device name (used in receipt numbers)</label><div class="row"><input id="dev-name" value="${esc(device)}" maxlength="8"><button class="btn sm" data-act="dev-rename">Save</button></div>
      <label class="row"><input type="checkbox" style="width:auto" data-act="kds-mode" ${ui.kdsMode ? 'checked' : ''}> <span>Use this device as a kitchen screen (no login, kitchen only)</span></label>
      <div class="muted" style="font-size:12px">Stations shown on the kitchen screen are picked on the Kitchen tab.</div></div></div>
    <div class="card"><div class="h-label">Sync</div>
      <div class="muted">${store.mode === 'server' ? `Connected to the Noren OS server · ${store.online ? 'online' : 'offline'} · ${store.outbox.length} waiting · event ${store.base.seq}` : 'This device works on its own (no server). Data stays on this tablet.'}</div>
      <div class="row wrap" style="margin-top:10px">${store.mode === 'server' ? '<button class="btn sm" data-act="mode-local">Work without server</button>' : '<button class="btn sm" data-act="mode-server">Look for server</button>'}
      <button class="btn sm" data-act="set-key">Server key</button>
      ${store.mode === 'server' ? (LS.get('deviceLinked', false) ? '<span class="dim" style="font-size:12px">Linked with its own key</span>' : '<button class="btn sm primary" data-act="link-device">Link this tablet (manager)</button>') + '<button class="btn sm" data-act="list-devices">Linked tablets</button>' : ''}</div></div></div>
    ${isManager() ? `<div class="card"><div class="h-label">Menu</div><div class="muted" style="font-size:13px">Prices, names, allergens, hidden dishes and new dishes. Saved on the server and sent to every tablet.</div><div class="row wrap" style="margin-top:10px"><button class="btn primary" data-act="menu-editor">Edit the menu</button><button class="btn" data-act="menu-import">Import a menu file</button></div></div>
      <div class="card"><div class="h-label">Online orders</div><div class="muted" style="font-size:13px">Orders from the website or another platform go straight to the kitchen screen. Each connection gets its own key, shown once.</div><button class="btn" style="margin-top:10px" data-act="integrations">Connections</button></div>` : ''}
    <div class="grid2"><div class="card"><div class="h-label">Printers</div><div class="muted" style="font-size:13px">Printers and what prints where are set on the server in printers.json. Check them here, then test what each station prints.</div>
      <button class="btn primary" style="margin-top:10px" data-act="printers">Check printers</button>
      <div class="opts" style="margin-top:10px">${[...Object.keys(c.stations), 'receipt', 'order', 'pickup'].map((k) => `<button class="opt" data-act="print-test" data-t="${k}">${esc(c.stations[k] || { receipt: 'Receipt', order: 'Order copy', pickup: 'Pickup slip' }[k])}</button>`).join('')}</div></div>
    <div class="card"><div class="h-label">Data</div><div class="row wrap"><button class="btn sm" data-act="export-all">Export everything (JSON)</button><button class="btn sm red" data-act="reset-device">Reset this device</button></div>
      <div class="dim" style="font-size:12px;margin-top:8px">Noren OS ${C.VERSION} · ${esc(c.location.name)} · fiscal mode: ${esc(c.fiscalMode)}</div></div></div>
    ${pilot() ? `<div class="card"><div class="h-label">Kitchen-screen pilot</div><div class="pilot">Payments, cash drawers, hours and Z-reports stay on the main (certified) till. Noren OS only runs the floor and the kitchen screens.</div>
      <button class="btn red" style="margin-top:10px" data-act="end-service">End service (clear the kitchen screens)</button></div>` : ''}
    ${errs.length ? `<div class="card"><div class="h-label">Last rejected actions</div>${errs.map((e) => `<div class="dim" style="font-size:12px">${esc(e.type)}: ${esc(e.msg)}</div>`).join('')}</div>` : ''}
    <div class="note">${esc(c.fiscalNote || '')}</div></div>`;
}

// ---------- alerts: money that a tablet took but the system did not accept ----------
function alertsHtml() {
  if (!ui.user && !ui.kdsMode) return '';
  const out = [];
  if (store.needsLink) out.push('<div class="warn"><span class="grow"><b>This tablet is not linked yet.</b> A manager links it once in Settings. Until then nothing is saved on the server.</span><button class="btn sm" data-act="tab" data-tab="settings">Settings</button></div>');
  if (store.authProblem) out.push('<div class="warn"><span class="grow"><b>The server refused this tablet\'s key.</b> It may have been revoked. A manager can link it again in Settings.</span></div>');
  const oi = store.onlineInfo;
  if (oi?.error) out.push(`<div class="warn"><span class="grow"><b>Website orders are not coming in:</b> ${esc(oi.error)}. Check the internet connection; the website still has every order.</span></div>`);
  for (const h of oi?.held || []) out.push(`<div class="warn"><span class="grow"><b>Website order ${esc(h.externalId)}${h.name ? ' (' + esc(h.name) + ')' : ''} is waiting:</b> ${h.unknown?.length ? `dish(es) not on the TableFlow menu: ${esc(h.unknown.join(', '))}. Add them in the menu (or import the website menu); the order then comes in by itself.` : esc(h.why || '')}</span></div>`);
  if (store.configChanged) out.push('<div class="note"><span class="grow">The menu or settings changed on the server and were loaded.</span><button class="btn sm ghost" data-act="config-ack">OK</button></div>');
  for (const x of (S().rejectedPayments || []).filter((r) => !r.resolved)) {
    out.push(`<div class="warn"><span class="grow"><b>Payment not accepted:</b> ${eur(x.amount || 0)} ${esc(x.method || '')} on ${esc(x.device)} by ${esc(staffName(x.staff))} at ${hm(x.at)}. ${esc(x.msg)}. Refund the guest or charge the right bill again.</span>
      <button class="btn sm" data-act="resolve-rejected" data-id="${esc(x.id)}">Mark sorted out</button></div>`);
  }
  for (const x of store.rejected.filter((r) => !(S().rejectedPayments || []).some((p) => p.id === r.id))) {
    out.push(`<div class="warn"><span class="grow"><b>Not saved:</b> ${esc(x.type)}${x.amount ? ' ' + eur(x.amount) : ''} at ${hm(x.at)}. ${esc(x.msg)}</span><button class="btn sm ghost" data-act="dismiss-rejected" data-id="${esc(x.id)}">OK</button></div>`);
  }
  return out.join('');
}

// ---------- MENU IMPORT and ONLINE CONNECTIONS (manager) ----------
function menuImportPreview(menu, p, tok) {
  openModal(() => {
    const m = modalState; const x = m.p;
    const row = (ch) => ch.op === 'cat.add' ? `New category <b>${esc(ch.cat.name)}</b>`
      : ch.op === 'item.add' ? `New dish <b>${esc(ch.item.name)}</b> · <span class="mono">${eur(ch.item.price)}</span>`
      : ch.fields.hidden === true ? `Hide <b>${esc(itemById(ch.id)?.name || ch.id)}</b>`
      : `<b>${esc(itemById(ch.id)?.name || ch.id)}</b>: ${Object.entries(ch.fields).map(([k, v]) => k === 'price' ? `price ${eur(itemById(ch.id)?.price ?? 0)} → ${eur(v)}` : k === 'hidden' ? 'back on the menu' : esc(k)).join(', ')}`;
    return `<div class="modal-title">Import menu: check before saving</div>
      <div class="modal-sub">${x.counts.add} new · ${x.counts.update} changed · ${x.counts.categories} new categories${x.counts.hide ? ` · ${x.counts.hide} hidden` : ''}${x.skipped.length ? ` · ${x.skipped.length} skipped` : ''}. Modifiers and kitchen settings in Noren OS stay as they are.</div>
      <div style="max-height:46vh;overflow:auto"><table class="t">${x.changes.map((ch) => `<tr><td>${row(ch)}</td></tr>`).join('') || '<tr><td class="dim">Nothing to change: the menus already match.</td></tr>'}
      ${x.skipped.map((k) => `<tr><td class="dim">Skipped ${esc(k.id ?? '?')}: ${esc(k.why)}</td></tr>`).join('')}</table></div>
      <label class="row" style="margin-top:10px"><input type="checkbox" style="width:auto" data-act="menu-import-hide" ${m.hide ? 'checked' : ''}> <span>Hide dishes that are not in this file</span></label>
      <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn primary grow" data-act="menu-import-apply" ${x.changes.length ? '' : 'disabled'}>Save ${x.changes.length} change(s)</button></div>`;
  }, { menu, p, tok, hide: false }, true);
}
function integrationsModal({ integrations, pull }, tok) {
  openModal(() => `<div class="modal-title">Online connections</div><div class="modal-sub">A key can only hand in orders. Revoke it and it stops at once.</div>
    ${pull ? `<div class="card"><b>Website (fetched by Noren OS)</b><div class="dim" style="font-size:12px">${pull.lastError ? `Problem: ${esc(pull.lastError)}` : pull.lastOkAt ? `Last checked ${hm(pull.lastOkAt)}` : 'Starting'}${pull.held.length ? ` · ${pull.held.length} order(s) waiting` : ''}</div></div>` : ''}
    <table class="t">${integrations.map((x) => `<tr><td><b>${esc(x.name)}</b></td><td class="dim">${new Date(x.createdAt).toLocaleDateString('nl-BE')} · ${esc(staffName(x.by))}</td>
      <td class="n">${x.revokedAt ? '<span class="dim">revoked</span>' : `<button class="btn sm red" data-act="int-revoke" data-n="${esc(x.name)}">Revoke</button>`}</td></tr>`).join('') || '<tr><td class="dim">No keys yet</td></tr>'}</table>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button><button class="btn primary grow" data-act="int-create">+ New key</button></div>`, { tok }, true);
}

// ---------- MENU EDITOR (manager) ----------
// Changes apply to new orders at once on every tablet. Lines already ordered keep their price.
function openMenuEditor(tok) {
  ui.menuTok = tok; ui.menuCat = ui.menuCat || cfg().menu.categories[0]?.id;
  openModal(() => {
    const c = cfg(); const items = c.menu.items.filter((i) => i.cat === ui.menuCat);
    const unchecked = c.menu.items.filter((i) => i.allergensChecked === false && !i.hidden).length;
    return `<div class="row"><div class="grow"><div class="modal-title">Menu</div><div class="modal-sub">Changes go to every tablet at once. Dishes already ordered keep their price.${unchecked ? ` · ${unchecked} dish(es) with allergens not checked yet` : ''}</div></div>
        <button class="btn sm primary" data-act="menu-new">+ New dish</button></div>
      <div class="cats">${c.menu.categories.map((k) => `<button class="chip ${ui.menuCat === k.id ? 'active' : ''}" data-act="menu-cat" data-id="${esc(k.id)}">${esc(k.name)}</button>`).join('')}</div>
      <div style="max-height:52vh;overflow:auto"><table class="t">${items.map((i) => `<tr><td><b>${esc(i.name)}</b>${i.hidden ? ' <span class="dim">· hidden</span>' : ''}<div class="al">${i.allergens?.length ? esc(allergenText(i)) : (i.allergensChecked ? 'no allergens' : 'allergens not filled in')}</div></td>
        <td class="n mono">${eur(i.price)}</td><td class="n"><button class="btn sm" data-act="menu-edit" data-id="${esc(i.id)}" aria-label="Edit ${esc(i.name)}">Edit</button></td></tr>`).join('') || '<tr><td class="dim">No dishes in this category</td></tr>'}</table></div>
      <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button></div>`;
  }, {}, true);
}
function menuItemForm(item, isNew) {
  const c = cfg();
  const sel = (id, opts, val) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(val) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  openModal((m) => `<div class="modal-title">${isNew ? 'New dish' : esc(item.name)}</div>
    <div class="col"><label class="muted" for="mi-name">Name</label><input id="mi-name" value="${esc(m.name)}" maxlength="80" autocomplete="off">
    <label class="muted" for="mi-price">Price incl. VAT</label><input id="mi-price" inputmode="decimal" value="${esc(m.price)}">
    ${isNew ? `<div class="row wrap"><div class="col grow"><label class="muted" for="mi-cat">Category</label>${sel('mi-cat', c.menu.categories.map((k) => [k.id, k.name]), m.cat)}</div>
      <div class="col grow"><label class="muted" for="mi-vat">VAT class</label>${sel('mi-vat', Object.keys(c.vat.dinein).filter((k) => !k.startsWith('_')).map((k) => [k, k]), m.vat)}</div>
      <div class="col grow"><label class="muted" for="mi-station">Station</label>${sel('mi-station', Object.entries(c.stations), m.station)}</div>
      <div class="col grow"><label class="muted" for="mi-course">Course</label>${sel('mi-course', Object.entries(c.courses), m.course)}</div></div>` : ''}
    <div class="muted" id="al-l">Allergens</div><div class="opts" role="group" aria-labelledby="al-l">${Object.entries(C.ALLERGENS).map(([k, l]) => `<button class="opt ${m.allergens.includes(k) ? 'on' : ''}" data-act="mi-al" data-k="${k}">${esc(l)}</button>`).join('')}</div>
    <label class="row"><input type="checkbox" id="mi-checked" style="width:auto" ${m.checked ? 'checked' : ''}> <span>Allergens checked by the chef</span></label>
    <label class="row"><input type="checkbox" id="mi-hidden" style="width:auto" ${m.hidden ? 'checked' : ''}> <span>Hidden from the menu (not orderable)</span></label></div>
    <div class="row" style="margin-top:14px"><button class="btn grow" data-act="menu-back">Back</button><button class="btn grow primary" data-act="menu-save">Save</button></div>`,
  { item, isNew, name: item.name || '', price: item.price != null ? (item.price / 100).toFixed(2).replace('.', ',') : '', cat: item.cat || ui.menuCat, vat: item.vat || 'food', station: item.station || Object.keys(c.stations)[0], course: item.course ?? 1,
    allergens: [...(item.allergens || [])], checked: item.allergensChecked !== false && !isNew, hidden: !!item.hidden }, true);
}
function menuFormRead(m) {
  m.name = $('mi-name').value; m.price = $('mi-price').value; m.checked = $('mi-checked').checked; m.hidden = $('mi-hidden').checked;
  if ($('mi-cat')) { m.cat = $('mi-cat').value; m.vat = $('mi-vat').value; m.station = $('mi-station').value; m.course = Number($('mi-course').value); }
}
async function menuSave() {
  const m = modalState; menuFormRead(m);
  const price = C.toCents(m.price);
  if (!m.name.trim()) return toast('A name is needed', 'err');
  if (!(price >= 0) || !/\d/.test(m.price)) return toast('Enter a price', 'err');
  const fields = { name: m.name.trim(), price, allergens: m.allergens, allergensChecked: m.checked, hidden: m.hidden || null };
  const change = m.isNew
    ? { op: 'item.add', item: { id: C.slugId(m.name, cfg().menu.items.map((i) => i.id)), ...fields, hidden: m.hidden || undefined, cat: m.cat, vat: m.vat, station: m.station, course: m.course } }
    : { op: 'item.update', id: m.item.id, fields };
  try {
    await store.saveMenu([change], ui.menuTok);
    toast('Menu saved', 'ok'); ui.menuCat = m.cat || ui.menuCat; openMenuEditor(ui.menuTok);
  } catch (err) { toast(err.message, 'err'); }
}

// ---------- render ----------
const PANELS = { stock: renderStock, dashboard: renderDashboard, floor: renderFloor, order: renderOrder, kitchen: renderKitchen, reports: renderReports, staff: renderStaff, settings: renderSettings };
let lastAlerts = '';
function render() {
  if (!store.config) return;
  if (!tabs().some(([k]) => k === ui.tab)) ui.tab = tabs()[0][0];
  LS.set('tab', ui.tab);
  renderTop();
  const scroll = document.querySelector('.pane')?.scrollTop || 0;
  const sideScroll = document.querySelector('.side-body')?.scrollTop || 0;
  draw($('main'), PANELS[ui.tab]());
  const al = alertsHtml(); if (al !== lastAlerts) { lastAlerts = al; draw($('alerts'), al); } // only when it changed: it is read out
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
  'bookings': () => openModal(renderBookings, {}, true),
  'booking-seat': (d) => {
    const r = store.reservations.find((x) => x.id === d.id); closeModal();
    if (!r) return render();
    const free = r.tables.map(Number).find((id) => S().tables[id] && !S().tables[id].orderId);
    if (free != null) seatBooking(r, free);
    else { ui.seating = r.id; ui.tab = 'floor'; ui.tableId = null; } // no table yet, or it is still in use
    render();
  },
  'booking-seat-here': (d) => { const r = store.reservations.find((x) => x.id === d.id); if (r) seatBooking(r, ui.tableId); render(); },
  'booking-noshow': (d) => { store.setReservation({ id: d.id, status: 'noshow' }); if (modalState) renderModal(); },
  'booking-left': (d) => { store.setReservation({ id: d.id, status: 'done' }); if (modalState) renderModal(); },
  'booking-undo': (d) => { store.setReservation({ id: d.id, status: 'ok' }); if (modalState) renderModal(); },
  'seating-stop': () => { ui.seating = null; render(); },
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
  'course': (d) => { const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line); const order = Object.keys(cfg().courses || { 0: 1, 1: 1, 2: 1, 3: 1 }).map(Number).sort((x, y) => x - y); act('line.update', { orderId: o.id, lineId: l.lineId, course: order[(order.indexOf(l.course) + 1) % order.length] }); },
  'note': (d) => { const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line); promptBox('Note for the kitchen', l.name, { value: l.note, onOk: (v) => act('line.update', { orderId: o.id, lineId: l.lineId, note: v.trim() }) }); },
  'void': (d) => {
    const o = currentOrder(); const l = o.lines.find((x) => x.lineId === d.line);
    promptBox(`Void ${l.qty}× ${l.name}`, 'Reason (kept in the report)', { okLabel: 'Void', onOk: (reason) => {
      if (!reason.trim()) return toast('A reason is needed', 'err');
      requireManager('void ' + l.name, (mgr, tok) => { act('line.void', { orderId: o.id, lineId: l.lineId, reason: reason.trim(), approvedBy: mgr.id }, { approver: tok }); render(); });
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
  'close-day': () => requireManager('close the day', (mgr, tok) => confirmBox('Close the day?', 'This stores the Z-report and starts a new business day. Open orders and open cash drawers block it.', 'Close day', () => {
    const rep = C.buildReport(cfg(), S());
    if (store.mode === 'local') exportCsv();
    if (act('day.close', { approvedBy: mgr.id }, { approver: tok })) { toast('Day closed', 'ok'); printText(reportText({ ...rep, closedAt: new Date().toISOString() }, 'Z-RAPPORT ' + rep.day)); }
  }, true)),
  'clock': (d) => {
    // The person confirms with their own PIN, or a manager confirms for them (approvedBy).
    const go = (extra, auth) => { act(d.ev, { staff: d.staff, ...extra }, auth); render(); };
    if (ui.user?.id === d.staff) return go({}, { staff: ui.token });
    if (isManager()) return go({ approvedBy: ui.user.id }, { staff: null, approver: ui.token });
    pinModal(`${staffName(d.staff)}: confirm`, (st, tok) => {
      if (st.id === d.staff) go({}, { staff: tok });
      else if (['manager', 'admin'].includes(st.role)) go({ approvedBy: st.id }, { staff: null, approver: tok });
      else toast('Wrong person', 'err');
    });
  },
  'close-elsewhere': () => { const o = currentOrder(); if (!o) return; confirmBox('Bill paid on the main till?', 'The table is freed and the kitchen tickets are closed. Noren OS records no payment.', 'Yes, paid', () => { if (act('order.close', { orderId: o.id })) { ui.tableId = null; ui.orderId = null; } }); },
  'end-service': () => requireManager('end the service', (mgr, tok) => confirmBox('End the service?', 'All tickets and finished orders are cleared. Open tables block this.', 'End service', () => { if (act('service.end', { approvedBy: mgr.id }, { approver: tok })) toast('Service ended', 'ok'); }, true)),
  'refund': (d) => startRefund(d.no),
  'show-receipt': (d) => { const r = S().receipts.find((x) => x.no === d.no); if (r) showReceipt(r, 0, false, true); },
  'view-period': (d) => { ui.reportView = d.p; render(); },
  'export-period': (d) => exportPeriod(d.p),
  'dismiss-rejected': (d) => store.dismissRejected(d.id),
  'config-ack': () => { store.configChanged = false; render(); },
  'menu-editor': () => requireManager('edit the menu', (mgr, tok) => {
    if (store.mode === 'server' && !tok) return toast('Editing the menu needs the server: connect first', 'err');
    openMenuEditor(tok);
  }),
  'menu-import': () => requireManager('import a menu', (mgr, tok) => {
    if (store.mode !== 'server' || !tok) return toast('Importing needs the server: connect first', 'err');
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'application/json,.json';
    inp.onchange = async () => {
      try {
        const menu = JSON.parse(await inp.files[0].text());
        const p = await store.importMenu(menu, {}, tok);
        menuImportPreview(menu, p, tok);
      } catch (err) { toast(err instanceof SyntaxError ? 'This file is not a menu export (JSON)' : err.message, 'err'); }
    };
    inp.click();
  }),
  'menu-import-apply': async () => {
    const m = modalState; if (!m) return;
    try { const r = await store.importMenu(m.menu, { hideMissing: m.hide, apply: true }, m.tok); closeModal(); toast(`Menu imported: ${r.changes.length} change(s)`, 'ok'); } catch (err) { toast(err.message, 'err'); }
  },
  'menu-import-hide': async (d, el) => { const m = modalState; try { m.hide = el.checked; m.p = await store.importMenu(m.menu, { hideMissing: m.hide }, m.tok); renderModal(); } catch (err) { toast(err.message, 'err'); } },
  'integrations': () => requireManager('manage online connections', async (mgr, tok) => {
    if (store.mode !== 'server' || !tok) return toast('Needs the server: connect first', 'err');
    try { const j = await store.managerCall('api/integrations/list', {}, tok); integrationsModal(j, tok); } catch (err) { toast(err.message, 'err'); }
  }),
  'int-create': () => {
    const tok = modalState?.tok;
    promptBox('New connection', 'Name, for example "website" or "deliveroo"', { okLabel: 'Make key', onOk: async (name) => {
      try {
        const j = await store.managerCall('api/integrations/create', { name: name.trim() }, tok);
        openModal(() => `<div class="modal-title">Key for ${esc(j.name)}</div><div class="modal-sub">Copy it into the other system now. It is shown only this once; Noren OS keeps only a fingerprint.</div>
          <div class="card mono" style="word-break:break-all;user-select:all">${esc(j.integrationKey)}</div>
          <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Done</button></div>`, {});
      } catch (err) { toast(err.message, 'err'); }
    } });
  },
  'int-revoke': async (d) => { const tok = modalState?.tok; try { await store.managerCall('api/integrations/revoke', { name: d.n }, tok); toast(`${d.n} revoked`, 'ok'); closeModal(); } catch (err) { toast(err.message, 'err'); } },
  'stock-new': () => requireManager('add a stock item', (mgr, tok) => stockItemForm(null, mgr, tok)),
  // A stock list file: JSON [{id, name, unit, supplier, min}] or CSV with ; and a header row with those names.
  'stock-import': () => requireManager('import a stock list', (mgr, tok) => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,.csv,application/json,text/csv';
    inp.onchange = async () => {
      let rows;
      try { rows = parseStockFile(await inp.files[0].text()); } catch (err) { return toast(err.message, 'err'); }
      const cur = S().stock || {};
      const fresh = rows.filter((r) => !cur[r.id]).length;
      openModal(() => `<div class="modal-title">Import stock list</div><div class="modal-sub">${rows.length} products: ${fresh} new, ${rows.length - fresh} update an existing one. Counts stay as they are.</div>
        <div class="muted" style="max-height:240px;overflow:auto;font-size:13px">${rows.map((r) => `${esc(r.name)} <span class="dim">· ${esc(r.group ? r.group + ' · ' : '')}${esc(r.supplier)} · min ${r.min} ${esc(r.unit)}</span>`).join('<br>')}</div>
        <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Cancel</button><button class="btn primary grow" data-act="stock-import-go">Import ${rows.length}</button></div>`, { rows, mgr, tok });
    };
    inp.click();
  }),
  'stock-import-go': () => {
    const m = modalState; let ok = 0;
    for (const r of m.rows) if (act('stock.item', { item: r, staff: m.mgr.id }, { staff: m.tok })) ok++;
    closeModal(); toast(`${ok} of ${m.rows.length} imported`, ok === m.rows.length ? 'ok' : 'err');
  },
  'stock-edit': (d) => requireManager('edit a stock item', (mgr, tok) => stockItemForm(S().stock[d.id], mgr, tok)),
  'stock-save': () => {
    const m = modalState; const name = $('si-name').value.trim(); const min = stockNum($('si-min').value);
    if (!name) return toast('Give it a name', 'err');
    if (min == null || min < 0) return toast('Minimum: a number, 0 or more', 'err');
    const taken = Object.keys(S().stock || {});
    const item = { id: m.id || C.slugId(name, taken).slice(0, 40), name, unit: $('si-unit').value.trim(), supplier: $('si-sup').value.trim(), group: $('si-group').value.trim(), min, ...(m.id ? { hidden: $('si-hide').checked } : {}) };
    if (act('stock.item', { item, staff: m.mgr.id }, { staff: m.tok })) { closeModal(); toast('Saved', 'ok'); }
  },
  'stock-count': (d) => { const x = S().stock[d.id]; promptBox(`Count: ${x.name}`, `How many ${x.unit || ''} are there now?`, { value: x.qty == null ? '' : String(x.qty).replace('.', ','), inputmode: 'decimal', okLabel: 'Save', onOk: (v) => { const n = stockNum(v); if (n == null || n < 0) return toast('A number, 0 or more', 'err'); act('stock.count', { itemId: x.id, qty: n }); } }); },
  'stock-mail': () => requireManager('see the daily stock mail', async (mgr, tok) => {
    try {
      const j = await store.managerCall('api/stock/mail', {}, tok);
      openModal(() => `<div class="modal-title">Daily stock mail</div>
        <div class="modal-sub">${j.configured ? `Every day at ${esc(j.at)} to ${esc(j.to.join(', '))}, only when something is low or out.${j.lastSentAt ? ` Last sent ${new Date(j.lastSentAt).toLocaleString('nl-BE')}.` : ''}${j.lastError ? ` Last problem: ${esc(j.lastError)}.` : ''}` : 'Off. To switch it on, put a mail.json with the mail account in the server\'s data folder (see the README).'}</div>
        <div class="card" style="white-space:pre-wrap;font-size:13px;max-height:40vh;overflow:auto">${j.preview ? esc(j.preview.subject + '\n\n' + j.preview.text) : 'Nothing is low or out right now: no mail would be sent today.'}</div>
        <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button>${j.configured && j.preview ? '<button class="btn primary grow" data-act="stock-mail-send">Send now</button>' : ''}</div>`, { tok });
    } catch (err) { toast(err.message, 'err'); }
  }),
  'stock-mail-send': async () => { const tok = modalState?.tok; try { const r = await store.managerCall('api/stock/mail', { send: true }, tok); closeModal(); toast(r.sent ? 'Stock mail sent' : (r.error || 'Nothing to send'), r.sent ? 'ok' : 'err'); } catch (err) { toast(err.message, 'err'); } },
  'act-kind': (d) => { ui.actKind = d.k; render(); },
  'activity': () => requireManager('see the activity log', async (mgr, tok) => {
    try { ui.activity = (await store.managerCall('api/activity', { limit: 300 }, tok || ui.token)).activity; render(); } catch (err) { toast(err.message, 'err'); }
  }),
  'menu-cat': (d) => { ui.menuCat = d.id; renderModal(); },
  'menu-edit': (d) => menuItemForm(itemById(d.id), false),
  'menu-new': () => menuItemForm({}, true),
  'menu-back': () => openMenuEditor(ui.menuTok),
  'menu-save': () => menuSave(),
  'mi-al': (d) => { const m = modalState; menuFormRead(m); const i = m.allergens.indexOf(d.k); if (i >= 0) m.allergens.splice(i, 1); else m.allergens.push(d.k); renderModal(); },
  'resolve-rejected': (d) => requireManager('sort out a payment', (mgr, tok) => promptBox('How was it sorted out?', 'For example: refunded on the card terminal', { okLabel: 'Save', onOk: (note) => { if (note.trim()) act('rejected.resolve', { rejectedId: d.id, note: note.trim(), approvedBy: mgr.id }, { approver: tok }); } })),
  'drawer-open': () => promptBox('Open cash drawer', 'Float (cash in the drawer at the start)', { value: '150,00', inputmode: 'decimal', okLabel: 'Open', onOk: (v) => act('drawer.open', { float: C.toCents(v) }) }),
  'drawer-close': () => promptBox('Close cash drawer', 'Count the cash in the drawer and enter the total', { inputmode: 'decimal', okLabel: 'Close drawer', onOk: (v) => { if (act('drawer.close', { counted: C.toCents(v) })) { const d = S().drawerLog.at(-1); toast(d.variance === 0 ? 'Drawer is exact' : `Difference ${eur(d.variance)}`, d.variance === 0 ? 'ok' : 'err'); } } }),
  'dev-rename': () => { const v = $('dev-name').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, ''); if (!v) return; if (S().chain[device]?.seq) return toast('This device already made receipts: keep its name', 'err'); if (LS.get('deviceLinked', false)) return toast('This tablet is linked under its name: keep it', 'err'); LS.set('device', v); location.reload(); },
  'kds-mode': (d, el) => { LS.set('kdsMode', el.checked); location.reload(); },
  'mode-local': () => confirmBox('Work without the server?', 'Only do this if there is no Noren OS server. Waiting events stay on this device.', 'Switch', () => store.setMode('local'), true),
  'mode-server': () => store.setMode('auto'),
  'link-device': () => requireManager('link this tablet', async (mgr, tok) => {
    if (!tok) return toast('Linking needs the server: connect first', 'err');
    try { await store.linkDevice(device, tok); toast('Tablet linked with its own key', 'ok'); setTimeout(() => location.reload(), 600); } catch (err) { toast(err.message, 'err'); }
  }),
  'list-devices': () => requireManager('see linked tablets', async (mgr, tok) => {
    if (!tok) return toast('Needs the server: connect first', 'err');
    try {
      const { devices, you } = await store.listDevices(tok);
      openModal(() => `<div class="modal-title">Linked tablets</div><div class="modal-sub">Revoke a tablet that is lost or replaced. Its key stops working at once.</div>
        <table class="t">${devices.map((d) => `<tr><td><b>${esc(d.device)}</b>${d.device === you ? ' <span class="dim">(this tablet)</span>' : ''}</td><td class="dim">${new Date(d.enrolledAt).toLocaleDateString('nl-BE')} · ${esc(staffName(d.by))}</td>
          <td class="n">${d.revokedAt ? '<span class="dim">revoked</span>' : `<button class="btn sm red" data-act="revoke-device" data-d="${esc(d.device)}">Revoke</button>`}</td></tr>`).join('') || '<tr><td class="dim">No linked tablets yet</td></tr>'}</table>
        <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button></div>`, { tok });
    } catch (err) { toast(err.message, 'err'); }
  }),
  'revoke-device': async (d) => { const tok = modalState?.tok; try { await store.revokeDevice(d.d, tok); toast(`${d.d} revoked`, 'ok'); closeModal(); } catch (err) { toast(err.message, 'err'); } },
  'set-key': () => promptBox('Server key', 'Only needed if the server was started with TF_KEY', { value: store.key, onOk: (v) => { store.setKey(v.trim()); location.reload(); } }),
  'print-test': async (d) => {
    if (store.mode !== 'server') return toast('Printing to printers needs the server', 'err');
    try { const r = await fetch('api/print-test', { method: 'POST', headers: store.headers(), body: JSON.stringify({ target: d.t }) }); const j = await r.json(); toast(j.error && j.configured == null ? j.error : j.ok === false ? `Printer did not answer: ${j.error}` : j.configured ? (j.backup ? `Printed on backup ${j.backup}` : 'Test sent') : 'No printer set for this: written to the print log', j.configured && j.ok !== false ? 'ok' : 'err'); } catch { toast('Server not reachable', 'err'); }
  },
  reprint: async (d) => {
    try { const r = await fetch('api/print-ticket', { method: 'POST', headers: store.headers(), body: JSON.stringify({ ticketId: d.id }) }); const j = await r.json(); toast(j.error ? j.error : j.configured ? 'Sent to the printer' : 'No printer for this station: written to the print log', j.configured ? 'ok' : 'err'); } catch { toast('Server not reachable', 'err'); }
  },
  printers: async () => {
    if (store.mode !== 'server') return toast('Printers need the server', 'err');
    let j;
    try { j = await (await fetch('api/printers', { headers: store.headers() })).json(); } catch { return toast('Server not reachable', 'err'); }
    const c = cfg();
    const routeName = (r) => { const [k, z] = r.split('@'); return (c.stations[k] || { receipt: 'Receipts', order: 'Order copy', pickup: 'Pickup slips' }[k] || k) + (z ? ` (${c.zones?.[z] || z})` : ''); };
    openModal(() => `<div class="modal-title">Printers</div><div class="modal-sub">${j.printers.length ? `${j.printers.filter((p) => p.ok).length} of ${j.printers.length} answer` : 'No printers in printers.json yet: tickets go to the print log on the server.'}</div>
      <table class="t">${j.printers.map((p) => `<tr><td><b>${esc(p.name)}</b> ${p.ok ? '<span class="st ok">OK</span>' : '<span class="st out">Not answering</span>'}
        <div class="dim" style="font-size:12px">${esc(p.id)} · ${esc(p.host)}:${p.port}${p.ok ? ` · ${p.ms} ms` : ` · ${esc(p.error || '')}`}</div>
        <div class="dim" style="font-size:12px">Prints: ${p.routes.length ? esc(p.routes.map(routeName).join(', ')) : 'nothing'}${p.backup ? ` · backup: ${esc(p.backup)}` : ''}</div></td>
        <td class="n"><button class="btn sm" data-act="print-test" data-t="${esc(p.id)}">Test</button></td></tr>`).join('')}</table>
      ${j.problems.length ? `<div class="warn" style="margin-top:10px">${j.problems.map(esc).join('<br>')}</div>` : ''}
      <div class="row" style="margin-top:14px"><button class="btn grow" data-act="modal-close">Close</button><button class="btn primary grow" data-act="printers">Check again</button></div>`, {});
  },
  'export-all': () => download(`noren-${device}-${new Date().toISOString().slice(0, 10)}.json`, { device, base: store.base, outbox: store.outbox, config: cfg() }),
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
document.addEventListener('change', (ev) => { if (ev.target.id === 'tendered' && modalState) setTimeout(renderModal, 0); }); // after the focus moved on
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && $('prompt-in') && document.activeElement === $('prompt-in')) { ev.preventDefault(); A['prompt-ok'](); } // or the same Enter also presses the button that gets the focus back
  if (ev.key === 'Enter' && ev.target.id === 'key-in') $('key-ok').click();
  if (ev.key === 'Escape' && modalState) A['modal-close']();
  // PIN pads also take a real keyboard.
  const press = modalState?.onPin ? modalPinKey : !modalState && document.querySelector('#lock.open .pinpad') ? lockKey : null;
  const k = /^\d$/.test(ev.key) ? ev.key : ev.key === 'Backspace' ? '⌫' : null;
  if (press && k && !ev.ctrlKey && !ev.metaKey && !ev.altKey) { ev.preventDefault(); press(k); }
});

// ---------- boot ----------
let lastErrCount = 0;
store.on((info) => {
  if (!store.config) return;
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

function keyScreen() {
  document.getElementById('lock').classList.add('open');
  document.getElementById('lock').innerHTML = `<div class="logo" style="font-size:22px;display:block">noren <em>OS</em></div>
    <div class="muted" style="max-width:420px;text-align:center">This tablet is not linked to the restaurant's Noren OS server yet. Enter the server key (ask the manager).</div>
    <input id="key-in" aria-label="Server key" type="password" autocomplete="off" style="max-width:320px">
    <button class="btn primary" id="key-ok">Link this tablet</button>`;
  document.getElementById('key-ok').onclick = () => { const v = document.getElementById('key-in').value.trim(); if (v) { store.setKey(v); location.reload(); } };
}
store.init().then(() => {
  if (!store.config && store.needsKey) return keyScreen(); if (globalThis.TF_SEED && !Object.keys(store.state.orders).length && !store.state.zReports.length) globalThis.TF_SEED({ store, C, uid, ctx: (staff) => ({ device, staff }) }); render(); }).catch((err) => { document.body.innerHTML = `<div class="empty">Could not start: ${esc(err.message)}</div>`; });
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
