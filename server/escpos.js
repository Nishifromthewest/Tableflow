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

export function kitchenTicket(config, t) {
  const k = new Ticket();
  const station = config.stations?.[t.station] || t.station;
  const time = new Date(t.firedAt || t.createdAt).toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' });
  k.center().bold().big().text(t.label).big(false).text(`${station}  ·  ${config.courses?.[t.course] || 'Course ' + t.course}`).bold(false);
  k.text(`${time}  ·  ${t.server || ''}`).left().line();
  for (const l of t.lines) {
    if (l.void) { k.text(`VOID ${l.qty}x ${l.name}`); continue; }
    k.bold().big().text(`${l.qty}x ${l.name}`).big(false).bold(false);
    if (l.mods) k.text('   ' + l.mods);
    if (l.note) k.bold().text('   ! ' + l.note).bold(false);
    if (l.seat) k.text('   seat ' + l.seat);
  }
  return k.line().beep().cut();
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
