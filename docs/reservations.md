# Reservations on the floor plan (v0.8)

Guests book on the restaurant's website (the reservations add-on of the Noren OS website template). The website holds the bookings and
decides which table is free. Noren OS shows today's bookings and sends back who arrived, left or did not come.

Off until `<data folder>/reservations.json` exists (never in git: it holds the key):

```json
{ "url": "https://<website>/staff/api/tableflow-reservations.php", "key": "<the website's pull key>", "everyMs": 60000 }
```

**Table numbers must be the same on the website and in `config.json`.**

## What staff see
- A free table with a party coming within 90 minutes shows as reserved, with time, name and number of guests. A party that is 45 minutes
  late no longer holds the table on the floor plan; it stays in the list.
- Tap the table, then **Seat**: the order opens with the guests filled in. The note (allergy) is shown before that.
- **Bookings** lists the day: seat, no-show, left. A party without a table, or whose table is still in use: Seat, then tap a free table.
- Closing the bill tells the website that the party left. An order cancelled because it was opened on the wrong table puts them back on the list.
- Works in the kitchen-screen pilot too. New bookings and changes are made on the website.

## Shapes
- `GET <url>` → `{day, reservations: [{id, at, until, guests, name, tables: ["4"], status, note}]}`. Statuses: `ok`, `in`, `done`, `noshow`, `wait`.
- `POST <url>` `{id, status, tables?}`. 404 and 422 are final, anything else is tried again.
- Tablets: `GET /api/reservations`, `POST /api/reservations/status` `{id, status, tableId?, orderId?}`, live as `sys.reservations`.

## Decision: a mirror, not events
Every other change in TableFlow is an event in the append-only log. Bookings are not:
- A booking holds a guest's name and often an allergy, which is health data. The log is never rewritten, so it could never be erased there.
- The website must own the list anyway: guests book while the restaurant's PC is off.

So the server keeps one copy, `reservations-today.json`, replaced every minute and emptied when the service day ends (05:00). It is not in
the backups. Each tablet keeps the same copy to go on without Wi-Fi. Statuses wait on the tablet, and then on the server, until they are delivered.

## Limits
- The website does not hear about walk-ins that are only opened here. Add them on the website or close the evening for online booking.
- Moving an open order to another table is not sent to the website.
- Tested against a stand-in website and, by hand, against the real PHP code on one computer. Not yet used in a real service.
