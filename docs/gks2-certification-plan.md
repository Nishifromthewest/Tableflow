# GKS 2.0 certification plan for TableFlow

Prepared by Satoshi (IT & POS) · 5 Dec 2026 · Nish chose the "full certified POS" route on 5 Dec 2026.
Not legal or tax advice. Confirm with FOD Financiën (GKS secretariat) and Acufin.

## 1. How certification works (from the official GKS site)
- **Who certifies:** FOD Financiën, Werkgroep GKS (part of the NCI department, RCRS). Applications go in person or by post to: FOD Financiën t.a.v. Werkgroep GKS, North Galaxy Toren A17, Koning Albert II-laan 33 bus 484, 1030 Schaarbeek. Questions go to the GKS secretariat: secr.gksce@minfin.fed.be (address taken from the official producer FAQ).
- **We build the POS only.** The FDM ("black box") is a separate certified device from an FDM producer, such as the Checkbox module by Taiger BV, the one Lightspeed uses. The POS talks to it over the local network.
- **Test FDM:** a producer can use a test FDM that sends to an acceptance cloud, not to real fiscal data. We need one to build and to certify.
- **During certification** the POS uses the reserved posId `CFOD0010000001`. The final serial prefix is assigned after it passes.
- **We must document** every database table that holds event data, plus our security measures.
- **After certification:**
  - Every unit we sell must match the certified sample.
  - We register the components we supply.
  - We report product changes to FOD Financiën **1 month in advance**. That slows down updates, so plan releases around it.
- **Not published:** the fee, the lead time, and whether an outside lab is involved. These are the questions for FOD (section 4).
- **Official documents** (POS spec v2.2, FDM spec v1.4, Addendum 1, ministerial decree of 29 Apr 2024, POS certification documentation ZIP): https://www.geregistreerdkassasysteem.be/nl/gks-20-1

## 2. What v0.2 must change to meet the POS spec (v2.2)
| # | Spec requirement | TableFlow v0.2 today | Work |
|---|---|---|---|
| 1 | The POS sends every event to the FDM's local GraphQL service (HTTP(S), token / TLS / mTLS) and gets its signature back | Own SHA-256 hash chain, no FDM | FDM client in the server; the receipt chain becomes secondary |
| 2 | No transaction is completed without an FDM signature. The internet may drop because the FDM buffers, but the FDM itself must be reachable | Tablets queue sales offline and sync later | Payments and orders must go through the server to the FDM live. Offline mode becomes "LAN required, internet not required" |
| 3 | Event types: N sale, P pro forma / orders / cost centres, F drawer and money moves, S work in/out, I invoice, R X/Z reports, C copy, T training flag | Own events (lines.add, order.send, payment.add, drawer.*, clock.*, day.close) | Map each of our events to an FDM event |
| 4 | Table orders are P events on a cost centre (table, seat, web order), with transfers when a table moves | Orders on tables, move table | Cost centre model and transfer events |
| 5 | Lines at product level, in time order. Price changes are linked to their line. Negative lines need a reason | Lines with modifiers and voids | Send modifiers as linked lines, send voids as negative lines with a reason |
| 6 | Refund = an N event that refers to one earlier N event | No refunds yet | Refund flow |
| 7 | Cash rounded to 5 cents (total rounding at most 2 cents) | No rounding | Cash rounding |
| 8 | The receipt shows "VAT RECEIPT" plus fdmId, fdmDateTime, eventLabel, eventCounter, totalCounter, shortSignature, footer and a QR code. Non-fiscal documents show "THIS IS NOT A VALID VAT RECEIPT". Kitchen tickets show no amounts | Receipt with our own hash. Kitchen tickets already have no amounts | New receipt layout (paper + digital) |
| 9 | Clocking (S events) identifies each user by INSZ (national register number). The INSZ is never printed | PIN + name | Store INSZ per staff member (sensitive data: GDPR, encryption) |
| 10 | X/Z reports are R events. Z has a continuous reportNo and booking date. Reports are files and printable | X/Z reports exist | Send as R events, keep the files |
| 11 | posFiscalTicketNo from 1 to 999,999,999, unique per our chosen scope | Per-device sequence | Map it to that number |
| 12 | Keep all POS data and FDM answers in original form for the legal retention period. Readable on request, with an export port | Daily archive JSON + event log | Add the FDM messages, a retention policy and an export procedure |
| 13 | Training mode = T flag on events | `fiscalMode: training` | Map it to T |

Rough effort: 6 to 10 weeks of build and test work after we have a test FDM and the certification ZIP. Most of it is items 1 to 5 and 8. This is a guess until the use-case scenarios are read.

## 3. Steps and order
1. Nish approves the email to the GKS secretariat (section 4).
2. Read the POS certification ZIP and the use cases. Satoshi turns them into test cases in `test/`. The download is blocked from this workspace, so Nish or a device session must fetch it.
3. Buy a test FDM from an FDM producer (Taiger or another one) and ask its price.
4. Decide which company is the producer: NIS BV or a new BV. Ask Acufin.
5. Build the items in section 2, then run against the acceptance cloud.
6. Apply for certification. Fix what comes back.
7. Only after it passes: a live pilot at NANI as the fiscal till. NANI needs an FDM 2.0 anyway by its own deadline (2027, 2028 or 2029, depending on when the Vanhoffelen till was bought).

## 4. Draft email to the GKS secretariat (Dutch, for Nish to send)
To: secr.gksce@minfin.fed.be
Subject: Certificatie nieuw kassasysteem (POS) onder GKS 2.0 – vragen van een nieuwe producent

> Geachte,
>
> NIS BV (ondernemingsnummer [in te vullen]) ontwikkelt een eigen kassasysteem voor de horeca, met tablets en een lokale server. We willen het laten certificeren als POS onder GKS 2.0, in combinatie met een gecertificeerde FDM van een derde producent.
>
> Graag hadden we het volgende vernomen:
> 1. Wat is de procedure en de doorlooptijd van een certificatie van een POS onder GKS 2.0, vanaf de aanvraag tot de toekenning?
> 2. Zijn er kosten verbonden aan de certificatie, en zo ja, welke?
> 3. Moet de certificatie gebeuren via een externe (geaccrediteerde) instantie, of rechtstreeks bij de Werkgroep GKS?
> 4. Hoe krijgen we toegang tot de acceptatieomgeving en een test-FDM voor de ontwikkeling?
> 5. Kan een systeem met tablets (webapplicatie) en een lokale server als één POS gecertificeerd worden?
> 6. Welke verplichtingen gelden na de certificatie bij software-updates (de melding één maand vooraf)?
>
> Alvast bedankt voor uw antwoord.
>
> Met vriendelijke groeten,
> Nischal Chitrakar
> Zaakvoerder NIS BV
> [telefoon]
