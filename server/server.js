// server.js: start the TableFlow sync server. Runs on one small always-on machine in the restaurant
// (mini PC, Raspberry Pi, the kitchen PC), or later in the cloud for several restaurants.
// No dependencies: `node server/server.js`.
//
// - Serves the app (POS, kitchen screen, reports) to every tablet on the network.
// - Keeps the one true event log per restaurant (events.jsonl) and the reduced state (snapshot.json).
// - Pushes every new event to all screens of that restaurant live (Server-Sent Events).
// - Prints kitchen tickets per station and receipts on ESC/POS network printers (printers.json).
// - On "day.close" (Z-report) it archives the day to archive/.
//
// Env: PORT (default 8080), TF_DATA (data folder), TF_KEY (key for the tablets, required in
// single-restaurant mode), TF_BACKUP_DIR (copy everything there after each Z), TF_ALLOW_OPEN=1 (no key: only for a test on your own computer).
// Several restaurants: see docs/adr-002-tenancy.md and `node server/tenant.js`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as C from '../app/core.js';
import { createApp } from './app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.resolve(process.env.TF_DATA || path.join(ROOT, 'data'));
const PORT = Number(process.env.PORT || 8080);

let app;
try {
  app = createApp({ dataDir: DATA, singleKey: process.env.TF_KEY || '', allowOpen: process.env.TF_ALLOW_OPEN === '1', backupDir: process.env.TF_BACKUP_DIR || '' });
} catch (err) {
  console.error('TableFlow cannot start:', err.message);
  process.exit(1);
}
for (const t of app.reg.tenants.values()) console.log(`Loaded ${t.id}: event ${t.seq}, business day ${t.state.day.no}`);
process.on('SIGINT', () => { app.saveAll(); process.exit(0); });
process.on('SIGTERM', () => { app.saveAll(); process.exit(0); });
app.server.listen(PORT, () => console.log(`TableFlow ${C.VERSION} on http://localhost:${PORT}  (${app.reg.mode}, data: ${DATA})`));
