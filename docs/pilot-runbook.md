# Pilot runbook: kitchen-screen pilot next to a certified till

For a restaurant that keeps its certified (GKS) till for money and uses TableFlow for the floor plan and the kitchen screens. Nothing here makes TableFlow a till.

## 1. Before the first service (about 2 hours, once)
1. **Server machine.**
   - Use a small always-on PC on the restaurant network, wired, with a fixed IP.
   - Install Node 20 or newer, copy the repo to `/opt/tableflow`, and install `deploy/tableflow.service`.
2. **Key.**
   - Generate one with `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.
   - Put it in `/etc/tableflow.env` as `TF_KEY=…` (chmod 600).
3. **Config.**
   - Copy the restaurant config to `$TF_DATA/config.json`.
   - Check that it has `"pilotMode": "kds-only"` and `"fiscalMode": "training"`.
   - Optionally set `"requireDeviceTokens": true`.
4. **PINs.**
   - With each person next to you, run `node server/staff-pin.js $TF_DATA/config.json <staffId>`. They type their own PIN.
   - The server refuses to start until every person has a PIN.
5. **Backup.**
   - Mount a USB disk or NAS share and set `TF_BACKUP_DIR` in `/etc/tableflow.env`.
   - Test it with `node server/backup.js`.
   - Take one copy off-site each week (or point the backup at a synced cloud folder).
6. **Printers.**
   - Write `$TF_DATA/printers.json` (see the README).
   - Use a test print for each station from Settings.
7. **Tablets.**
   - Open `http://<server-ip>:8080/?key=<TF_KEY>` once on each tablet and add it to the home screen.
   - In Settings: give each tablet a unique name, link it (manager PIN), and set kitchen tablets to "kitchen screen".
8. **Allergens.** The chef checks every dish's allergens and sets `allergensChecked: true`.
9. **Test service.**
   - With two staff, run 3 tables and 1 takeaway end to end: order, send, kitchen bump, "Paid on main till", "End service".
   - Then pull the Wi-Fi plug for 5 minutes during a test order and check that it syncs afterwards.

## 2. Every service
- **Start:** the tablets show "Synced". The kitchen screen shows its stations.
- **During service:**
  - Orders go into TableFlow. The bill is paid on the certified till, then the server taps "Paid on main till".
  - Sold-out items are switched off from the kitchen screen ("Sold out…").
- **End:** a manager taps Settings → "End service". The server archives the service's log and makes the backup.

## 3. Rollback (any moment)
- TableFlow holds no money and no hours in pilot mode, so stopping it loses nothing legal.
- Go back to paper tickets and the old kitchen printer. `sudo systemctl stop tableflow`.
- The data stays in `$TF_DATA` and in the backups.

## 4. Who to call
- TableFlow: Satoshi (IT & POS thread).
- Till and VAT questions: the till supplier and the accountant. TableFlow never replaces them in this pilot.
