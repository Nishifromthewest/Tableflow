# ADR-002: Restaurants, keys, PIN sessions and backups (v0.3, 5 Dec 2026)

## Context
- v0.2 had one server per restaurant.
- An optional shared key, `TF_KEY`, was off by default.
- PINs were in the config that every tablet downloaded.
- The QA review (TF-01, TF-02) showed that any device on the network could close the day, void items or clock people in.
- The mandate asks for strict tenant isolation: one restaurant must never see another's data.

## Decision

### 1. One folder and one key per restaurant
- `TF_DATA/tenants.json` lists the restaurants as `{id, name, keyHash}`. Each one lives in `TF_DATA/tenants/<id>/`, which holds its config, event log, snapshot, archive, printers and sessions.
- The key decides the restaurant. No restaurant id appears in any URL, so no id can be guessed or swapped.
- Keys are stored only as SHA-256 and compared in constant time.
- Two restaurants cannot share a key.
- Events that carry another `loc` are refused. Accepted events are stamped with their own `loc`.
- Without `tenants.json`, the server runs one restaurant in `TF_DATA` (the v0.2 layout). It then refuses to start without `TF_KEY` of 12 or more characters. `TF_ALLOW_OPEN=1` is for a test on your own computer only.

### 2. PINs only on the server
- `/api/config` returns staff without PINs, plus `pinLengths`.
- `/api/login` checks a PIN against `sha256("tf-pin:<location>:<pin>")`. After 5 wrong tries from one address, that address waits 5 minutes. A successful login returns a 24-hour session token.
- `server/staff-pin.js` writes `pinHash`, so a plain `pin` is optional.

### 3. Sessions for sensitive events
- `C.sessionNeeded()` lists the events that need a person verified by the server:
  - payments
  - voids of sent items
  - refunds
  - clock and break events
  - drawers
  - order cancel
  - day close
  - end of service
  - sorting out rejected payments
- The tablet attaches `auth: {staff, approver}`. The server checks it before the reducer and never stores or broadcasts it.
- The reducer separately checks roles on every device: kitchen staff cannot take orders or money, and manager-only events need a manager as the person or the approver.

### 4. Writes
- A POST needs the key in the `x-tf-key` header and a JSON body. A web page in the tablet's browser cannot send that cross-site.
- The key in the URL is accepted only for GET, because EventSource needs it there.

### 5. Backups
- With `TF_BACKUP_DIR` set, the server copies the whole data folder there after every Z (and on a manager request).
- `server/backup.js` does the same from cron.
- It keeps the newest 30 copies. It skips session files.
- A copy only gets its final name once it is complete.

## Consequences and limits (honest list)
- **Offline sign-in.** A tablet keeps a hash of PINs that signed in on it before, so it can unlock without Wi-Fi. Four-digit PINs can be guessed from that hash by someone who holds the tablet. Offline sessions carry no server token, so payments and manager actions wait until the network is back. Set `"offlineLogin": false` to turn offline sign-in off.
- **Who did it.** Non-sensitive events (orders, sends, bumps) are trusted from any tablet with the key, under the name the tablet gives.
- **Tablet ownership.** A key identifies a restaurant, not a single tablet. Per-device tokens are a next step, needed for GKS.
- **Config changes.** Events are checked against the current config. If the menu prices change mid-day and the server then crashes, a replay can reject that day's earlier lines. Change the menu after a Z, and restart cleanly (the server writes a snapshot on SIGTERM).
- **Cloud.** In the cloud version the same rules move to Postgres: one schema per tenant, or `tenant_id` with row-level security. The reducer stays the same.
