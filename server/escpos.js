// escpos.js: tiny ESC/POS encoder for 80 mm network ticket printers (Epson TM-m30, Star, most
// "9100" printers) and a sender over raw TCP. No dependencies.
import net from 'node:net';
import { eur } from '../app/core.js';

const ESC = 0x1b; const GS = 0x1d;
const WIDTH = 42; // characters per line, font A on 80 mm paper

// Printers differ in code pages; plain ASCII is the safe default.
const ascii = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/€/g, 'EUR').replace(/[−–—]/g, '-').replace(/[·•]/g, '-').replace(/[^\x20-\x7e\n]/g, '?');

export class Ticket {
  constructor() { this.parts = [Buffer.from([ESC, 0x40])]; this.lines = []; }
  raw(...b) { this.parts.push(Buffer.from(b)); return this; }
  text(s = '') { const a = ascii(s); this.lines.push(a); this.parts.push(Buffer.from(a + '\n', 'ascii')); return this; }
  bold(on = true) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  big(on = true) { return this.raw(GS, 0x21, on ? 0x11 : 0x00); }
  center() { return this.raw(ESC, 0x61, 1); }
  left() { return this.raw(ESC, 0x61, 0); }
  line(ch = '-') { return this.text(ch.repeat(WIDTH)); }
  cols(l, r) { l = ascii(l); r = ascii(r); const sp = Math.max(1, WIDTH - l.length - r.length); return this.text(l.slice(0, WIDTH - r.length - 1) + ' '.repeat(sp) + r); }
  feed(n = 3) { return this.raw(ESC, 0x64, n); }
  cut() { return this.feed(4).raw(GS, 0x56, 0x00); }
  beep() { return this.raw(ESC, 0x42, 2, 2); }
  buffer() { return Buffer.concat(this.parts); }
  // plain text version for the print log
  toText() { return this.lines.join('\n'); }
}

const hhmm = (iso) => new Date(iso).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Brussels' });
const ORIGIN = { web: 'WEBSITE', app: 'APP', platform: 'LEVERPLATFORM' };

// Station ticket: food for the kitchen and sushi counter, drinks for the bar. Printed when a course
// is sent or fired. `opts.forPrinter` adds a line when a backup printer takes over.
export function kitchenTicket(config, t, opts = {}) {
  const k = new Ticket();
  const station = config.stations?.[t.station] || t.station;
  const drinks = t.course === 0;
  if (opts.forPrinter) k.center().bold().text(`** VOOR ${opts.forPrinter} (die printer is uit) **`).bold(false);
  if (opts.reprint) k.center().bold().text('** HERDRUK **').bold(false);
  k.center().bold().big().text(t.label).big(false);
  k.text(`${station}  -  ${drinks ? 'DRANKEN' : config.courses?.[t.course] || 'Gang ' + t.course}`).bold(false);
  if (t.online || t.type === 'takeaway') {
    k.bold().text(t.online ? `${ORIGIN[t.online.source] || 'ONLINE'} - ${t.online.fulfil === 'delivery' ? 'LEVERING' : 'AFHAAL'}` : 'AFHAAL').bold(false);
    if (t.online?.readyAt) k.bold().big().text('Klaar om ' + hhmm(t.online.readyAt)).big(false).bold(false);
  }
  k.text(`${hhmm(t.firedAt || t.createdAt)}  -  ${t.server === 'online' ? 'online' : t.server || ''}`).left().line();
  if (t.online?.note) k.bold().text('! ' + t.online.note).bold(false);
  for (const w of t.online?.warnings || []) k.text('? ' + w);
  if (t.online?.note || t.online?.warnings?.length) k.line();
  for (const l of t.lines) {
    if (l.void) { k.text(`GESCHRAPT ${l.qty}x ${l.name}`); continue; }
    k.bold().big().text(`${l.qty}x ${l.name}`).big(false).bold(false);
    if (l.mods) k.text('   ' + l.mods);
    if (l.note) k.bold().text('   ! ' + l.note).bold(false);
    if (l.seat) k.text('   plaats ' + l.seat);
  }
  return k.line().beep().cut();
}

// Front-of-house copy: everything that was just sent for one order, grouped by station, so the
// floor and the pass see the whole table on one slip.
export function orderTicket(config, tickets, opts = {}) {
  const k = new Ticket();
  const t0 = tickets[0];
  if (opts.forPrinter) k.center().bold().text(`** VOOR ${opts.forPrinter} (die printer is uit) **`).bold(false);
  k.center().bold().big().text(t0.label).big(false).text('BESTELLING').bold(false);
  k.text(`${hhmm(t0.createdAt)}  -  ${t0.server === 'online' ? 'online' : t0.server || ''}`).left().line();
  const by = {};
  for (const t of tickets) (by[t.station] ||= []).push(t);
  for (const [st, list] of Object.entries(by)) {
    k.bold().text((config.stations?.[st] || st).toUpperCase()).bold(false);
    for (const t of list) for (const l of t.lines) {
      if (l.void) continue;
      k.text(`${t.held ? '(wacht) ' : ''}${l.qty}x ${l.name}`);
      if (l.mods) k.text('   ' + l.mods);
      if (l.note) k.text('   ! ' + l.note);
    }
  }
  return k.line().cut();
}

// Pickup slip for takeaway and website orders: name, time, what goes in the bag, to tick off.
export function pickupTicket(config, order, tickets, opts = {}) {
  const k = new Ticket();
  if (opts.forPrinter) k.center().bold().text(`** VOOR ${opts.forPrinter} (die printer is uit) **`).bold(false);
  const on = order.online;
  k.center().bold().big().text(order.name || 'Afhaal').big(false);
  k.text(on ? `${ORIGIN[on.source] || 'ONLINE'} - ${on.fulfil === 'delivery' ? 'LEVERING' : 'AFHAAL'}` : 'AFHAAL').bold(false);
  if (on?.readyAt) k.big().text(hhmm(on.readyAt)).big(false);
  if (on?.externalId) k.text('Nr. ' + on.externalId);
  k.left().line();
  if (on?.note) k.bold().text('! ' + on.note).bold(false).line();
  for (const t of tickets) for (const l of t.lines) {
    if (l.void) continue;
    k.text(`[ ] ${l.qty}x ${l.name}`);
    if (l.mods) k.text('      ' + l.mods);
  }
  k.line();
  for (const c of opts.checklist?.length ? opts.checklist : ['Alles in de zak, naam erop']) k.text('[ ] ' + c);
  return k.cut();
}

export function receiptTicket(config, r) {
  const k = new Ticket();
  const loc = config.location || {};
  k.center().bold().big().text(loc.name).big(false).bold(false).text(loc.address).text('BTW ' + (loc.vatNo || '')).left().line();
  k.text(`Ticket ${r.no}`).text(new Date(r.at).toLocaleString('nl-BE')).text((r.table != null ? 'Tafel ' + r.table : 'Afhaal') + '  ·  ' + (r.staff || '')).line();
  for (const l of r.lines) {
    k.cols(`${l.qty} x ${l.name}`, eur(l.qty * l.unit).replace('€ ', ''));
    if (l.mods) k.text('    ' + l.mods);
  }
  k.line();
  if (r.partial) k.cols('Totaal rekening', eur(r.orderTotal)).cols('Dit deel', eur(r.amount));
  k.bold().cols('TOTAAL', eur(r.amount)).bold(false);
  if (r.tip) k.cols('Fooi', eur(r.tip));
  k.cols('Betaald: ' + r.method, eur(r.amount + (r.tip || 0)));
  k.line().text('BTW      Excl.      BTW      Incl.');
  for (const b of r.byRate) k.text(`${String(b.rate).padStart(2)}%  ${eur(b.net).padStart(9)} ${eur(b.vat).padStart(8)} ${eur(b.gross).padStart(10)}`);
  k.line();
  if (config.fiscalMode !== 'certified') k.center().bold().text('GEEN GELDIG BTW-KASTICKET').bold(false).text('Testmodus / niet-gecertificeerd').left();
  k.text('Hash ' + r.hash.slice(0, 16));
  return k.cut();
}

export function send(printer, buf, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: printer.host, port: printer.port || 9100 });
    const done = (err) => { sock.destroy(); err ? reject(err) : resolve(); };
    sock.setTimeout(timeoutMs, () => done(new Error(`Printer ${printer.host} did not answer`)));
    sock.on('error', done);
    sock.on('connect', () => sock.end(buf, () => done()));
  });
}
