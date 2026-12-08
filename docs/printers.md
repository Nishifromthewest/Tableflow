# Printers: connect, test and fix

Noren OS prints on 80 mm ESC/POS network printers (Epson TM-m30/TM-T20 with network, Star in ESC/POS mode, most printers that list "port 9100"). The Noren OS server sends the tickets over the network. Tablets never talk to printers directly.

This guide uses NANI's setup as the example: five printers, two in the kitchen, two at the bars, one at the front of house.

## 1. What prints where

| Printer | Prints | When |
|---|---|---|
| Kitchen 1 (`kitchen-1`) | Hot kitchen tickets: starters, tempura, grill | When a course is sent or fired |
| Kitchen 2 (`kitchen-2`) | Sushi counter tickets: nigiri, maki, rolls, boats | When a course is sent or fired |
| Bar 1 (`bar-1`) | Drinks, marked DRANKEN | When the order is sent |
| Bar 2 (`bar-2`) | Drinks for the tables of one zone (for example the terrace), and backup for bar 1 | Same |
| Front of house (`foh`) | Order copy of every order sent, pickup slip for takeaway and website orders, customer receipts | When sent, when a takeaway or web order arrives, when a receipt is printed |

Each ticket shows the table or the guest's name, the station, the course, the time and the server. Choices such as "Sashimi · 4 pcs" or "Hot" go under the dish. Notes print in bold with a `!`. Website orders also show WEBSITE, AFHAAL and "Klaar om 18:30", plus anything the website did not ask.

If a printer stops answering, its tickets come out at its backup printer with `** VOOR Keuken (die printer is uit) **` on top. Every tablet also shows a red message, so nobody waits for a ticket that never came.

## 2. Before you start

- One mini PC runs the Noren OS server (see `docs/pilot-runbook.md`). The printers must be on the same network as that PC.
- Use a network cable for every printer if you can. Wi-Fi printers drop out during busy service.
- Each printer needs an IP address that never changes. Either set a fixed IP on the printer, or give it a DHCP reservation in the router. A reservation is easier: the router always hands the same address to the same printer.
- Write the five addresses down, for example:

| Printer | IP address |
|---|---|
| Kitchen 1 | 192.168.1.61 |
| Kitchen 2 | 192.168.1.62 |
| Bar 1 | 192.168.1.63 |
| Bar 2 | 192.168.1.64 |
| Front of house | 192.168.1.65 |

**How to find a printer's IP address.** Most printers print a status page with their IP when you hold the FEED button while you switch them on. Your router's list of connected devices also shows it.

## 3. Connect

1. Plug in power and the network cable. Load the paper.
2. Print the status page and check the IP address. If it differs from your table, set the reservation in the router, then switch the printer off and on.
3. From the server PC, check that it answers:
   ```
   ping 192.168.1.61
   nc -vz 192.168.1.61 9100
   ```
   The second command must say `succeeded` or `open`. Do this for all five.
4. Write `printers.json` in the server's data folder: `$TF_DATA/printers.json`, or `$TF_DATA/tenants/<restaurant>/printers.json` when one server runs several restaurants.

```json
{
  "printers": {
    "kitchen-1": { "name": "Keuken",    "host": "192.168.1.61", "port": 9100 },
    "kitchen-2": { "name": "Sushitoog", "host": "192.168.1.62" },
    "bar-1":     { "name": "Bar",       "host": "192.168.1.63" },
    "bar-2":     { "name": "Bar terras","host": "192.168.1.64" },
    "foh":       { "name": "Kassa",     "host": "192.168.1.65" }
  },
  "routes": {
    "kitchen": ["kitchen-1"],
    "sushi":   ["kitchen-2"],
    "bar":     ["bar-1"],
    "receipt": ["foh"],
    "order":   ["foh"],
    "pickup":  ["foh"]
  },
  "zones":  { "b": { "bar": ["bar-2"] } },
  "backup": { "kitchen-1": "kitchen-2", "kitchen-2": "kitchen-1", "bar-1": "bar-2", "bar-2": "bar-1" },
  "pickupChecklist": ["Stokjes, soja, gember, wasabi", "Zak dicht, naam erop"]
}
```

What each part does:

- **printers**: a short id, a name that staff see, the IP address, and the port (9100 unless the manual says otherwise).
- **routes**: which printer gets which tickets. The keys are the station ids from the config (`kitchen`, `sushi`, `bar`), plus `receipt`, `order` (front-of-house copy) and `pickup` (takeaway slip). One route can list two printers, for example `"bar": ["bar-1", "bar-2"]` to print every drink ticket twice.
- **zones**: overrides per zone of the floor plan. Above, drinks for zone `b` (terrace) go to bar 2. Leave it out if both bars should print everything.
- **backup**: if a printer does not answer, its ticket goes here.
- **pickupChecklist**: tick boxes printed at the bottom of each pickup slip (optional).

No restart is needed: the server reads `printers.json` again for every ticket.

## 4. Test

1. On a tablet, sign in as a manager and open **Settings → Check printers**.
2. Each printer shows **OK** with its response time, or **Not answering** with the reason. It also shows what it prints and its backup.
3. Press **Test** next to each printer. It prints "Testprint: Keuken. Als je dit leest, werkt deze printer."
4. Press the station buttons under the Printers card (Keuken, Sushitoog, Bar, Receipt, Order copy, Pickup slip). This tests the routes: the ticket must come out where you expect it.
5. Do one real test order with a drink, a starter and a sushi dish on an indoor table, then one on a terrace table, then one takeaway. Check all five printers.
6. Switch one kitchen printer off and send another order. The ticket should come out at the other kitchen printer, marked VOOR, and the tablets should show a red message. Switch it back on.

## 5. During service

- **Ticket lost or paper jam:** on the kitchen screen, press **Print** on that ticket. It prints again, marked HERDRUK.
- **Paper runs out:** the printer still answers, so Noren OS cannot always tell. Keep spare rolls next to each printer. After changing the roll, reprint the last ticket from the kitchen screen.
- **A printer dies:** its tickets go to the backup printer automatically. Nothing needs to be changed during service.

## 6. Troubleshooting

| What you see | Likely cause | Fix |
|---|---|---|
| Check printers: "no answer" | Printer off, other network, wrong IP | Check power and cable. Print the status page and compare the IP. `ping` it from the server. |
| "unreachable" | The server and the printer are on different networks (guest Wi-Fi, other VLAN) | Put the printer and the server on the same network. |
| "refused" | Wrong port, or another system is holding the printer | Check the port on the status page (usually 9100). If the old till also prints here, try again after it finishes. Most printers take one connection at a time. |
| Nothing prints, no red message | No route for that station | Check printers lists "No printer for station …". Add it to `routes`. The ticket is in `print-log.txt` in the data folder. |
| Strange characters or a blank ticket | The printer is not in ESC/POS mode (Star printers in StarPRNT mode) | Switch the emulation to ESC/POS with the maker's tool. |
| é shows as e, € as EUR | On purpose | Tickets use plain characters so they work on every printer. |
| Everything prints twice | A route lists two printers, or a zone override plus the route | Check `routes` and `zones`. |
| Wi-Fi printer works, then drops out | Wi-Fi power saving or weak signal | Use a cable, or turn power saving off on the printer. |

Useful commands on the server PC:

```
tail -f $TF_DATA/print-log.txt        # tickets that had no printer or failed
journalctl -u tableflow -f            # server log (systemd)
nc -vz 192.168.1.61 9100              # does the printer answer on port 9100?
```

The old one-line format, `{ "kitchen": { "host": "192.168.1.50" } }`, still works: each printer is then named after its station.
