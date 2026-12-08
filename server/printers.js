// printers.js: which ticket goes to which printer. Reads the restaurant's printers.json. No dependencies.
//
// Two formats are accepted.
// 1) Simple (v0.2): one printer per station, named after the station.
//    { "kitchen": { "host": "192.168.1.50" }, "bar": { "host": "192.168.1.52" }, "receipt": { "host": "..." } }
// 2) Routed (v0.7): named printers, routes per ticket kind, zone overrides and a backup printer.
//    { "printers": { "bar-1": { "name": "Bar binnen", "host": "192.168.1.61", "port": 9100 }, ... },
//      "routes":   { "kitchen": ["kitchen-1"], "sushi": ["kitchen-2"], "bar": ["bar-1"],
//                    "receipt": ["foh"], "order": ["foh"], "pickup": ["foh"] },
//      "zones":    { "b": { "bar": ["bar-2"] } },
//      "backup":   { "bar-1": "bar-2", "bar-2": "bar-1", "kitchen-1": "kitchen-2", "kitchen-2": "kitchen-1" },
//      "pickupChecklist": ["Stokjes, soja, gember, wasabi"] }
// Route keys: every station id, plus "receipt" (customer receipt), "order" (front-of-house copy of
// every order sent) and "pickup" (slip for takeaway and website orders). A route that is missing
// prints nothing (order, pickup) or goes to the print log (stations, receipt).
import net from 'node:net';

export const EXTRA_ROUTES = ['receipt', 'order', 'pickup'];
const ID = /^[a-z0-9][a-z0-9_-]{0,30}$/i;
const HOST = /^[a-z0-9.-]{1,253}$/i;

export function normalize(raw) {
  const out = { printers: {}, routes: {}, zones: {}, backup: {}, checklist: [], problems: [] };
  if (!raw || typeof raw !== 'object') return out;
  const simple = !raw.printers && !raw.routes;
  if (!simple && Array.isArray(raw.pickupChecklist)) out.checklist = raw.pickupChecklist.filter((x) => typeof x === 'string').map((x) => x.slice(0, 40)).slice(0, 6);
  const printers = simple ? raw : raw.printers || {};
  for (const [id, p] of Object.entries(printers)) {
    if (!ID.test(id)) { out.problems.push(`printer "${id}": use letters, digits, - or _`); continue; }
    if (!p || typeof p !== 'object' || !HOST.test(String(p.host || ''))) { out.problems.push(`printer ${id}: needs a host (IP address)`); continue; }
    const port = p.port == null ? 9100 : Number(p.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { out.problems.push(`printer ${id}: bad port`); continue; }
    out.printers[id] = { id, name: String(p.name || id).slice(0, 40), host: p.host, port };
  }
  const list = (v, where) => {
    const a = Array.isArray(v) ? v : v == null ? [] : [v];
    return a.filter((id) => { if (out.printers[id]) return true; out.problems.push(`${where}: unknown printer "${id}"`); return false; });
  };
  if (simple) for (const id of Object.keys(out.printers)) out.routes[id] = [id];
  else {
    for (const [k, v] of Object.entries(raw.routes || {})) out.routes[k] = list(v, `route ${k}`);
    for (const [z, r] of Object.entries(raw.zones || {})) {
      out.zones[z] = {};
      for (const [k, v] of Object.entries(r || {})) out.zones[z][k] = list(v, `zone ${z} route ${k}`);
    }
    for (const [a, b] of Object.entries(raw.backup || {})) if (list(a, 'backup').length && list(b, `backup for ${a}`).length) out.backup[a] = b;
  }
  return out;
}

// Printer ids for one ticket kind (a station id, or receipt / order / pickup), for a table zone.
export function targets(pc, kind, zone = null) {
  const z = zone != null ? pc.zones[zone]?.[kind] : null;
  return z && z.length ? z : pc.routes[kind] || [];
}

// Problems a manager should see in Settings: routes with no printer, printers nothing routes to.
export function check(pc, config) {
  const p = [...pc.problems];
  for (const s of Object.keys(config.stations || {})) if (!targets(pc, s).length) p.push(`No printer for station "${config.stations[s]}" (${s}): its tickets go to the print log`);
  if (!targets(pc, 'receipt').length) p.push('No receipt printer');
  const used = new Set([...Object.values(pc.routes).flat(), ...Object.values(pc.zones).flatMap((r) => Object.values(r).flat()), ...Object.values(pc.backup)]);
  for (const id of Object.keys(pc.printers)) if (!used.has(id)) p.push(`Printer ${id} is set up but nothing prints to it`);
  return p;
}

// Can we open a connection to the printer? Does not print anything.
export function probe(printer, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const sock = net.createConnection({ host: printer.host, port: printer.port || 9100 });
    const done = (error) => { sock.destroy(); resolve(error ? { ok: false, error } : { ok: true, ms: Date.now() - t0 }); };
    sock.setTimeout(timeoutMs, () => done('no answer (is it on, and on this network?)'));
    sock.on('error', (e) => done(e.code === 'ECONNREFUSED' ? 'refused (wrong port, or printer busy)' : e.code === 'EHOSTUNREACH' ? 'unreachable (wrong IP or other network)' : e.message));
    sock.on('connect', () => done(null));
  });
}
