# Noren OS v0.7 (code name TableFlow)

The product is called **Noren OS** (see `docs/brand.md`). Inside the code it keeps its code name TableFlow.

An offline-first restaurant POS, kitchen display and day-report system for tablets. It has no dependencies and needs only Node.js 20 or newer.

## Run it
```
TF_KEY=<long random key> node server/server.js     # then open http://<server-ip>:8080/?key=<key> once on every tablet
TF_ALLOW_OPEN=1 node server/server.js              # test on your own computer only (no key)
npm test                                           # 61 tests: core rules, the server over real HTTP, tablet sync
NODE_PATH=$(npm root -g) node test/e2e/browser.mjs [pilot]   # browser run (needs Playwright + Chromium)
```
Demo PINs: Ana 1111, Marc 2222, Sam (manager) 9999, Kitchen 0000. Change them before any real use:
`node server/staff-pin.js data/config.json <staffId>` stores a hash of the PIN, never the PIN.

- **Several restaurants on one server:** `node server/tenant.js add <id> "<name>" [config.json]` prints that restaurant's key once. Each restaurant gets its own folder (`data/tenants/<id>/`). The key decides which restaurant a tablet sees. See `docs/adr-002-tenancy.md`.
- **Backup:** with `TF_BACKUP_DIR=/mnt/usb/tableflow` set, the server copies the whole data folder there after every Z. You can also run `node server/backup.js` from cron. Point it at a disk or share that is not inside the server, so a copy is off the machine.
- **Menu editor:** Settings → Edit the menu (manager). Change prices, names and allergens, hide dishes or add new ones. Changes reach every tablet at once, and dishes already ordered keep their price.
- **Online orders (v0.5):** orders from the restaurant's website or a platform go straight to the kitchen screen as takeaway tickets, priced from TableFlow's menu. Push: a manager makes an integration key (Settings → Online orders); the sender calls `POST /api/online/orders`. Pull: put `online.json` in the data folder and TableFlow fetches the website's orders and posts the kitchen's progress back. Menu import from a website export, with a preview. See `docs/online-orders.md`.
- **Manager dashboard (v0.6):** a Dashboard tab for managers. It shows today live (sales, orders, guests, online orders, kitchen time, late tickets), this week against last week, a bar per day, kitchen speed per station, the dishes ordered most, and the activity log (who did what and when, menu changes too). In the kitchen-screen pilot it shows no money.
- **Stock (v0.6):** a Stock tab. Managers keep the list (unit, supplier, minimum); anyone, the kitchen too, counts. Low and out show in orange and red. A daily stock mail goes out at a set time, only when something is low. It is off until a `mail.json` sits in the data folder: `{"host":"smtp-relay.brevo.com","port":465,"user":"…","pass":"…","from":"TableFlow <stock@restaurant.be>","to":["chef@restaurant.be"],"at":"11:00"}`. Never commit that file.
- **Tablets with their own key:** a manager links each tablet in Settings. Lost tablets are revoked there. Set `"requireDeviceTokens": true` to make it compulsory.
- **Deploy:** `deploy/tableflow.service` (systemd) and `docs/pilot-runbook.md`.
- **Kitchen-screen pilot:** set `"pilotMode": "kds-only"` in the config when a certified till takes the money. TableFlow then refuses payments, cash drawers, hours and Z-reports, and shows "Paid on main till" and "End service" instead.

Without the server you can also open `app/` from any static host. In that mode one tablet works on its own and the data stays on that device (demo).

Single-file web demo: `python3 demo/build.py` writes `demo/tableflow-demo.html` with a sample service on NANI's real menu (`demo/menu-nani.json`). Manager PIN 9999.

Demo for one restaurant: `python3 demo/build.py <folder>` reads `restaurant.json` and `menu.json` from a folder outside this repository and writes `noren-os-demo.html` there. Never put a real restaurant's data in the repository. Check it with `NODE_PATH=$(npm root -g) node test/e2e/demo.mjs <demo.html>`.

## What works
- **Floor plan:** zones, table states (free, in use, food ready, reserved), covers, move table, takeaway orders.
- **Ordering:**
  - Categories and nested modifiers with forced choices and price changes (Ramen → Extra chashu → Torched).
  - Notes, seats, courses, merging of identical lines, sold-out ("86") items.
- **Kitchen:**
  - Tickets split per station (kitchen, sushi, bar, dessert).
  - Courses are held until "fire".
  - Timers turn orange and then red.
  - Bump and recall, and a beep on new tickets.
  - A device can be set as a dedicated kitchen screen.
- **Printing (v0.7):** food and drink tickets per station, a front-of-house copy of each order, pickup slips for takeaway and website orders, and customer receipts, on 80 mm ESC/POS network printers. Routes per station and per zone, a backup printer per printer, a printer check in Settings and a Print button on each kitchen ticket. Set it up in `data/printers.json` (`docs/printers.md`). Without a printer, tickets go to `data/print-log.txt`.
- **Stock list import (v0.7):** Stock tab, Import list: a JSON or CSV (;) file with id, name, unit, supplier, min and an optional group (where it is counted: Vis, Drank...). The Stock tab then lists products by group.
- **Payments:**
  - Full bill, split equally, split by item, split by seat.
  - Card, cash (with change), QR.
  - Tips, partial payments.
- **VAT:** menu prices include VAT. VAT is set per item class (food, soft, alcohol) and per order type (dine-in, takeaway), and the receipt shows the VAT breakdown.
- **Receipts:** sequential per device, with a SHA-256 hash chain (tamper-evident) and verification in the report.
- **Security:**
  - The server checks PINs, with a lockout after 5 wrong tries in a row or 20 in 15 minutes.
  - Tablets never receive PINs.
  - Payments, voids of sent items, refunds, clocking, drawers and the day close need a PIN session that the server checked.
  - Roles are checked in the shared reducer on every device.
  - Order lines are re-priced from the menu.
- **Refunds** become negative receipts in the same hash chain, with a manager and a reason. The original receipt is never changed.
- **Cash rounding** to 5 cents is optional (`"cashRounding": 5`). VAT stays on the real amount.
- **Allergens:** the EU-14 keys on menu items show on the menu buttons and travel with the kitchen ticket.
- **Rejected payments:** when a tablet took a payment the system refused (for example two tablets cashing the same bill offline), staff see an alert. It stays in the day report until a manager marks it sorted out.
- **Staff and cash:** PIN login, auto-lock, clock in/out with breaks, manager approval for voids and the day close, cash drawer float/count/variance.
- **Reports:** live X-report, Z-close (archived on the server), 7-day / 30-day / all-days period reports with CSV, receipts list with refunds, VAT per rate, payments per method, sales per hour, top dishes, staff sales and tips, voids, hours worked, CSV export.
- **Offline:** tablets keep working without Wi-Fi and sync when it comes back. Verified in a browser test.

## Not yet (see TODO.md)
- **GKS certification:** receipts are marked "not a valid VAT till receipt".
- Card terminal integration, floor plan editor, modifier editor, cloud multi-location, sold-out sync to the website.

## Files
```
app/core.js        domain logic (pure, shared by tablets, server and tests)
app/store.js       offline outbox + live sync
app/app.js         tablet UI
app/data/config.json   location, VAT, staff, tables, menu, modifiers (copy to data/config.json to override)
server/server.js   starts the server (env: PORT, TF_DATA, TF_KEY, TF_BACKUP_DIR)
server/app.js      HTTP API, tenants, PIN sessions, event intake, archive, printing
server/tenant.js   add / rotate / list restaurants
server/staff-pin.js set a PIN (stored as a hash)
server/backup.js   copy the data folder elsewhere
server/escpos.js   ESC/POS ticket and receipt layout
test/core.test.js  core rules (money, VAT, permissions, refunds, offline payments)
test/server.test.js server over HTTP (tenant isolation, keys, PIN sessions, validation, backup)
test/e2e/browser.mjs browser run (full till and pilot)
docs/              decisions and compliance notes
prototype/         the original v0.1 click-through demo (kept for reference)
```

## printers.json example
Five printers (two kitchen, two bar, one front of house), a terrace bar and backups. Full guide: `docs/printers.md`.
```json
{ "printers": { "kitchen-1": { "name": "Keuken", "host": "192.168.1.61" }, "kitchen-2": { "name": "Sushitoog", "host": "192.168.1.62" },
                "bar-1": { "name": "Bar", "host": "192.168.1.63" }, "bar-2": { "name": "Bar terras", "host": "192.168.1.64" },
                "foh": { "name": "Kassa", "host": "192.168.1.65" } },
  "routes": { "kitchen": ["kitchen-1"], "sushi": ["kitchen-2"], "bar": ["bar-1"], "receipt": ["foh"], "order": ["foh"], "pickup": ["foh"] },
  "zones": { "b": { "bar": ["bar-2"] } },
  "backup": { "kitchen-1": "kitchen-2", "kitchen-2": "kitchen-1", "bar-1": "bar-2", "bar-2": "bar-1" } }
```
The simple format `{ "kitchen": { "host": "192.168.1.50" } }` still works.
