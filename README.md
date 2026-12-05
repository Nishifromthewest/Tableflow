# TableFlow OS v0.2

An offline-first restaurant POS, kitchen display and day-report system for tablets. It has no dependencies and needs only Node.js 20 or newer.

## Run it
```
node server/server.js          # then open http://<this-computer-ip>:8080 on every tablet
npm test                       # 11 core tests
```
Demo PINs: Ana 1111, Marc 2222, Sam (manager) 9999, Kitchen 0000.

Without the server you can also open `app/` from any static host. In that mode one tablet works on its own and the data stays on that device.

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
- **Printing:** kitchen tickets per station and customer receipts on 80 mm ESC/POS network printers. Set the addresses in `data/printers.json`. Without a printer, tickets go to `data/print-log.txt`.
- **Payments:**
  - Full bill, split equally, split by item, split by seat.
  - Card, cash (with change), QR.
  - Tips, partial payments.
- **VAT:** menu prices include VAT. VAT is set per item class (food, soft, alcohol) and per order type (dine-in, takeaway), and the receipt shows the VAT breakdown.
- **Receipts:** sequential per device, with a SHA-256 hash chain (tamper-evident) and verification in the report.
- **Staff and cash:** PIN login, auto-lock, clock in/out with breaks, manager approval for voids and the day close, cash drawer float/count/variance.
- **Reports:** live X-report, Z-close (archived on the server), VAT per rate, payments per method, sales per hour, top dishes, staff sales and tips, voids, hours worked, CSV export.
- **Offline:** tablets keep working without Wi-Fi and sync when it comes back. Verified in a browser test.

## Not yet (see TODO.md)
- **GKS certification:** receipts are marked "not a valid VAT till receipt".
- Card terminal integration, menu editor screen, floor plan editor, cloud multi-location, online ordering.

## Files
```
app/core.js        domain logic (pure, shared by tablets, server and tests)
app/store.js       offline outbox + live sync
app/app.js         tablet UI
app/data/config.json   location, VAT, staff, tables, menu, modifiers (copy to data/config.json to override)
server/server.js   sync server, archive, printing
server/escpos.js   ESC/POS ticket and receipt layout
test/core.test.js  tests
docs/              decisions and compliance notes
prototype/         the original v0.1 click-through demo (kept for reference)
```

## printers.json example
```json
{ "kitchen": { "host": "192.168.1.50", "port": 9100 },
  "sushi":   { "host": "192.168.1.51" },
  "bar":     { "host": "192.168.1.52" },
  "receipt": { "host": "192.168.1.53" } }
```
