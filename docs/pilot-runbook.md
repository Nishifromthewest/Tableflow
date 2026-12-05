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
   - Check that it has `"requireDeviceTokens": true`. This is required at NANI (QA): every tablet has its own key, and the restaurant key alone can only sign in and link tablets.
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
7. **Tablets** (PINs must be set first: linking needs a manager PIN).
   - Open `http://<server-ip>:8080/?key=<TF_KEY>` once on each tablet and add it to the home screen. Until it is linked, the tablet shows "This tablet is not linked yet" and saves nothing on the server.
   - In Settings, first give the tablet a unique name (POS1, POS2, KDS1…). The name cannot change after linking.
   - Then tap "Link this tablet (manager)" and enter a manager PIN. The tablet reloads with its own key and shows "Linked with its own key".
   - Kitchen tablets: link first, then switch on "Use this device as a kitchen screen".
   - Check in Settings → Linked tablets that every tablet is listed once.
   - Write the restaurant key on paper and store it in the safe. Do not leave it in a tablet's browser history or in a chat.
   - Lost or broken tablet: Settings → Linked tablets → Revoke on any other tablet. A replacement gets a new name or is linked again after the revoke.
8. **Allergens.** The chef checks every dish's allergens and sets `allergensChecked: true`.
9. **Test service.**
   - With two staff, run 3 tables and 1 takeaway end to end: order, send, kitchen bump, "Paid on main till", "End service".
   - Then pull the Wi-Fi plug for 5 minutes during a test order and check that it syncs afterwards.

### Website orders (optional, after the first quiet service)
1. On the website, set the pull key in `staff/includes/tableflow-config.php` (website team, docs/DEPLOYMENT.md §7).
2. On the kitchen PC, put the same key in `<data folder>/online.json` (shape in `docs/online-orders.md`). Never in git.
3. Restart TableFlow. Health (`/api/health`) shows `online.lastOkAt`.
4. Place one test order on the website: it must show on the kitchen screen as "Web · <name>" within 15 seconds, and turn "accepted" on the website when the kitchen taps Start.
5. Rollback: delete `online.json` and restart. The website's own kitchen screen keeps working.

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
