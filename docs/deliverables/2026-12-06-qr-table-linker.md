# Linking printed table codes to POS tables (proposal, 12-06)

Asked by Martin on 12-06, relayed by the branching manager, after #942. His words:

> "the poses are going to have more tables that in the actual restaurant since they have multiple tables per table so they can settle part bills. we need to think about how to design a linker that we visually wire tables to physical qr codes, what would be the most oiptimal way?"

## Decided: D194 (Martin 12-06)
Martin decided after this proposal and an independent review. **D194 is binding where it differs from the proposal below**, which is kept as the research record.

Where it changed:
- **The screen.** It is the **Table manager**, not "Tables & QR".
- **Tags.** Every POS table starts **Not assigned**. The owner tags it **Guest** (a code) or **Payment** (Restro's own, never a code). **New** is a badge that goes at the first click on that table's row.
- **The staff's own part-bill tables** (5а, 5б…) stay **Not assigned**. They are not Restro's payment tables: staff settle in the POS, and Restro uses only the few Payment tables the owner marks.
- **No automatic or by-name relink.** A vanished Guest table pauses alone until the owner links it again or archives it. There is a bulk "Archive the N tables gone from the POS".
- **Existing venues.** A table that has a code becomes Guest.
- **Readiness and pickers.** Only Guest tables count for paying readiness, Tonight and the reservations table picker.

The "on the floor" / "not on the floor" wording below became these tags.

## The scene
A club has 16 real tables, each with a printed table code. Its POS lists 92 tables:
- the 16 real ones;
- extra tables ("5а", "5б"…) that staff use to settle part bills;
- old tables from an earlier floor plan.

Today Restro turns every POS table into a table of its own, so the owner's Tables & QR screen shows 92 tables. A guest at an old table breaks ordering for the whole venue (#941, #942). On staging's demo club this is real today: 92 tables where the POS lists 16.

## What Restro has today (origin/staging)
- **The printed code belongs to Restro's table, not to the POS table** (`tables.qr_token`, D122 §9). The link to the POS is a separate row (`places.table_id`), at most one POS table per Restro table. The worker follows that link when it sends an order or a payment. So re-pointing a code at another POS table needs no reprint.
- **Restro makes one table per POS table automatically** (D95's mirror, `packages/core/src/apply/till-tables.ts`), and archives a table whose POS table is deleted, retiring its code.
- **Payment tables already cover "tables for part bills".**
  - Marked by the POS, by `floor_source.paymentTables`, or by a manager in the table's "…" menu.
  - A payment table is hidden from guests and never gets a code (D122, D125, D127).
  - In-app payments use a bar's payment tables as a pool, one payment per payment table.
  - What's missing: there is no screen for the setting, and marking 76 tables one by one is not a workflow.
- **The reservations floor plan has a drag-and-drop editor** (`apps/web/src/reservations/plan-editor/`). Each spot can name one table, and D134 keeps reservations away from POS tables.
- **Linked groups** (D139, D160) add up several tables' bills for one party. That is the nearest thing to "several POS tables behind one table", and it is for a night, not a fixture.

## How comparable products do it
Sources are listed at the end. **D** = read on the vendor's own docs page, **S** = a summary or snippet.

| Product | How a code meets a POS table | When the POS renumbers | Src |
|---|---|---|---|
| Toast Mobile Order & Pay | The venue picks POS tables in a setup wizard; one code per selected table | A renumbered table needs a new code | D |
| sunday | sunday's own table holds the POS link; venue sees a table list with codes | The venue tells support; sunday remaps the code, no reprint | D |
| storekit (on Toast, Lightspeed, Zonal) | The venue presses "Sync floor plan"; every POS table is imported, extras are deactivated or archived | Keyed on the POS number: renumbering kills the old code | D |
| Lightspeed | The venue picks a floor plan in a profile and downloads codes | Nothing found | D |
| me&u | Staff scan the sticker in the staff app and type the POS table number | Codes can be reprogrammed to a new table | S |
| Bbot (DoorDash) | A mapping editor: auto-fill by similar name or number, or a dropdown per code | — | S |
| Qerko, Square | One code per table | Nothing found | S |

**Patterns:**
- **The venue maps, from a list.** Only me&u scans the sticker. No one we found documents a drag-and-drop floor plan for this.
- **Pointing the code at the vendor's own table, not at the POS number, is the only model where a code survives a renumber** (sunday, by support). Restro already has that model.
- **Part payments are split in the app** against the table's one POS bill (sunday, storekit, Qerko). We found no product that ties virtual tables to one physical table.
- **storekit is the closest model for extra POS tables:** import them all, let the venue switch off the ones that are not real.

## Proposal: the venue's real tables, each linked to one POS table
The idea: **Restro's tables are the room's real tables, each with its printed code. Each one is linked to the POS table that holds its bill. A POS table is not a guest table until the owner puts it on the floor.**

### What the owner sees (Tables & QR, on a POS venue)
```
Tables & QR — Club X                                   [Walk the room]
16 tables on the floor · 76 POS tables not on the floor

ON THE FLOOR                                 POS table
  Маса 1     code ready                      Маса 1 · Бар 2      [Change]
  Маса 2     code ready                      Маса 2 · Бар 2      [Change]
  Маса 7     ⚠ POS table gone — link again   —                   [Link]
  …

NOT ON THE FLOOR                                       (collapsed)
  Payment tables (12)       used for part bills, never shown to guests
  Not used (63)             [Put on the floor] [Make payment table]
  New in the POS (1)        Маса 17 · Бар 2   [Put on the floor] [Not used]
```

### First setup (once per venue)
- **The prompt.** "Restro found 92 tables in the POS. Which are real tables guests sit at?"
- **The list.** A tick list grouped by hall and bar, with "tick all in Бар 2".
- **Payment tables.** Tables the POS marks as payment tables start in Payment tables. The rest of the unticked ones go to Not used, and each can be made a payment table with one tap.
- **Result.** Each ticked table goes on the floor with a code.

### Walk the room (on the phone, optional)
The owner scans a printed code and sees "This code: Маса 7 → POS Маса 7 [Change]". They pick another POS table from a list. This is me&u's model. It is the quickest way to check or fix links at the table, and the only "visual" wiring that needs no plan.

### When the POS changes later
- **The POS adds a table.** It lands in "New in the POS", with no code, so guests cannot reach it. The owner gets one notification with a count, naming no table, and puts it on the floor or marks it Not used.
- **The POS removes or renumbers a linked table.**
  - The real table keeps its printed code, so no reprint.
  - Ordering at it pauses through the existing "table gone" pause, and its row says "POS table gone — link again".
  - Linking it to the new POS table lifts the pause.
- **The POS removes an unlinked table.** It drops out of Not on the floor, quietly.
- **This also settles #942 Part B.** A floor read can then conclude absence as it reads, because only links reach guests; a vanished extra table touches nothing.

### What changes underneath (for the D-number and the tickets later)
- **D95's automatic mirror is amended.** A POS table becomes a table on the floor only by the owner's choice. Existing venues keep the tables that now have codes, and the rest start in Not used.
- **A real table can be without a POS link for a while** (gone, waiting for a link). It can't be ordered from then.
- **One POS table, one real table.** The rule stays as it is today, one place per table (`places_table_id_unique`).
- **Payment tables stay D122's pool per bar.**

## Choices for Martin
1. **How the owner links: the list first, plus Walk the room on the phone (recommended).** Alternatively, drag POS tables onto spots on the floor plan, reusing the reservations editor.
   - **For the plan:** it is the most visual, and it fits a venue that already drew a plan.
   - **Against the plan:** no product we found does it. It needs a plan first, which only venues with reservations have. Dragging is slow on a phone, and the owner's screens aim for few taps (D107).
   - **Recommendation:** list and scan now. Show each spot's linked table on the plan later, as a read-only view.
2. **Extra POS tables for part bills: a pool of payment tables per bar, as today (recommended).** Alternatively, attach specific POS tables to one real table ("5а and 5б belong to 5").
   - **The case for per-table:** only if the pilot club's staff need it, for example if their POS's part bills must sit on that table's own sub-tables.
   - **What is unknown:** we don't know whether the pilot's POS works this way. It is a question for the pilot club and their POS (an outside question, not Martin's).
3. **Where new POS tables land: Not on the floor, with one notification (recommended).** Alternatively, on the floor automatically, as today. That is what produced the 92 tables.

## Unknowns
- Whether the pilot club's POS ties part-bill tables to a specific real table, or uses them as a pool.
- me&u's, Qerko's and Bbot's flows are from summaries, not their docs.
- No source documents how products handle POS tables that have no code.

## Sources
1. https://support.toasttab.com/en/article/Setting-Up-Toast-Mobile-Order-and-Pay
2. https://support.toasttab.com/article/Toast-Mobile-Order-and-Pay-FAQs
3. https://support.toasttab.com/en/article/Split-Payments-with-Toast-Mobile-Order-Pay
4. https://support.toasttab.com/en/article/Toast-Mobile-Order-PayTM-Troubleshooting-Guide
5. https://intercom.help/sundayapp-help/en/articles/5258933-getting-started-how-sunday-works
6. https://intercom.help/sundayapp-help/en/articles/9090758-dashboard-qr-codes
7. https://intercom.help/sundayapp-help/en/articles/12397061-what-should-i-do-if-i-change-my-floor-plan
8. https://help.meandu.com/hc/en-us/articles/11972365377295
9. https://meandu.helpjuice.com/how-to-program-beacons-&-qr
10. https://resto-support.lightspeedhq.com/hc/en-us/articles/4411456512155-Creating-and-managing-profiles
11. https://k-series-support.lightspeedhq.com/hc/articles/1260803546769
12. https://k-series-support.lightspeedhq.com/hc/en-us/articles/5012416749211-Pay-at-Table
13. https://storekit.com/docs/guides/integrations/pos/lightspeed/dine-in
14. https://storekit.com/docs/guides/integrations/pos/toast/dine-in
15. https://storekit.com/docs/guides/fulfillment/dine-in-tables
16. https://storekit.com/docs/guides/integrations/pos/lightspeed/pay-at-table
17. https://www.septim.cz/en/partners/qerko
18. https://www.lupa.cz/clanky/nacist-kod-na-stole-zaplatit-mobilem-a-odejit-v-cesku-se-rozsiruje-placeni-pres-qerko/
19. https://help.storyous.com/hc/en-gb/articles/37996092747409
20. https://central.bbot.menu/article/1155-new-editing-location-codes-toast-table-mapping
21. https://squareup.com/us/en/online-store/restaurants/self-serve-ordering
