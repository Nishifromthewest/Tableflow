# TableFlow platform audit (v0.3, 5 Dec 2026)

Written by Satoshi for the overnight mandate (section 3). Each module is rated **Works**, **Partial** or **Missing**, with the reasoning. Integrations are listed as they really are. Nothing here makes TableFlow a certified till.

## 1. Architecture (3.1)

| Area | State | Notes |
|---|---|---|
| Frontend | Works | PWA in plain JS modules, no build step: `app/app.js` (UI), `store.js` (offline outbox + sync), `core.js` (rules). Tablet-first, large targets. Installable. The service worker caches the shell. |
| Backend | Works | Node HTTP server with no dependencies: `server/app.js` (API, tenants, sessions, intake, archive, printing, backup). |
| Database | Partial | Append-only JSONL event log + JSON snapshot + daily archive, per restaurant. Fine for one site. Postgres is needed for a cloud back office (ADR-001). |
| API | Works | `/api/ping`, `health`, `config` (no PINs), `login`, `logout`, `state`, `events`, `stream` (SSE), `archive`, `reports`, `print-test`, `backup`. JSON only. Errors give no internals. |
| Authentication | Works (LAN) | A restaurant key (hash only) for every API call. Staff PINs are checked on the server, with a lockout, into 24-hour sessions. No owner e-mail/password yet (cloud). |
| Authorisation | Works | Roles (server, manager, admin, kitchen) are checked in the shared reducer on every device. The server also checks PIN sessions for money, hours and manager events (`C.sessionNeeded`). |
| Data relationships | Works | One event stream per restaurant. Orders → lines → tickets. Payments → receipts (hash chain per device) → refunds. Z-reports hold the day summary. Ids come from events, so replay is deterministic. |
| Tenant isolation | Works | One folder and one key per restaurant. There is no tenant id in URLs, events are stamped with `loc`, and there is no cross-tenant dedup or stream. Proven by `test/server.test.js`. |
| Integrations | Partial | ESC/POS printing works. No card terminal, accounting export or FDM yet (see section 3). |
| Infrastructure | Partial | One small always-on machine in the restaurant. Backup after every Z to a second place. No monitoring or remote updates yet. |
| Deployment | Partial | `TF_KEY=… node server/server.js`, plus systemd or a Windows service by hand. CI runs `npm test` on every push. |

## 2. Modules (3.2)

### Restaurant management: **Partial**
- **Works:** the location profile (name, address, VAT number, time zone), settings (fiscal mode, pilot mode, auto-lock, KDS timers, cash rounding), several restaurants per server, and staff access by PIN and role.
- **Missing:** opening hours (the website owns them now), and a settings screen. Settings live in `config.json`, which is validated at start.

### Reservations and tables: **Partial**
- **Works:** zones, tables, seats, statuses (free, in use, food ready, reserved), covers, timers and moving an order to another table.
- **Missing:** a reservations book (time, name, party size), waitlist and floor editor. Recommendation: integrate with the booking tool NANI uses rather than build one. Phase 6.

### POS and orders: **Works**
- Dine-in and takeaway, nested and forced modifiers, seats, courses with hold and fire, notes, voids with a reason and a manager, cancel, and per-station tickets.
- Payments: full, split equally, by item or by seat, card, cash or QR, tips, cash rounding.
- Refunds create negative receipts. Rejected offline payments are kept and shown.
- Prices always come from the menu (TF-04).
- **Not yet:** card terminal link and discounts. Discounts would be a separate manager-approved event.

### Menu management: **Partial**
- **Works:** categories, items, prices in cents, VAT class, station, course, modifier groups with min/max and nested options, EU-14 allergens (shown on buttons, carried on kitchen tickets), sold-out from the kitchen, and config validation.
- **Missing:** an editor screen, ingredients per dish (recipes), and time-based availability (lunch/dinner).
- The NANI menu (171 items) imports cleanly. Its allergens are still unchecked by the chef.

### Inventory and procurement: **Missing (data ready)**
- Ops prepared 13 suppliers and 100 purchased products (`06_Operations_TableFlow_import`).
- Nothing is built: no stock, POs, movements, waste or low-stock alerts.
- Building it half-way would break the rule "stable over half-finished".
- Next: a stock-count event and a par-level alert, linked to `ingredients.json`, after recipes exist.

### Staff: **Partial**
- **Works:** profiles (id, name, role), permissions per role, PINs (hashed), clock in/out with breaks, and hours in the Z-report.
- **Missing:** shift planning (HR has a roster template) and attendance against the roster.
- For NANI, QA recommends the website clock as the only legal clock. Pilot mode turns TableFlow's clock off.

### Financial overview: **Partial**
- **Works:** VAT per rate, payments per method, tips, refunds, voids, cash drawer variance, rounding, receipt ranges per device.
- **Missing:** costs, margins and labour cost %. These need inventory and payroll data.

### Analytics and reporting: **Works (daily, multi-day)**
- Live X-report, Z per day (archived), 7-day, 30-day and all-days period reports, sales per hour (Brussels time), top dishes, staff sales and tips, CSV export.
- **Missing:** a weekly heatmap, year-on-year comparison, and product trends from the full item list (the period report merges each day's top 10).

## 3. Integrations: investigated only, none faked
| Integration | Status | Needed for |
|---|---|---|
| ESC/POS network printers | **Works** (TCP 9100, test print, failure alert) | Kitchen tickets, receipts |
| FDM / GKS 2.0 (certified till) | **Not built.** Plan in `gks2-certification-plan.md`. Needs a test FDM and the FOD certification ZIP. | Using TableFlow as the legal till |
| Card terminal (Viva, Mollie, Stripe Terminal, Worldline) | **Not built.** NANI uses Viva today. | No double entry at the card terminal |
| Website online orders (Zelda) | **Not built.** Decision pending (QA: one kitchen screen). | Takeaway orders on the KDS |
| Accounting export (Acufin) | CSV of receipts and days only | Monthly bookkeeping |
| Booking tool | **Not built.** | Reservations |

## 4. Scalability and isolation (3.3)
- **One site:** one Node process handles a busy restaurant. Each event is a pure reduce plus one file append. The day archive keeps the log short.
- **Many sites:** the tenant registry is in memory and works up to a few dozen restaurants per server. Beyond that, use Postgres (one schema per tenant, or row-level security), one process per region, and the same reducer.
- **Isolation:** enforced by the key → folder mapping, and tested over HTTP for state, events, stream, archive, config, duplicate ids and cross-`loc` events.

## 5. Where it stands
- Stable for a **kitchen-screen pilot** next to the certified till, with `pilotMode: "kds-only"`, after PINs are set and a backup folder is configured.
- **Not** a fiscal till, and not to be presented as one, until GKS certification.
