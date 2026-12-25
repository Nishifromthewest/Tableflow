# Tableflow OS: MVP To-Do List

Legend: `[x]` done · `[ ]` to do · **P0** = blocks first pilot restaurant · **P1** = needed soon after · **P2** = later
Last update: 5 Dec 2026 (v0.3.0, Satoshi, overnight sprint: see docs/platform-audit.md)

---

## Phase 0: Done

- [x] Product vision and target market defined (full-service restaurants first, cafés second)
- [x] Clickable UI prototype (`prototype/index.html`): floor plan, order taking, KDS, analytics, payment modal
- [x] Dark, tablet-first visual direction chosen
- [x] Prototype debugged (14 issues). Fixes carried into v0.2.

## Phase 1: Foundations (P0)

- [x] Pick final stack: PWA + Node sync server, no dependencies (`docs/adr-001-stack.md`)
- [x] Repo layout: `app/`, `server/`, `test/`, `docs/`
- [x] GitHub repo + CI (`npm test` on every push). Repo is public: make it private (Nish, GitHub settings).
- [x] Data model v1: event log + reducer (locations, staff, tables, menu, modifiers, orders, lines, tickets, payments, receipts, shifts, drawers, Z-reports)
- [ ] Move from JSON files to Postgres when going multi-restaurant in the cloud
- [x] Auth: PIN login checked on the server (hash only, lockout), sessions for money/hours/manager events, auto-lock (v0.3, QA TF-01/TF-02)
- [ ] Email/password for owners in the cloud back office
- [x] Roles: server, manager, kitchen (admin = manager for now)
- [x] Several restaurants per server: one folder + key each, events stamped with `loc`, isolation tests (`docs/adr-002-tenancy.md`)
- [x] Per-device tokens: a key per tablet, bound to its device name, revocable; `requireDeviceTokens` (v0.3.1)
- [x] Environments: local (one command). Staging and production come with the cloud version.

## Phase 2: Core MVP Features (P0)

### Orders
- [x] Create, edit and void orders (dine-in, takeout). Void needs a reason and a manager PIN.
- [x] Menu editor screen (v0.4): prices, names, allergens + chef check, hide/show, new dishes; manager only; saved on the server, live on every tablet, audit log `menu-changes.jsonl`
- [ ] Menu editor: modifier groups and categories (still in config.json)
- [x] Modifier system: nested modifiers, forced selections, price modifiers
- [x] Course timing (drinks and starters go at once, later courses are held until "fire")
- [x] Seat-based ordering

### Tables
- [ ] Floor plan editor (drag and drop). Now: tables and zones live in the config.
- [x] Table states: available, occupied, ready, reserved
- [x] Table timers and party size, move order to another table

### Payments
- [x] Cash (with change), card, QR (recorded; terminal confirms)
- [x] Tips
- [x] Split bills (by item, by seat, equal split, partial payments)
- [ ] Card terminal integration: shortlist Viva.com, Mollie, Stripe Terminal, Worldline (Bancontact is a must)
- [x] Receipts: printed (ESC/POS), on screen, browser print. Digital (email/QR) still to do.
- [x] Refunds after payment: negative receipt in the chain, manager + reason (v0.3)

### Kitchen Display System
- [x] Realtime ticket feed (Server-Sent Events)
- [x] Ticket states: New → Preparing → Ready → Served, plus recall
- [x] Station routing (kitchen, sushi, bar, dessert)
- [x] Prep timers and colour priority (warn 12 min, late 20 min, configurable)
- [x] Delay alerts (red ticket) and a beep on new tickets
- [x] Sold-out ("86") from the kitchen

### Basic analytics
- [x] Daily revenue, covers, average per cover and per order
- [x] Best-selling dishes
- [x] Sales per hour
- [x] Period reports (7 / 30 / all days) with CSV (v0.3)
- [ ] Weekly heatmap, full product trends

## v0.3 hardening (QA review, 5 Dec 2026)

- [x] TF-01 server-side authorisation, TF-02 PINs off the tablets, TF-03 receipt validation (QA PR 1), TF-04 prices from the menu, TF-05 rejected payments kept + renumbering, TF-06 pilot mode, TF-07 backup, TF-08 small fixes
- [x] Payments need a PIN session of the person they are booked on (QA round 2)
- [x] Input validation for every event and for the config; server refuses a broken config
- [x] EU-14 allergens on items and kitchen tickets (chef sign-off still needed for NANI)
- [x] Browser end-to-end script `test/e2e/browser.mjs` (full + pilot)
- [ ] Offline sign-in stores PIN hashes on the tablet: consider per-device secrets or a longer PIN
- [x] Config versioning: replay with the config the log was written under, adopt the new config after (v0.3.1)

## v0.7.1 safety check (24 Dec 2026)
- [x] Limits: wrong PINs in total per tablet, online orders per key, test prints and reprints, "Send now" stock mail
- [x] Closed days (archive, period report API) need a manager PIN, not only a tablet key
- [x] One retry at a time while offline; a refused website order no longer fills the log every 15 seconds
- [x] Keyboard and screen reader: tables are buttons, dialogs hold and return the focus, PIN by keyboard, labels, contrast, zoom allowed. Typing survives an update from another tablet
- [ ] Every tablet still receives today's receipts and hours (needed to work offline). Decide before selling to others if servers may hold that.
- [ ] Try the new focus behaviour on the real iPad (tested in Chromium only)

## Phase 3: Restaurant-Critical Features (P0)

- [x] **Offline mode:** local outbox and sync on reconnect (browser-tested)
- [x] Conflict rules: server order wins, events are idempotent by id, rejected events are reported back to the device
- [x] Multi-printer routing (per station, plus a receipt printer)
- [ ] Printer setup that owners can fix themselves: test print exists. Auto-discovery and clearer error messages are still to do.
- [x] Shift management: clock in/out, breaks, cash drawer balancing, hours in the report
- [ ] Performance budget check on a cheap Android tablet (target: every common action in 2 taps or fewer, under 100 ms)
- [ ] Move client storage to IndexedDB (localStorage is about 5 MB)
- [x] Backup after every Z to `TF_BACKUP_DIR` + `server/backup.js` for cron (v0.3). Still to do on site: point it at a disk/share off the server.

## Phase 4: Belgium Compliance (P0, blocks go-live as the fiscal till)

- [x] Research GKS 2.0 timeline (`docs/belgium-compliance.md`)
- [x] Choose route: **own GKS 2.0 certification** (Nish, 5 Dec 2026). Plan and gap list: `docs/gks2-certification-plan.md`
- [ ] Email the GKS secretariat (draft ready, Nish sends): procedure, fee, lead time, test FDM, acceptance environment
- [ ] Get the POS certification ZIP + use cases (blocked from the cloud workspace, so fetch it on a device) and turn them into tests
- [ ] Buy a test FDM (e.g. Taiger Checkbox) and get access to the acceptance cloud
- [ ] FDM client in the server (local GraphQL, token/TLS)
- [ ] Map events: N sale, P orders/cost centres + transfers, F drawer, S clocking (INSZ), R X/Z, C copy, T training
- [ ] Sales need the FDM signature: change offline mode to "LAN required, internet not required"
- [x] Cash rounding to 5 cents (optional, `cashRounding: 5`; VAT on the real amount). Confirm with Acufin.
- [ ] Refunds as GKS N-events with fdmRefs (TableFlow refunds exist; FDM mapping still to do)
- [ ] New receipt layout: VAT RECEIPT + FDM control data + QR, digital ticket
- [ ] Staff INSZ stored encrypted, never printed (GDPR)
- [ ] Document the database tables and security for the application
- [ ] Decide the producer company (NIS BV or a new BV) with Acufin
- [ ] Apply for certification at Werkgroep GKS
- [x] VAT per item class and order type, configurable
- [ ] Confirm 2026 rates with Acufin (soft drinks in horeca, takeaway meals)
- [x] Daily Z-report (management version) with archive
- [x] Sequential, tamper-evident receipt numbering (per device, SHA-256 chain, verified in the report)
- [x] Data retention and export (CSV, JSON, daily archive)
- [ ] Legal review with a Belgian accountant before the first live restaurant

> v0.2 prints "GEEN GELDIG BTW-KASTICKET" on every receipt while `fiscalMode` is `training`.

## Phase 5: Pilot (P0)

- [x] Kitchen-screen pilot mode (`pilotMode: "kds-only"`): no payments, cash, hours or Z in TableFlow (QA TF-06)
- [x] NANI pilot config built from the Ops menu import + HR staff ids (`NANI_Project_Upload/06_Operations_TableFlow_import/nani-pilot-config.json`, PINs still to set on site)
- [ ] Pilot 1 = NANI (Gentplaats 3). Until certification: kitchen screen, floor and staff clock only, and the Vanhoffelen till stays the fiscal till. After certification: TableFlow + FDM 2.0 becomes NANI's till.
- [x] Online orders from naniantwerp.be flow into TableFlow as takeaway tickets (v0.5, docs/online-orders.md; website side by Webdev Zelda)
- [ ] On site: put `online.json` with the website's pull key in the data folder; test one order end to end
- [ ] Import the website menu once the chef has checked the allergens
- [x] Five printers (2 kitchen, 2 bar, front of house): routes, zone override, backup printer, printer check, reprint (v0.7, `docs/printers.md`)
- [ ] On site: printers.json with NANI's five IP addresses; run the tests in `docs/printers.md` section 4
- [ ] Decide what bar 2 prints at NANI (terrace drinks, or a copy of every drink ticket)
- [x] Stock list from the purchase invoices (59 products, project folder `NANI_Stocklijst.xlsx` + `nani-stock.json`); chef sets the minimums
- [ ] Hardware for the pilot (see the business plan): mini PC as server, 1 kitchen tablet
- [x] Full NANI menu in the config (8 Dec 2026): 190 dishes and drinks from the printed menu, with the choices staff must ask (nigiri or sashimi, hosomaki or temaki, sake hot or cold, tonic, water, whisky, martini, grape, fried rice or noodles). Script `06_Operations_TableFlow_import/broaden_menu.mjs`
- [ ] 16 drinks printed without a price sit hidden at € 0: Nish sets the prices, then show them in the menu editor
- [ ] Website: let guests pick the same choices (nigiri or sashimi, etc.) and send them with the order; today the ticket says "choice missing, ask the guest"
- [ ] Load NANI's real tables and floor plan into the config
- [x] Web demo runs on NANI's real menu (`demo/menu-nani.json`)
- [x] Pilot runbook (`docs/pilot-runbook.md`) and a Dutch staff card (project folder `14_IT_TableFlow/`), both drafts
- [ ] Staff training (15 min)
- [ ] Collect feedback after each service for the first 2 weeks
- [ ] Fix the top 10 friction points before a second restaurant

## Phase 6: After the MVP (P1 / P2)

- [ ] Cloud back office: menu editor, reports across days, several locations (P1)
- [ ] Inventory: ingredient tracking, recipe costing, stock alerts (P1)
- [ ] QR ordering and pay-at-table (P1)
- [x] Online orders in (v0.5): push with integration keys, pull from a website, status back, menu import
- [ ] Sold-out sync to the website during service
- [x] Manager dashboard: today, week vs last week, kitchen speed, activity log (v0.6)
- [x] Simple stock: list, counts, low/out, daily stock mail (v0.6). For NANI the website's stock list sends the mail
- [ ] Stock: link dishes to stock (recipes) so counts go down with sales (P2)
- [ ] Dashboard: export the week as CSV, and a weekly mail to the owner (P2)
- [ ] Productize for other restaurants: onboarding script (tenant + menu import + keys), pricing page, support runbook (P1)
- [x] Reservations and waitlist, own add-on instead of a Zenchef integration (v0.8, `docs/reservations.md`; booking page in the website template 2.2.0)
- [ ] Reservations: tell the website about walk-ins and moved tables, so online booking knows every table (P1)
- [ ] Reservations: deposit or card guarantee through Viva, text messages, booking from Google (P2)
- [ ] Loyalty program (P2)
- [ ] Supplier management and purchase orders (P2)
- [ ] Labour cost and sales-per-employee analytics (P2)
- [ ] Café mode: fast checkout, kiosk (P2)
- [ ] AI features: demand forecasting, smart batching (P2)

---

## Open questions

- Hardware: iPad, Android, or both? (The PWA runs on both. Test on a cheap Android first.)
- Payment provider first? (Bancontact support is a must in Belgium.)
- Pricing: per location per month (see the business plan).
- GKS: certification cost and lead time (ask FOD Financiën).
