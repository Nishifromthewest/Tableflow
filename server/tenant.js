// tenant.js: manage restaurants on a multi-restaurant TableFlow server.
//
//   node server/tenant.js add <id> "<name>" [path/to/config.json]   create a restaurant, print its key once
//   node server/tenant.js rotate <id>                               new key for a restaurant (old key stops working)
//   node server/tenant.js list                                      list restaurants (never shows keys)
//
// Uses TF_DATA like the server. Only the SHA-256 of each key is stored; the key itself is shown once.
// Restart the server after a change.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as C from '../app/core.js';
import { TENANT_ID, hashKey } from './app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.resolve(process.env.TF_DATA || path.join(ROOT, 'data'));
const LIST = path.join(DATA, 'tenants.json');
const read = () => (fs.existsSync(LIST) ? JSON.parse(fs.readFileSync(LIST, 'utf8')) : []);
const write = (l) => { fs.mkdirSync(DATA, { recursive: true }); fs.writeFileSync(LIST + '.tmp', JSON.stringify(l, null, 2)); fs.renameSync(LIST + '.tmp', LIST); };
const newKey = () => crypto.randomBytes(24).toString('base64url');
const fail = (m) => { console.error(m); process.exit(1); };

const [cmd, id, name, cfgPath] = process.argv.slice(2);
const list = read();
if (cmd === 'list') {
  for (const t of list) console.log(`${t.id}\t${t.name}\tcreated ${t.createdAt}`);
  if (!list.length) console.log('No restaurants yet (single-restaurant mode).');
} else if (cmd === 'add') {
  if (!TENANT_ID.test(id || '')) fail('Id must be 1 to 40 lowercase letters, digits or -');
  if (list.some((t) => t.id === id)) fail(`${id} already exists`);
  const cfg = JSON.parse(fs.readFileSync(cfgPath || path.join(ROOT, 'app', 'data', 'config.json'), 'utf8'));
  cfg.location = { ...cfg.location, id, name: name || cfg.location?.name || id };
  const problems = C.validateConfig(cfg);
  if (problems.length) fail('Config has problems:\n- ' + problems.join('\n- '));
  const dir = path.join(DATA, 'tenants', id);
  fs.mkdirSync(path.join(dir, 'archive'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
  const key = newKey();
  list.push({ id, name: name || id, keyHash: hashKey(key), createdAt: new Date().toISOString() });
  write(list);
  console.log(`Created ${id}. Its key (shown once, store it in the tablets' settings):\n${key}`);
} else if (cmd === 'rotate') {
  const t = list.find((x) => x.id === id);
  if (!t) fail(`No restaurant ${id}`);
  const key = newKey();
  t.keyHash = hashKey(key); t.rotatedAt = new Date().toISOString();
  write(list);
  console.log(`New key for ${id} (shown once):\n${key}`);
} else {
  fail('Usage: node server/tenant.js add <id> "<name>" [config.json] | rotate <id> | list');
}
