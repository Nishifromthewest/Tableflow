# Belgium compliance notes (checked 5 Dec 2026)

Not legal or tax advice. Confirm with Acufin (accountant) and FOD Financiën before any live use. Re-check every 3 months.

## Registered cash register (GKS / "witte kassa")
- **GKS 2.0** is mandatory for **new** horeca businesses from **1 July 2026**. The till and the fiscal data module (FDM) must both be GKS 2.0 certified by the producer or distributor.
- **Existing users** switch by a deadline that depends on when they bought their current till:
  - bought before 1 Jan 2018: by 1 July 2027
  - bought 2018 to 2021: by 1 July 2028
  - bought from 2022: by 1 Jan 2029
  - You can check your own deadline in the GKS e-service (My profile > Known establishment units).
- In GKS 2.0 the new FDM works without a card and sends data in real time.
- Sources: [FOD Financiën via Legal News](https://legalnews.be/handel-consument/het-nieuw-geregistreerd-kassasysteem-gks-2-0-wordt-verplicht-vanaf-1-juli-2026-fod-financien/), [Securex](https://www.securex.be/nl/lex4you/zelfstandige/nieuws/horeca-een-nieuw-geregistreerd-kassasysteem-vanaf-1-juli-2026), [fiskaly](https://www.fiskaly.com/blog/gks-2-0-fdm-requirements-belgium), [VATupdate](https://www.vatupdate.com/2026/04/21/belgium-sets-april-2026-deadline-for-hospitality-sector-to-upgrade-fiscal-cash-register-systems/)

**What this means for TableFlow:** until it is certified, TableFlow may **not** be the till that issues VAT receipts in a horeca business that falls under GKS. That is why `fiscalMode: "training"` prints "GEEN GELDIG BTW-KASTICKET" on every receipt. Two legal routes:
1. **Add-on route (fast):** TableFlow runs the floor, ordering, kitchen screen, staff and reports. The certified till (for example Vanhoffelen at NANI) still issues the fiscal receipt. This needs an integration or double entry.
2. **Certified route (slow, expensive):** get TableFlow plus an FDM certified as GKS 2.0. Ask FOD Financiën which accredited body certifies, and what it costs and how long it takes. Not researched in enough detail yet: open question.

## VAT rates (configurable in `data/config.json`, key `vat`)
Checked 6 Dec 2026. **Not tax advice: confirm with Acufin before TableFlow takes money anywhere.**

| | On site (restaurant service) | Takeaway |
|---|---|---|
| Food | 12% | 6% |
| Soft drinks, water, coffee | 21% | 6% |
| Alcohol | 21% | 21% |

- The reform announced for 1 March 2026 (soft drinks on site 21% to 12%, takeaway 6% to 12%) was **postponed** and will be "reviewed later". Only lodging/campsites (6% to 12%) and some pesticides changed on 1 March 2026.
- TableFlow had soft drinks on site at 12% until v0.6; corrected to 21%.
- If the reform comes back, only the `vat` block in the config changes; the receipts and reports follow it.
- Sources: [Accountantsbureau Claes, update 20 Feb 2026](https://www.accountant-claes.be/belangrijke-update-over-de-belgische-btw-hervorming-vanaf-1-maart-2026/), [Ehero 2026](https://consultoriaehero.com/en/vat-on-food-in-belgium-in-2026/), [VATupdate (announcement)](https://www.vatupdate.com/2026/01/09/belgium-to-change-vat-rates-for-hospitality-leisure-drinks-and-pesticides-from-march-2026/), [Cloudkassa (announcement, before the postponement)](https://cloudkassa.be/btw-aanpassingen-horeca-vanaf-1-maart-2026/)

## Other duties to plan for
- **Working-time registration:** the clock data must match what the social secretariat (Acerta) needs. New Belgian rules were planned from 1 Jan 2027 (see the website TODO). Check this.
- **GDPR:** staff names and PINs, and guest names on takeaway. You need a privacy notice and a processing agreement (DPA) with each customer restaurant once you sell it.
- **Receipts and archive:** keep Z-reports and receipts for audits. The server writes `data/archive/z-*.json` and the full event log per day. Back them up off-site.
