# Split billing on two levels: some guests pay their items and leave, or the whole table settles together

Written 2026-12-21 by a research agent (Fable), for Martin's question of the same day on the wording issue #1186. Research only: no code, no decision. Planning research, not legal advice. It builds on two earlier files and does not repeat their law reading: `2026-10-18-split-payments.md` ("the 10-18 file") and `2026-11-24-split-by-amount-bulgaria.md` ("the 11-24 file").

**Martin's question, in short.** Two friends out of five want to pay for one bottle and two juices and go. And when everybody leaves together, should a guest who puts money in have it taken at once, instead of held until the others pay?

**Tags on every fact**
- **[DOC]** a vendor's own documentation or help centre, read on the page on 12-21.
- **[VENDOR PAGE]** a vendor's marketing page: what they promise, not how it works.
- **(extract)** read only as a search-engine summary; the page itself could not be opened.
- **[REPO]** a decision, deliverable or code file on `staging`.
- **[READING]** my interpretation. Not a fact.
- **[NOT FOUND]** searched; the source is silent or closed. Not assumed.

**Words** (`GLOSSARY.md`). **Bill**: everything open at a table. **POS bill**: one bill as the POS holds it. **Split**: moving chosen items onto a new POS bill so they can be paid on their own. **Part payment**: a payment that leaves its POS bill open with something still owed. **Group payment**: several guests' cards settling one bill, or one share of it, together. **Payment table**: a POS table only Restro uses to take payments (the venue's "virtual table"). **Hold, captured, release, refund**: money reserved on a card, taken, let go untaken, given back after it was taken.

---

## Recommendation

**Keep what is built, and treat it as the two levels Martin describes; do not move to taking each guest's part at once while the bill stays open.** Level one is *which lines* are being paid: always a split onto a payment table, closed there with its own receipt, while the rest of the table carries on. Level two is *how many cards* pay those lines: one card, or a group payment. Martin's scene with the two friends is level one with either one card or two, and both are already built against the simulated POS: the bill screen lets a guest tick lines and tap "Pay", or tick lines and tap "Split the amount" (the group payment decision, D160 §3: "Guests share the ticked lines"). Taking each part at once is what most foreign pay-at-table products do, but they do it on POS systems that accept a part payment on an open bill and in countries with no receipt due at each payment. Neither is true at the pilot: its POS keeps one bill per table and takes part of a bill by moving lines to a virtual table, and Bulgarian rules ask for a fiscal receipt at each payment. Square, the one large product that documents the timing for several cards on one sale, does what Restro does: every card is held and "all payments complete together". What Martin's worry does justify is three small changes around the hold, listed as questions at the end: tell the guest plainly what a hold is, point a guest who is leaving early to "pay your items", and give a table more time before a half-gathered group payment is let go.

---

## The same table, three ways

Table 12, five friends. The bill is €300: a bottle at €120, two juices at €4 each, and €172 of other drinks. Prices are made up.

### Option A, what is built: hold every part, capture all, close once

All five leave together. Ana taps "Split the amount" on the whole bill and types €60. Their bank asks them to confirm, and €60 is held on their card. Every phone at the table now reads how much is covered and how much is left. The others add €60 each. When the fifth hold lands the bill is covered: the lines move to a payment table, Restro reads them back, captures all five holds, closes the payment table, and the till prints one fiscal receipt listing five card payments. Each phone says "Paid".

If the fifth friend is at the bar and 10 minutes pass from the first hold, all four holds are let go, every phone says "Nothing was charged", and the bill is as it was. Nobody's money was taken, and the table has to start again.

### Option B: capture each guest's part at once; the bill closes when covered

Same table. Ana types €60 and their card is captured there and then. Ana is done and can walk out. The bill stays open on the POS with €240 owed. The other four pay in their own time. When the last euro arrives the POS bill closes and one receipt prints.

If the fifth friend never pays, the venue holds €240 of taken money against an open bill with no receipt. Either a waiter collects the last €60 by cash or terminal and closes the bill on the till, or four cards are refunded. Between Ana's capture and the close, that money sits with the venue without a fiscal receipt.

### Option C: "pay mine and leave", by lines

Ivo and Mira leave; the other three stay. They had the bottle and the two juices.

- **One card.** Ivo ticks the bottle and the two juices (€128) and taps "Pay". The card is held, the three lines move to a payment table, Restro checks them, captures, closes that payment table, and the receipt for €128 prints at the bar. This takes seconds. The other three still see €172 on table 12.
- **Two cards.** Ivo ticks the same three lines and taps "Split the amount", typing €64. Mira opens the bill, sees "€64 of €128 covered", and takes "the rest". Both are standing there, so this takes about a minute. Both holds are captured, the payment table closes, one receipt for €128 with two card payments prints. The other three carry on.

Option C is not a different machine from Option A. It is the same route (hold, move the lines, check, capture, close) on fewer lines.

---

## What exists today

All **[REPO]**, read from `origin/staging` on 12-21.

- **Paying chosen lines early is a split, and was decided first.** D112 (how a bill is paid): "Your own items early: a guest pays for chosen items as a split. Those lines move onto a new POS bill, which is paid and closed with its own receipt". And: "Paying for named items avoids the special part-payment form of Н-18 чл. 26а."
- **At a one-bill POS every payment goes through a payment table.** D122 §1 (the pilot's POS, Martin 10-20): "Mistral keeps exactly one bill per table. To take part of a bill, staff move lines to a free payment table ('virtual table' in the venue's words), take the payment and close it there." D122 §8: "Every in-app payment at a one-bill POS goes through a payment table of the table's bar, the whole bill included."
- **A group payment covers the ticked lines, not only the whole bill.** D160 §3: "Guests share the ticked lines ('The whole bill' by default). Each guest's card is held for the amount that guest types." The code agrees: `share.start` in `packages/core/src/service/pay.ts` is "a phone starts sharing the ticked lines by amount", and `shareStartCommand` in `packages/shell/src/sharing.ts` builds it from the ticked lines.
- **Taking each card at once was looked at on 11-24 and set aside.** D160 §3: "Spain's form, where each card is charged at once and the receipt comes at the end, is not lawful here. Model (b), part payment, where a guest pays and leaves while the bill stays open (чл. 26а), waits for Mistral's answers".
- **Money first, receipt after.** D202 (Martin 12-11): "we always take the money first and then we print the receipt". The order is "held → queued for a payment table → lines moved → the last check … → captured → closed". And for a group payment: "If one guest's card no longer holds its part, the others are not let go."
- **The time limit and the end.** D160 §3: "The others have 10 minutes from the first hold … If it is not covered in time, every hold is let go ('Nothing was charged') and the lines come back." The 10 minutes was the lead's call (decision log row 2.7), not Martin's.
- **It is proven in Stripe's sandbox.** `2026-12-19-stripe-sandbox-checks-4-and-7.md`: five phones paid one bill of €32.50, each captured for its own part; a cancelled and an expired group payment let every hold go with nothing captured.
- **Where it is offered.** Only where the POS declares one close with several card payments. The simulated POS declares it. Mistral's does not until it answers, and its connector is parked. D154 keeps Restro from moving a bill between guest tables, and says that moving the lines a guest is paying onto a payment table "is not a bill move between guest tables": it is the payment route, a waiter's action under D110 (Restro writes to a POS only as a waiter would).

So the answer to "how does paying my own items and leaving fit beside everyone settling together" is that both already run through one route. What differs is the lines ticked and the number of cards.

---

## Evidence: how other products do it

Every row was opened on 12-21 unless it says (extract) or names an earlier file. "At once" means each guest's money is captured when they pay. Blank facts are written as not stated; nothing is filled in by guessing.

| Product | Source | Each guest's money: at once, or held? | What reaches the POS | Receipt | Underpaid or abandoned |
|---|---|---|---|---|---|
| **storekit with Toast** | [DOC] [1] | At once: "storekit captures the card itself, then reports it to Toast". | Each payment is recorded on the open bill as an alternate payment type. "Partial payments are supported." | Not stated. | The bill stays open and closes "once the total (including tips) is covered". If the POS refuses the posting, "a card payment stays taken": staff settle it on the till or refund. |
| **storekit with Lightspeed** | [DOC] [2] | At once, by the described sequence; the word "capture" is not on the page. | "Each payment is reported to Lightspeed individually with its own reference and tip amount." Payments go to the bill, not to lines. | Not stated. | "storekit closes the bill once the amount due reaches zero." A failed posting flags the bill for staff. |
| **Toast Pay** (QR on the printed bill) | [DOC] [3] | Not stated. [READING] at once, because the rest may be paid later by other means. | Equal shares only: "Guests cannot split by item at this time." | Each guest gets an email confirmation. | "After a check has been split and partially paid via Toast Pay, other guests can still close out their portion of the check on the POS via the usual payment workflow." |
| **Toast Mobile Order & Pay** | [DOC] [4] | Not stated. | A guest pays their own items or the remaining balance; "the remaining balance on the check will update automatically once another guest checks out and pays." | "each guest should receive their own itemized check" (when staff split it). | If one guest pays at the till instead, Toast recommends "that the guest's items are split off onto another check". |
| **Toast, a venue's report** | (extract) [5] | n/a | n/a | n/a | A venue wrote that unpaid bills rose after the split option arrived on QR payment, and that guests believed they had paid the whole bill. The forum page returned 403; unverified. |
| **Lightspeed K-Series Pay at Table** (waiter's terminal) | [DOC] [6] | At once per card, on the terminal. | Equal or unequal amounts: "enter the exact amount to be paid and Pay at table will deduct it from the total amount." | "You cannot currently print a receipt via the terminal"; the printed bill "is not a replacement for the receipt, which is important in regions with fiscal regulations, such as Germany." | "Pay later: Stops the Pay at Table process. Useful if one guest wants to leave and the rest of the group wants to stay." Then "Pay remainder". |
| **Square for Restaurants**, by item | [DOC] [7] | Each small bill is paid on its own. | A split: "select items and move them to a new check so guests can pay by item separately." | Not stated. | The unpaid small bills stay open. |
| **Square, several cards on one sale** ("split tender") | [DOC] [8] | **Held**: "Each payment taken on a connected Square terminal is authorized and held, and all payments complete together." | One sale. | Not stated. | "A split tender must be completed within five minutes"; past that "it could timeout the bill and void any previously processed payments". On cancel "the held payments are released." |
| **Square Orders API** | [DOC] [9] [10] | **Held**: each payment is made with capture off, then one call "captures the previously authorized payments". | One order, completed when the payments equal its total. | n/a | A held online payment that is never completed is cancelled by default after 7 days. |
| **Adyen partial payments** | [DOC] [11] | Not stated. | One order with several payments. | n/a | If the order is cancelled or runs out (24 hours by default) before the rest is paid, "we schedule the cancel or refund of the partial payments." |
| **SpotOn** (table QR) | [DOC] [12] | Not stated. | "Guests can split payment by item directly from their mobile device." No custom amount on this page; a release note (extract) says by amount exists. | Can print "Fully Paid via QR" when payment completes. | Part-paid behaviour not stated. On full payment "The order closes automatically". |
| **GoTab** (till) | [DOC] [13] | Not stated. | Split evenly or by item into new bills; "'Paid' will appear at the top of each check as you accept payment." | Not stated. | Not stated. |
| **sunday** | [VENDOR PAGE] [14] [15] | [NOT FOUND] | By item, seat, number of people or custom amount. How a part payment is posted: [NOT FOUND]. | "It's already in their inbox." | "The remaining amount can be paid through traditional methods." |
| **me&u** | [VENDOR PAGE] (extract) [16] | [NOT FOUND] for bills. For its pay-as-you-order mode (a "tab", its word), a hold is placed and money is taken per order. | Split by item, percentage or amount; a cash payment on the till lowers what is left (extract; the page as opened did not show it). | Not stated. | A released hold can take a bank up to 7 business days to clear (extract, me&u help). |
| **Qerko** (Czech Republic, Slovakia) | [VENDOR PAGE] [17] | [NOT FOUND] | "Choose items to pay"; "Guests can split the bill themselves." | "Once the guest pays, the register immediately receives a notification and generates a digital receipt." | [NOT FOUND]. The one POS help page found (Storyous) returned 403. |
| **myPOS terminal, Bulgaria** | [VENDOR PAGE], the 11-24 file §2 and §6; not re-read | One card payment per person, in turn. | The terminal keeps what is paid and what is left; all payments linked to one bill. | Fiscal receipts are not mentioned. | Not stated. |
| **barsy** | [DOC], the 10-18 file §4 and the 11-24 file §2; not re-read | n/a (a till) | `Accounts_divide` splits lines onto a new POS bill. A close takes several payments ("mixed"). `Accounts_place` "accepts payments only when it closes the POS bill". | The close prints the fiscal receipt. | If the second of two cards fails, barsy saves the POS bill with the first payment and locks it. That help page has since moved; the archived copy was not read on 12-21. |
| **Mistral** | [REPO] D122 §1 (Martin 10-20); public pages per the 11-24 file §4 | n/a | One bill per table; part of a bill is taken by moving lines to a virtual table and closing there. | From the venue's fiscal device. | [NOT FOUND]: any public text on a part payment on an open bill, or on several cards in one close. Those are questions S1–S5 and S11–S13 of the 11-24 file. |

Sources are numbered at the end.

### What the evidence shows

Three patterns, not two.

1. **Pay into an open bill.** Each guest's money is taken at once and posted to the POS as a part payment; the bill closes when nothing is owed. storekit documents it outright; Toast Pay, Lightspeed's terminal, sunday and me&u describe the same shape. This is Option B. It rests on two things those markets have: a POS that takes a part payment on a bill that stays open, and no duty to print a fiscal receipt at each payment (Lightspeed's own page flags fiscal countries as the exception). Its documented weak points are the remainder nobody pays (Toast Pay sends it to the waiter; one venue reports more unpaid bills) and a taken card the POS did not record ("a card payment stays taken").
2. **Split first, then each small bill is paid in full.** Square by item, GoTab, SpotOn by item, Toast's own advice when payment kinds are mixed ("split off onto another check"), barsy's `Accounts_divide`, and the pilot venue's own habit with virtual tables. This is Option C, and it is the pattern every source uses for "this guest pays these things and goes".
3. **Hold every card, complete together.** Square documents it twice, for its terminal and for its API, with a time limit (five minutes at the terminal) after which earlier payments are let go. Adyen's order object does the same job with cancel-or-refund when the order runs out. This is Option A.

**[READING]** No product found does Option B for a venue that must print a receipt at each payment. No product found documents what a guest's bank statement shows while a part waits. And nobody found describes the pilot's exact case, a one-bill POS with a fiscal device, other than the venue's own practice: move the lines to a virtual table and close there.

---

## Trade-offs for Restro

### What the guest sees

- **A hold already looks like a payment on the guest's phone.** Stripe: "Card statements from some issuers and interfaces from payment methods don't always distinguish between authorizations and captured (settled) payments, which can sometimes confuse customers." [18] **[READING]** So in the good case (the bill gets covered) Options A and B look the same to the guest: the bank app shows €60 gone the moment they confirm. The difference is only what Restro's screen says, and what happens if the others never pay.
- **Under A the guest who paid first can already walk away.** Their hold stands for the 10 minutes; they need not watch the screen. What A does not give them is certainty: if the others do not cover the bill, their hold is let go and their part is unpaid.
- **Under B the first guest is certainly done, and the last guest carries the risk.** Whoever is left at the table owes whatever is missing, and a guest who "paid" may later see a refund instead.
- **Under C the leaving guest is done in seconds, with a receipt,** because their lines close on their own. This is the only option where "I paid and left" is true for the guest, the venue and the fiscal device at the same moment.
- **The current progress line caused part of the worry.** The review of 12-07 and the sandbox check of 12-19 both noted that the screen read "paid" for money only held; Martin chose "covered" on 12-21 (issue #1186, point 1).

### When a group payment is abandoned

| | Option A (holds) | Option B (captured at once) |
|---|---|---|
| What Restro does | Lets every hold go. Free: Stripe says a payment can be cancelled "before it's completed at no cost" [19]. | Refunds every captured card, or leaves the money with the venue while a waiter collects the rest. |
| What the guest sees | The pending amount drops off. How fast is the bank's matter; me&u tells its guests up to 7 business days (extract) [16]. | A refund "approximately 5-10 business days later, depending upon the bank", unless it goes through as a reversal [19]. |
| What it costs the venue | Nothing. | "Stripe's processing fees from the original transaction aren't returned" on a refund. A refund "issued shortly after the original charge" may be a reversal, and "Stripe doesn't withhold any fees for payment reversals" [19]. **[NOT FOUND]** how short "shortly" is, so whether a refund after 10 minutes is a reversal is unknown. |
| Worked example | Four holds of €60 let go: €0. | Four refunds of €60 that are not reversals: 4 × (1.5 % of €60 + €0.25) = €4.60 in fees kept by Stripe. The rate is the EEA consumer card rate recorded on 10-21 in `2026-10-22-stripe-knowledge.md` (C21); not re-read on 12-21. |

Stripe's own advice for a business with many refunds soon after the payment is the route Restro already uses: "Stripe recommends using manual authorization and capture to reduce your refund costs." [19]

When the bill *is* covered, A and B cost the same: one Stripe fee per card either way. A group payment by five cards costs five fixed fees (5 × €0.25) where one card costs one; that is true of every option and is the price of sharing.

### Fiscal receipts

Verified in earlier files from the consolidated Н-18 on lex.bg; **not re-read on 12-21**:
- A fiscal receipt is due for every payment, issued when the payment is made and handed over as it is received (Н-18 чл. 25, ал. 1, т. 1 and ал. 6; the 10-18 file §1).
- One receipt may show several payment methods (чл. 26, ал. 1, т. 8).
- A payment that leaves the bill open has its own optional receipt form, the "ЧАСТИЧНИ ПЛАЩАНИЯ" department (чл. 26а). No Bulgarian POS or fiscal-device vendor page documenting it was found (the 11-24 file §3).

**[READING]** What follows for each option:
- **Option C:** each payment closes its own POS bill listing real goods. One payment, one receipt, at once. This is the cleanest case and needs no special form.
- **Option A:** one sale, several card payments, one receipt, with every card captured seconds before the one close (D202). The 11-24 file read this as lawful; D202 itself leaves one point open for the fiscal research, the short window where some cards are captured while one guest fixes their card.
- **Option B:** guest 1's money is taken at 23:00 and the receipt prints when guest 5 pays at 23:12, or never. That is money without a receipt for as long as the others take. To be lawful it would need a receipt at each part payment, which means the чл. 26а form on the venue's fiscal device, through its POS, by an API call no POS we know documents.

**For the lawyer list** (the law and accounting issue, #52; none of this blocks building, Martin 12-11):
1. Is taking each guest's card at once, with the receipt at the end, ever acceptable inside "one continuous act of paying", and how long may that act last? (F5 of the 11-24 file.)
2. A receipt that lists a fraction of a line (0.2 of a bottle) for a guest's equal share: acceptable? (F3 of the 10-18 file; it decides the fraction route below.)
3. D202's open point: some cards captured while one guest replaces a failed card, before the one close.
4. One receipt listing two or more payments of the card type (F1), which every group payment needs, Martin's two friends included.

### What each option needs from the POS connector

Only what a document states; the rest is marked.

- **Option C, one card:** move lines to a payment table, read them back, pay and close. D122 §8's four steps, which a waiter does today at the pilot (D122 §1). barsy documents the split as `Accounts_divide` (the 10-18 file). For Mistral this is what the parked connector must do, and nothing more.
- **Option A, and Option C with two cards:** all of the above, plus one close carrying several card payments. barsy's staff screen takes two cards in one mixed payment (the 11-24 file §2); whether its API close does is not confirmed, and the barsy connector declares the capability off (the 12-07 review). For Mistral it is unknown (S1–S5), and until Mistral answers, a group payment is not offered there (D160 §3). **[READING]** At the pilot that means Martin's two friends can each pay whole lines with their own card on day one, but cannot share the one bottle between two cards until Mistral confirms. One of them pays the bottle.
- **Option B:** a card payment for an amount on a bill that stays open, with a fiscal receipt at that moment. **[NOT FOUND]** in barsy's documentation: its `Accounts_place` "accepts payments only when it closes the POS bill" (the 10-18 file §4). **[NOT FOUND]** for Mistral (S11–S13). By CLAUDE.md's never-list ("Invent a POS method, parameter or behaviour its official docs don't state") Option B cannot be built against either POS today. It would also bypass the payment table, so D122 §8's last check (exactly the confirmed lines, or nothing is taken) would have nothing to check.

### A fourth pattern worth keeping in view: each part as its own small bill

The 11-24 file (§3, point 7) describes a way to give "taken at once" without Option B's problems: for an equal share, move one fifth of every line to that guest's own payment table, capture, close, print. Each guest is done in seconds with a real receipt, and nobody waits for anybody. It is Option C applied to fractions. It needs the connector capability D122 §3 already names, "move part of a line's quantity", working for fractions, which is question S10 to Mistral and was not checked for barsy. Line amounts must come out in whole cents through the money module, so the last share absorbs a cent or two, and a typed amount (€25 of €300) lands as €24.99 or €25.01. **[READING]** If a POS declares it, this is the best answer to Martin's wish and should be the next step after the pilot; until one does, it cannot be built.

### Weighing

| | A: hold all, close once (built) | B: capture each at once | C: pay lines, leave (built) |
|---|---|---|---|
| Guest who pays first | Free to go; certain only once the bill is covered | Certain at once | Certain at once, with a receipt |
| Others never pay | Everything let go, nothing taken, bill unpaid | Money taken with no receipt; refunds or a waiter collects | Does not arise: each payment stands alone |
| Receipt | One, seconds after the captures | One, minutes or never after the first capture | One per payment, at once |
| Stripe cost of an abandoned try | None | Up to a full fee per card | None |
| Needs from the POS | Several card payments in one close | A part payment on an open bill, with a receipt | Move lines, pay and close |
| At the pilot's POS | Waits on Mistral's answer | Not documented anywhere | What the waiters already do |
| Fits Martin's money-first rule (D202) | Yes | Takes money first, but breaks "the receipt prints after" by minutes | Yes |
| Seen in the wild | Square | storekit, Toast, Lightspeed, sunday, me&u | Square, GoTab, SpotOn, the pilot venue |

**Is "charge at once" the better design?** For the guest's feeling of being done, yes. For everything else at a Bulgarian one-bill venue, no: it puts money in the venue's account with no receipt, it makes every abandoned try cost fees and a week of waiting, and it asks the POS for something no document says it can do. The products that do it are built on tills that keep a running balance on an open bill, and they leave the unpaid remainder to the waiter. What Martin describes for the two friends (take the lines to a virtual table, collect the full amount with the existing flow, print the receipt) is the right design, and it is the one already built. The same is true of "we accumulate until the bill is matched and we print the receipt": that is D160 as built, with holds standing in for money until the last part arrives.

---

## Open questions for Martin

Each opens with the scene it decides.

**1. Five friends share €300; four have put €60 in and the fifth is at the bar. Should the four be captured already?**
*Recommendation: no. Keep holds until the bill is covered (D160, D202), as Square does.* Their bank apps already show the money gone; capturing early adds a receipt problem and refund costs and nothing the guests can see.

**2. Ana has put €60 in and wonders whether they paid. What should the phone say?**
*Recommendation: say what a hold is, in one line, on the screen a guest sees after their part is held: that the amount is reserved on their card and is taken only when the bill is covered.* And for the end that issue #1186 point 2 is waiting on: this research changes nothing about that end (every hold is let go, nothing is taken), so it can use the words a single payment already uses, "Your time ran out. Nothing was charged." (D127). The exact strings are the wording owner's, on the ticket.

**3. Ivo and Mira want to leave; Ivo taps "Split the amount" on the whole €300 bill, types €64 and walks out. The other three are staying for hours, the 10 minutes run out, and Ivo has paid nothing.**
*Recommendation: steer them to their lines.* Where a guest starts a group payment over the whole bill, show one line above the amount: "Leaving before the others? Tick your items and pay them now." Both paths exist; the screen does not yet say which is for whom. A small ticket for the payments area, wording to the owner of the guest words.

**4. Four of five parts are in, the fifth friend is paying at 9 minutes 50 seconds, and at 10:00 everything is let go.**
*Recommendation: give the table more time while it is making progress.* Restart the 10 minutes each time a new part is held, up to 30 minutes in all, and keep staff's "Cancel sharing" as it is. A hold costs nothing while it waits and lasts 7 days at Stripe [18]. The 10 minutes was the lead's number, not yours, but it sits in D160, so it needs your yes.

**5. Five friends want equal shares and each wants to be done the moment they pay.**
*Recommendation: park the fraction route (each part as its own small bill) until a POS declares that it moves a fraction of a line; do not build Option B meanwhile.* Mistral's answer to S10 and the lawyer's to point 2 above decide it. Nothing to build now.

**Not a question, but worth your eye:** at the pilot, sharing one bottle between two cards waits on Mistral confirming two card payments on one receipt. Until then the two friends pay whole lines each, or one pays and the other settles with them outside Restro.

---

## Unknowns, stated as unknowns

- Whether sunday, me&u, Qerko, Toast Pay and SpotOn capture each part at once. Their public pages do not say. Only storekit and Square document the timing.
- What any of them does about a fiscal receipt per part payment in a fiscal country. Lightspeed's page names the problem and gives no answer. No Czech, Italian, German or Bulgarian source describing it was found.
- How soon a Stripe refund must follow a capture to count as a reversal.
- Whether Mistral's POS and the pilot's fiscal device accept two card payments in one close, a part payment on an open bill, or a fraction of a line. These are questions to Mistral, already listed in the 11-24 file. No vendor was contacted for this research.
- barsy's current help text for a mixed payment whose second card fails: the page cited on 11-24 has moved.

## Sources

1. storekit, pay at table with Toast: https://storekit.com/docs/guides/integrations/pos/toast/pay-at-table.md
2. storekit, pay at table with Lightspeed: https://storekit.com/docs/guides/integrations/pos/lightspeed/pay-at-table.md
3. Toast, Get Started With Toast Pay: https://support.toasttab.com/en/article/Get-Started-with-Toast-Pay
4. Toast, Split Payments With Toast Mobile Order & Pay: https://support.toasttab.com/en/article/Split-Payments-with-Toast-Mobile-Order-Pay
5. Toast community, "Toast Pay split checks" (403; search extract only): https://community.toasttab.com/t5/restaurant-operations/toast-pay-split-checks/m-p/9356
6. Lightspeed K-Series, Pay at Table: https://k-series-support.lightspeedhq.com/hc/en-us/articles/5012416749211-Pay-at-Table
7. Square, Split a payment and check with Square for Restaurants: https://squareup.com/help/us/en/article/8165-split-a-payment-and-check-with-square-for-restaurants
8. Square, Process split tender payments: https://squareup.com/help/us/en/article/5097-process-split-tender-payments-with-square
9. Square, Pay for orders: https://developer.squareup.com/docs/orders-api/pay-for-orders
10. Square, Delayed capture: https://developer.squareup.com/docs/payments-api/take-payments/card-payments/delayed-capture
11. Adyen, Partial payments: https://docs.adyen.com/online-payments/partial-payments
12. SpotOn help, QR pay at the table: https://help.spoton.com/space/SK/5258117130.md
13. GoTab, Split Pay: https://docs.gotab.io/operator/pos/split-pay-1/
14. sunday, Digital bill (marketing): https://sundayapp.com/digital-bill/
15. sunday, on splitting bills (marketing): https://sundayapp.com/en-gb/?p=5156
16. me&u, Pay (marketing): https://meandu.com/serve/pay ; help article on holds (extract): https://help.meandu.com/hc/en-us/articles/6539880778511
17. Qerko, Pay (marketing): https://www.qerko.com/eng/pay
18. Stripe, Place a hold on a payment method: https://docs.stripe.com/payments/place-a-hold-on-a-payment-method
19. Stripe, Refund and cancel payments: https://docs.stripe.com/refunds

**Earlier Restro research:** `docs/deliverables/2026-10-18-split-payments.md`, `2026-11-24-split-by-amount-bulgaria.md`, `2026-11-24-group-and-share-payment-decision-log.md`, `2026-12-07-group-and-share-payment-review.md`, `2026-12-19-stripe-sandbox-checks-4-and-7.md`, `2026-10-22-stripe-knowledge.md`. Decisions read: D14, D110, D112, D113, D117, D122, D127, D154, D160, D202.
