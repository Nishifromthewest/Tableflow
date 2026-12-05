// staff-pin.js: set a staff member's PIN in a config file. Stores only a hash (pinHash), never the PIN.
//
//   node server/staff-pin.js <path/to/config.json> <staffId>      then type the PIN (4 to 8 digits)
//
// Run it on the server machine with the person next to you, so they type their own PIN. Restart the server after.
import fs from 'node:fs';
import readline from 'node:readline';
import * as C from '../app/core.js';

const [file, id] = process.argv.slice(2);
if (!file || !id) { console.error('Usage: node server/staff-pin.js <config.json> <staffId>'); process.exit(1); }
const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
const st = (cfg.staff || []).find((x) => x.id === id);
if (!st) { console.error(`No staff member ${id}. Ids: ${(cfg.staff || []).map((x) => x.id).join(', ')}`); process.exit(1); }
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.question(`New PIN for ${st.name} (4 to 8 digits): `, (pin) => {
  rl.close();
  pin = pin.trim();
  if (!/^\d{4,8}$/.test(pin)) { console.error('PIN must be 4 to 8 digits'); process.exit(1); }
  const h = C.pinHash(cfg, pin);
  if ((cfg.staff || []).some((x) => x.id !== id && (x.pinHash === h || (x.pin && C.pinHash(cfg, x.pin) === h)))) { console.error('Someone else already has this PIN'); process.exit(1); }
  delete st.pin; st.pinHash = h;
  fs.writeFileSync(file + '.tmp', JSON.stringify(cfg, null, 2)); fs.renameSync(file + '.tmp', file);
  const left = C.validateConfig(cfg);
  console.log(`PIN set for ${st.name}.${left.length ? ' Still to fix:\n- ' + left.join('\n- ') : ' Config is valid.'}`);
});
