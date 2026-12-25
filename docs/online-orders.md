# Online orders into TableFlow (v0.5)

Agreed with the NANI website team on 5 Dec 2026. The shapes are generic, so any restaurant's website or
ordering platform can use them, not only NANI's.

## The order shape (one for every channel)

Money in cents. `itemId` is the menu id in TableFlow (NANI: the same ids as the website's `menu-seed.json`).

```json
{ "source": "web", "externalId": "ORD-261205-A1B2C", "createdAt": "2026-12-05T17:02:00+01:00",
  "type": "takeaway", "customer": { "name": "Lena" }, "readyAt": "2026-12-05T17:30:00+01:00",
  "note": "Pittig: medium",
  "lines": [ { "itemId": "karaage", "name": "Kip karaage", "qty": 2, "unitPrice": 1100 } ],
  "total": 2200, "status": "new" }
```

- `source`: `web`, `app` or `platform`. `type`: `takeaway` or `delivery`.
- Only the guest's first name. TableFlow does not take or store phone, e-mail or address; the website keeps
  them (data minimisation, GDPR).
- TableFlow rebuilds every line from **its own** menu. The sender's prices are only compared: a difference
  shows on the order at the till, never on the kitchen ticket.
- A dish that is hidden or sold out in TableFlow is still cooked (the guest already ordered) and the ticket says so.

## Two ways in

### a) Push: the sender calls TableFlow (cloud or reachable server)

`POST /api/online/orders` with `Authorization: Bearer int_...` and body `{ "order": { ... } }`.

| Answer | Meaning |
|---|---|
| 200 `{ok, orderId, duplicate}` | Taken in. Sending the same `externalId` again is safe (`duplicate: true`). |
| 422 `{error, unknown: [ids]}` | Dishes TableFlow does not know. Nothing stored. Keep the order and retry after the menu is fixed. |
| 422 `{error}` | The order breaks a rule (for example a bad quantity). Nothing stored or logged. |
| 429 | More than 60 new orders in 10 minutes with one key. Keep the order and try again in a few minutes. Repeats of a known order do not count, and the website pull (b) has no limit. |
| 400 | Malformed. 401: wrong or revoked key. |

Integration keys: a manager makes one in Settings > Online orders > Connections. It is shown once and stored
hashed (`integrations.json`). It opens this one endpoint only: no state, no events, no config.

### b) Pull: TableFlow fetches from the website (NANI)

TableFlow runs on the kitchen PC behind the router, so the website cannot reach it. TableFlow asks instead.
Turn it on with `<data folder>/online.json` (never in git: it holds the key):

```json
{ "feedUrl": "https://naniantwerp.be/staff/api/tableflow-orders.php",
  "statusUrl": "https://naniantwerp.be/staff/api/tableflow-status.php",
  "key": "<pull_key from the website's staff/includes/tableflow-config.php>", "everyMs": 15000 }
```

- `GET feedUrl?since=<cursor>` with `Authorization: Bearer <key>` returns `{orders: [...], cursor}`,
  oldest first, at most 50. TableFlow stores the cursor in `online-pull.json` and passes it back unchanged.
- First run (no cursor): orders older than 12 hours, and orders already done or cancelled, are skipped, so the
  history is not sent to the kitchen.
- Unknown dishes: the order is **held, never dropped**. Every tablet shows an alert naming the dishes. It is
  tried again every round, so it comes in by itself once a manager adds the dish or imports the menu.
- Website down or no internet: an alert on every tablet. The website still has every order (and its own
  kitchen screen as the fallback).
- https only (plain http only to localhost for tests).

### Status back to the website

TableFlow posts `POST statusUrl {externalId, status}` when the status changes:

| Kitchen | Website status |
|---|---|
| a ticket is started | `accepted` |
| every ticket ready | `ready` |
| order paid or closed at the till ("Paid on main till" in the pilot) | `done` (the website then sends its thank-you and review mail, so only for a guest who really picked up) |
| order cancelled | `cancelled` |

End of service only clears orders that are already closed or cancelled. If one was cleared before TableFlow posted its status, it posts what the order really ended as; it never posts `done` for an order it did not see closed.

## Menu from the website

Settings > Menu > Import a menu file: a manager picks the website's menu export (JSON:
`{categories, items}` with TableFlow item fields, price in cents). TableFlow shows every change first
(new dishes, price changes, new categories, skipped lines and why), and saves only after the manager confirms.
Modifiers and kitchen settings already in TableFlow are kept. "Hide dishes that are not in this file" is off
by default. The change goes through the normal menu log (`menu-changes.jsonl`).
API: `POST /api/menu/import {menu, hideMissing, apply, token}` (manager session).

## For NANI, who is primary

- Menu: the website is the source; TableFlow imports it.
- Staff clock: the website's clock. TableFlow's clock is off in the kitchen-screen pilot.
- Online orders: the website takes them; TableFlow cooks them. Payment stays where it is today (main till).

## Later

- Sold-out sync: TableFlow tells the website when a dish is sold out during service.
- Delivery addresses on the ticket when own delivery starts (March 2027), only if the kitchen needs them.
