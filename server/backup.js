// backup.js: copy a TableFlow data folder to a second place (USB disk, NAS, a synced cloud folder).
//
//   TF_DATA=/srv/tableflow/data TF_BACKUP_DIR=/mnt/usb/tableflow-backup node server/backup.js
//
// Makes a dated folder (backup-YYYY-MM-DDTHH-MM-SS) with every file in TF_DATA (events, snapshots,
// day archives, configs, tenants.json) and keeps the newest TF_BACKUP_KEEP (default 30).
// The server also runs it after every Z (day close) when TF_BACKUP_DIR is set.
// For off-site: point TF_BACKUP_DIR at a folder that another machine or a cloud sync picks up,
// or run this from cron on a second machine against a network share.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The copy of today's bookings has guests' names in it and comes back from the website by itself: skipped.
// Session files hold live login tokens (hashed): they are not needed to restore and are skipped.
// devices.json (hashed tablet keys) is copied so linked tablets keep working after a restore.
const SKIP = new Set(['sessions.json', 'print-log.txt', 'reservations-today.json']);

export function backup(dataDir, backupDir, { keep = 30, now = new Date() } = {}) {
  const src = path.resolve(dataDir); const dstRoot = path.resolve(backupDir);
  if (dstRoot === src || dstRoot.startsWith(src + path.sep)) throw new Error('Backup folder must be outside the data folder');
  const stamp = now.toISOString().slice(0, 19).replace(/:/g, '-');
  let dst = path.join(dstRoot, `backup-${stamp}`);
  for (let i = 2; fs.existsSync(dst); i++) dst = path.join(dstRoot, `backup-${stamp}-${i}`);
  const tmp = dst + '.partial';
  fs.rmSync(tmp, { recursive: true, force: true });
  let files = 0; let bytes = 0;
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const ent of fs.readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, ent.name); const b = path.join(to, ent.name);
      if (ent.isDirectory()) walk(a, b);
      else if (ent.isFile() && !SKIP.has(ent.name) && !ent.name.endsWith('.tmp')) { fs.copyFileSync(a, b); files++; bytes += fs.statSync(a).size; }
    }
  };
  walk(src, tmp);
  fs.renameSync(tmp, dst); // only complete copies get the final name
  const old = fs.readdirSync(dstRoot).filter((f) => /^backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(-\d+)?$/.test(f)).sort();
  for (const f of old.slice(0, Math.max(0, old.length - keep))) fs.rmSync(path.join(dstRoot, f), { recursive: true, force: true });
  return { dir: dst, files, bytes };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const data = process.env.TF_DATA || path.join(ROOT, 'data');
  const to = process.env.TF_BACKUP_DIR;
  if (!to) { console.error('Set TF_BACKUP_DIR (where the copies go)'); process.exit(1); }
  try {
    const r = backup(data, to, { keep: Number(process.env.TF_BACKUP_KEEP || 30) });
    console.log(`Backup done: ${r.files} files, ${(r.bytes / 1024).toFixed(0)} KB in ${r.dir}`);
  } catch (err) { console.error('Backup failed:', err.message); process.exit(1); }
}
