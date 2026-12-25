# CLAUDE.md: Noren OS (code name Tableflow, MVP)

Brand: the product is sold as **Noren OS** (decided 6 Dec 2026, `docs/brand.md`). Use "Noren OS" in anything a user sees. Keep TableFlow in code, file names, storage keys and settings.

Instructions for Claude when working on this folder. Read this file first, then `TODO.md`.

## What this project is

Tableflow OS is a restaurant operating system, not only a POS. It covers orders, tables, payments, kitchen workflow, staff, inventory, analytics, online orders and multi-location operations, plus daily reporting for tax registration in Belgium.

**Goal:** reduce chaos during service while increasing speed, profit and customer satisfaction.

**First market:** full-service restaurants (sushi, Korean BBQ, Italian, steakhouses). Cafés and coffee shops come second.

**Competitive edge:** UX. Restaurant software is usually ugly and slow. Win with a beautiful UI, fast interactions, intuitive workflows and a better kitchen experience. Do not try to out-feature enterprise systems.

## Folder layout

```
tableflow-mvp/
├── CLAUDE.md          # this file: instructions
├── TODO.md            # roadmap and task list (source of truth for progress)
├── README.md          # how to run, what works
├── package.json       # npm start / npm test (no dependencies)
├── app/               # tablet app (PWA): index.html, app.js (UI), store.js (sync), core.js (logic), data/config.json
├── server/            # sync server, tenants, PIN sessions, backup, ESC/POS printing (Node, no deps)
├── test/              # node --test (core + server), e2e/browser.mjs (Playwright)
├── docs/              # ADRs and compliance notes
└── prototype/
    └── index.html     # v0.1 click-through demo (reference only)
```

**Owner:** Satoshi Nakamoto (NANI's IT & POS bot). Nish approved building it on 5 Dec 2026 as a side business.

## MVP scope

**In scope:** orders, tables, payments, kitchen display (KDS), basic analytics.

**Out of scope for now:** AI features, deep inventory, enterprise tools, loyalty, online ordering. Do not build these unless asked. Park them in `TODO.md` under Phase 6.

## Non-negotiable requirements

1. **Offline mode.** Orders must be cached locally and synced later. Wi-Fi dropping must never stop service.
2. **Speed.** Minimal screens, large touch targets, fast modifiers. Every tap matters.
3. **Modifier system.** Nested modifiers, forced selections, price modifiers (for example Burger → No onions → Extra cheese → Medium rare).
4. **Multi-printer routing.** Orders split automatically across bar, kitchen and dessert printers.
5. **Shift management.** Clock in/out, cash drawer balancing, shift reports.
6. **Belgian tax compliance.** Daily reporting for tax registration. See the warning below.

## Architecture (v0.2, see docs/adr-001-stack.md)

| Layer | Choice |
|---|---|
| Tablet app | PWA, plain JS modules, no build step (`app/`) |
| Domain logic | `app/core.js`: pure reducer over events, shared by app, server and tests. Money in integer cents, prices incl. VAT |
| Sync server | `server/server.js`: Node, no deps. Append-only `data/events.jsonl` + `data/snapshot.json`, live push via SSE, daily archive on Z-close |
| Offline | each tablet keeps confirmed state + an outbox in localStorage; the server de-duplicates by event id |
| Printing | ESC/POS over TCP 9100 from the server (`server/escpos.js`, `data/printers.json`) |
| Later (cloud, multi-location) | Postgres `events` table + the same reducer; Redis only if needed |

Rules for changes:
- Every state change is a new event type handled in `core.js` (`H['type']`). It must be deterministic: no `Date.now()` and no random inside handlers. Ids and times come from the event.
- Add a test in `test/core.test.js` for every new event or money rule. Run `npm test`.
- Receipts are never edited or deleted. Corrections are new events (void, refund).

## Domain model (starting point)

- **Location**: has tables, stations, printers, staff, menu overrides
- **Table**: id, seats, zone, status (`available` / `occupied` / `ready` / `reserved`), server, seated_at
- **Order**: belongs to a table, has items, status, totals, VAT breakdown
- **Order item**: menu item, qty, modifiers, station, course, price
- **Ticket states (KDS):** `new` → `preparing` → `ready` → `served`
- **Payment**: method (`card` / `cash` / `qr` / `split`), amount, tip, receipt number
- **User roles:** Server, Manager, Admin

## Belgium compliance: handle with care

- The prototype uses a flat **21% VAT as a placeholder only**. Real VAT rates depend on the product type and service type (for example food, restaurant services and drinks are commonly taxed at different rates). **Verify current Belgian rules before implementing.**
- Check requirements for the certified cash register system for horeca (Fiscal Data Module / "witte kassa") and confirm whether it applies to our customers.
- Receipts need sequential, tamper-proof numbering. Daily Z-reports must be generated and retained for audits.
- Never claim the product is tax-compliant until a Belgian accountant or legal advisor has reviewed it.

## Design guidelines (UI)

- Dark, tablet-first interface. Accent color: warm gold (`#e8b86d`).
- Status colors: blue = new, orange = preparing, green = ready, gold = occupied.
- Fonts: DM Sans (UI), DM Mono (numbers, timers, prices).
- Large buttons, minimal navigation, no deep menus during service.
- Prototype tokens live in the `:root` block of `prototype/index.html`. Reuse them in the real app.

## Working rules for Claude

- **Check `TODO.md` before starting work.** Tick items off (`[x]`) when finished and add new tasks as they appear.
- Keep the prototype in sync with decisions: if the UX changes, update `prototype/index.html`.
- Record architecture decisions and specs as short markdown files in `docs/` (for example `docs/adr-001-mobile-framework.md`).
- Prefer simple, boring, reliable technology. Restaurants cannot tolerate downtime during service.
- When unsure about a requirement, ask. Do not guess on payments or tax logic.
- Keep responses concise and actionable.

## State of the code (6 Dec 2026, v0.6.0)

- v0.1 prototype bugs were all fixed in v0.2. v0.2 was the first working system.
- v0.3 (PR 2, overnight sprint) adds:
  - Several restaurants per server (`server/app.js`, `server/tenant.js`, `docs/adr-002-tenancy.md`).
  - PINs checked on the server, with sessions for sensitive events.
  - Role checks in the reducer.
  - Prices rebuilt from the menu.
  - Refunds, cash rounding, allergens, period reports.
  - Rejected-payment handling.
  - Kitchen-screen pilot mode.
  - Backup.
- Audit of every module: `docs/platform-audit.md`.
- Tests:
  - `npm test`: 38 tests (core + server over HTTP).
  - `NODE_PATH=$(npm root -g) node test/e2e/browser.mjs [pilot]`: browser run, 15/15 and 10/10.
- v0.4: menu editor (manager, server-side, live push, crash-safe), hidden dishes. `npm test` 40, browser 16/16.
- v0.5: online orders (`online.order` event, integration keys, website pull connector `server/online.js`, status back, menu import). `npm test` 50, browser 18/18 and 11/11. Spec: `docs/online-orders.md`. The event is only made by the server from an integration; tablets cannot send it.
- v0.6: manager dashboard (`C.dashboard`, `C.kitchenStats`, `state.serviceLog` per closed service or day), activity log (`/api/activity`, `C.describeEvent`), stock (`stock.item` manager, `stock.count` anyone incl. kitchen, `C.stockReport`), daily stock mail (`server/mail.js`, off without `mail.json`). VAT corrected: soft drinks on site 21% (the 2026 reform was postponed; confirm with Acufin). `npm test` 56, browser 20/20 and 11/11.
- v0.7: printers (`server/printers.js`): named printers, routes per station plus `receipt`/`order`/`pickup`, zone overrides, backup printer, `/api/printers` status (TCP probe), `/api/print-ticket` reprint; tickets in Dutch (`kitchenTicket`, `orderTicket`, `pickupTicket`). Stock list import in the Stock tab. Guide: `docs/printers.md`. `npm test` 58, browser 22/22.
- v0.7.1: safety check. `limiter()` in `server/app.js`; PIN total per address; `/api/archive` and `/api/reports` need `x-tf-session` of a manager; `onlineOrder` asks `C.check` before it logs; one retry timer in `store.js`. In `app.js` every redraw goes through `draw(root, html)`, which keeps the focus and what is being typed: do not set `innerHTML` of `#main` or a dialog directly. Buttons with an on/off state go in `TOGGLES`, inputs need a label. `npm test` 61, browser 22/22 and 11/11.
- v0.8: reservations from the website on the floor plan (`server/reservations.js`, `app/reservations.js`). A mirror of the website's list, **not events**: names and allergy notes must never reach `events.jsonl`. `docs/reservations.md`. `npm test` 64, browser 23/23 and 12/12.
- v0.3.1: per-tablet keys, crash replay with the applied config, end-of-service archive and backup in the pilot, systemd unit, pilot runbook.
- Every new event type also needs a line in `C.sessionNeeded` if it touches money, hours or manager rights, and a test in `test/core.test.js` or `test/server.test.js`.
- The receipt says "GEEN GELDIG BTW-KASTICKET" while `fiscalMode` is `training`. Never change that to `certified` without real GKS certification.
- The NANI pilot runs with `pilotMode: "kds-only"`. TableFlow never registers money next to the certified Vanhoffelen till.

## Next steps
See TODO.md. In short:
1. Pilot at NANI with `pilotMode: "kds-only"` next to the certified Vanhoffelen till (kitchen screen and floor only), not as the fiscal till.
2. Card terminal integration.
3. Menu and floor editor screens.
4. Decide the GKS certification route.
