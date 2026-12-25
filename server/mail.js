// mail.js: the daily stock mail. Small SMTP client (implicit TLS on 465, or STARTTLS on 587), no dependencies.
//
// Off unless <tenant folder>/mail.json exists (never in git, it holds a password):
//   { "host": "smtp-relay.brevo.com", "port": 465, "user": "...", "pass": "...",
//     "from": "TableFlow <stock@restaurant.be>", "to": ["chef@restaurant.be"], "at": "11:00" }
// Port 587 uses STARTTLS. "starttls": false (plain) is only for a test server on this computer.
// Nothing is sent on a day when nothing is low or out. A failed send is tried again after an hour.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import * as C from '../app/core.js';

export function readMailConfig(dir) {
  const f = path.join(dir, 'mail.json');
  if (!fs.existsSync(f)) return null;
  const c = JSON.parse(fs.readFileSync(f, 'utf8'));
  const to = Array.isArray(c.to) ? c.to : [c.to];
  if (!c.host || !c.from || !to.length || !to.every((x) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x))) throw new Error('mail.json: host, from and to are needed');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.at || '11:00')) throw new Error('mail.json: at must be HH:MM');
  if (c.secure === false && c.starttls === false && !['localhost', '127.0.0.1', '::1'].includes(c.host)) throw new Error('mail.json: plain SMTP only to this computer (use port 465 or STARTTLS)');
  return { host: c.host, port: Number(c.port) || 465, user: c.user || '', pass: c.pass || '', from: c.from, to, at: c.at || '11:00', secure: c.secure ?? (Number(c.port) || 465) === 465, starttls: c.starttls ?? true, tlsOptions: c.tlsOptions || {} };
}

// Send one plain-text mail. Resolves when the server accepted it.
export function sendMail(cfg, { subject, text }) {
  return new Promise((resolve, reject) => {
    let sock = cfg.secure ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host, ...cfg.tlsOptions }) : net.connect({ host: cfg.host, port: cfg.port });
    sock.setTimeout(20000, () => { sock.destroy(); reject(new Error('mail server timeout')); });
    let buf = ''; let waiting = null;
    const attach = (s) => {
      s.setEncoding('utf8');
      s.on('data', (d) => { buf += d; const lines = buf.split('\r\n'); const last = lines.at(-2); if (last && /^\d{3} /.test(last) && waiting) { const w = waiting; waiting = null; const r = buf; buf = ''; w(r); } });
      s.on('error', reject);
    };
    attach(sock);
    const expect = (code) => new Promise((ok, bad) => { waiting = (r) => (r.split('\r\n').at(-2).startsWith(String(code)) ? ok(r) : bad(new Error(`mail server: ${r.trim().split('\r\n').at(-1)}`))); });
    const cmd = (line, code) => { const p = expect(code); sock.write(line + '\r\n'); return p; };
    const b64 = (x) => Buffer.from(x, 'utf8').toString('base64');
    const addr = (x) => (/<([^>]+)>/.exec(x)?.[1] || x).trim();
    const enc = (x) => `=?UTF-8?B?${b64(x)}?=`;
    (async () => {
      await expect(220);
      await cmd('EHLO tableflow', 250);
      if (!cfg.secure && cfg.starttls !== false) {
        await cmd('STARTTLS', 220);
        sock.removeAllListeners('data');
        sock = tls.connect({ socket: sock, servername: cfg.host, ...cfg.tlsOptions });
        attach(sock);
        await new Promise((ok) => sock.once('secureConnect', ok));
        await cmd('EHLO tableflow', 250);
      }
      if (cfg.user) { await cmd('AUTH LOGIN', 334); await cmd(b64(cfg.user), 334); await cmd(b64(cfg.pass), 235); }
      await cmd(`MAIL FROM:<${addr(cfg.from)}>`, 250);
      for (const t of cfg.to) await cmd(`RCPT TO:<${addr(t)}>`, 250);
      await cmd('DATA', 354);
      const body = text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      const msg = [`From: ${cfg.from}`, `To: ${cfg.to.join(', ')}`, `Subject: ${enc(subject)}`, `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', b64(body).replace(/.{76}/g, '$&\r\n')].join('\r\n');
      await cmd(msg + '\r\n.', 250);
      sock.write('QUIT\r\n'); sock.end();
      resolve(true);
    })().catch((err) => { sock.destroy(); reject(err); });
  });
}

// The mail text (Dutch for the kitchen, numbers plain). Returns null when nothing needs ordering.
const nl = (n) => String(n).replace('.', ',');
export function stockMail(config, state, nowIso) {
  const r = C.stockReport(state, nowIso);
  if (!r.out && !r.low) return null;
  const day = new Date(nowIso).toLocaleDateString('nl-BE', { timeZone: config.location?.tz || 'Europe/Brussels', weekday: 'long', day: 'numeric', month: 'long' });
  const lines = [`Voorraad ${config.location?.name || ''}, ${day}`, '', `${r.out} op, ${r.low} bijna op.`, ''];
  for (const [sup, list] of Object.entries(r.bySupplier)) {
    lines.push(sup);
    for (const x of list) lines.push(`  ${x.status === 'out' ? 'OP      ' : 'bijna op'}  ${x.name}: ${nl(x.qty)} ${x.unit} (minimum ${nl(x.min)})`);
    lines.push('');
  }
  if (r.stale.length) lines.push(`Niet geteld in 3 dagen: ${r.stale.join(', ')}.`, '');
  lines.push('Verstuurd door Noren OS.');
  return { subject: `Voorraad: ${r.out} op, ${r.low} bijna op`, text: lines.join('\n') };
}

// Once a day after `at` (restaurant time): send the stock mail if something is low.
export function startStockMail(t, cfg, { log = console, now = () => Date.now(), send = sendMail, autoStart = true } = {}) {
  const FILE = path.join(t.dir, 'mail-state.json');
  const st = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; } })();
  const save = () => fs.writeFileSync(FILE, JSON.stringify(st));
  const tz = t.config.location?.tz || 'Europe/Brussels';
  const local = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  };
  let sending = false; // a slow mail server must not make the next round send the same mail again
  async function tick(force = false) {
    if (sending) return { sent: false, busy: true };
    sending = true;
    try { return await round(force); } finally { sending = false; }
  }
  async function round(force) {
    const ms = now(); const { date, time } = local(ms);
    if (!force && (st.lastDate === date || time < cfg.at || (st.retryAfter && ms < st.retryAfter))) return { sent: false };
    const m = stockMail(t.config, t.state, new Date(ms).toISOString());
    if (!m) { if (!force) { st.lastDate = date; save(); } return { sent: false, nothing: true }; }
    try {
      await send(cfg, m);
      st.lastDate = date; st.lastSentAt = new Date(ms).toISOString(); delete st.retryAfter; delete st.lastError; save();
      return { sent: true };
    } catch (err) {
      st.retryAfter = ms + 3600e3; st.lastError = err.message; save();
      log.error(`${t.id}: stock mail failed: ${err.message}`);
      return { sent: false, error: err.message };
    }
  }
  const timer = autoStart ? setInterval(() => tick(), 60000) : null;
  return { tick, status: () => ({ to: cfg.to, at: cfg.at, lastSentAt: st.lastSentAt || null, lastError: st.lastError || null }), stop: () => timer && clearInterval(timer) };
}
