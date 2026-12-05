# ADR-001: Stack for v0.2

Date: 5 Dec 2026 · Status: accepted (Satoshi, with Nish's go to build)

## Decision
- **Tablet app:** a web app (PWA) in plain JavaScript modules. No framework, no build step. It runs on iPad, Android tablets and any PC browser, and can be installed to the home screen.
- **Logic:** one pure module, `app/core.js`, shared by the tablets, the server and the tests.
- **Data model:** event sourcing. Every action is an event, and the state is `reduce(config, events)`. Money is stored as integer cents.
- **Sync:** a small Node.js server with no dependencies (`server/server.js`). It keeps an append-only event log (JSONL) and a snapshot, and pushes events live over Server-Sent Events. It also prints to ESC/POS network printers over TCP port 9100.
- **Offline:** each tablet keeps the last confirmed state plus an outbox in localStorage. If the Wi-Fi drops, service continues and the outbox is sent on reconnect. The server de-duplicates by event id.

## Why not React Native / Flutter + Postgres + Redis now
- Restaurants cannot tolerate downtime. Fewer moving parts means fewer ways to fail.
- Solo developer with very little time. No build chain or app-store review cycle is needed to ship a fix.
- A browser cannot open raw TCP connections to printers, but the local server can. That is the real reason a native app is usually chosen, and the server solves it.
- Postgres and Redis come back when TableFlow goes multi-restaurant in the cloud (Phase 6). The event log maps 1:1 onto a Postgres `events` table.

## Consequences
- localStorage holds about 5 MB. That is fine for one business day per device, because the server archives each day at the Z-close. Move the client to IndexedDB before running weeks offline without a server.
- Card-terminal integration (Viva, Mollie, Stripe, Worldline) needs a cloud API or a local SDK. Plan it as a server module.
- Receipt numbers are per device (`POS1-000123`) and carry a SHA-256 hash chain. That is tamper-evident, but it is **not** GKS certification.
