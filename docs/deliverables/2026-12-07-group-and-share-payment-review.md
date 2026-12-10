# Paying a party's tables and sharing a bill: the whole of spec #539 reviewed against D160 (12-07)

Martin asked for this review on 11-25: the non-author read of spec #539 as a whole, after its last ticket (#546) landed. It is read-only and reviews `staging` at `6923d461`. The #539 lead (Opus) did the spec-wide checks and verified every finding below in the code. Three Sonnet reviewers read #544 (PR #588, with #596's PR #658), #545 (PR #610) and #546 (PR #643). Tickets #319, #540, #541, #542 and #543 were reviewed when they landed (PRs #547, #589, #549, #550, #552).

**Verdict:** the money is right. Holds are made, covered, captured and let go as D160 and D127 say. Nothing is charged for a bill that did not close. No phone, sheet or answer says who paid what. Every amount is in integer minor units through the money module, and sharing is offered only where the POS declares it can close one bill with several card payments. The defects are in what people see. Three of them should be fixed before a guest meets them: findings 1 to 3.

## Spec-wide checks (all pass)

- Sharing is offered only where the POS declares one close with several card payments (D160 2.8). Only the simulated POS declares it; barsy's capability is `false`, and a Mistral connector does not exist yet. It is refused at pay-first venues, with `share_not_offered` on the server.
- A shared bill takes no tip of its own and sends no emailed receipt (2.19). Each guest's tip rides on their hold (2.6).
- What the cards share is the lines less a party's prepaid credit (D181).
- Each of the four races the spec names has a worker test: two holds covering at once, the cover against the expiry, a withdrawal against the cover, and "Cancel sharing" against the cover. So does "two phones take the rest".
- A bill that changes at the POS while the amounts gather lets every hold go (2.10), and is tested on the server and on the phone.
- One Playwright story each covers paying a group's whole bill, sharing by amount, and "Cancel sharing" in Tonight; #705 (PR #714) proves three more of its stories in the worker and face tests.
- The property tests exist: the holds sum to the shared amount within the minimums, and a refund split sums to the refund with no card above what it was charged.

## Findings, most severe first

Every finding was verified in the code; none was run in a browser.

1. **"Show the others" sends a link with no table.** The share's QR code and link are the page address plus `#pay`. The table's code lives in the address fragment (`#t=…`), so it is dropped. A guest who opens the invite without having scanned the table's own QR gets the menu with no table, no bill and no share. Story 19 does not work as written, and no test opens the invite itself. `apps/web/src/guest/use-table-services.ts:146`.
2. **A refund to one card that keeps failing leaves the line "being sent" for good.** On a group payment, a line's refund is one row per card. A card whose refund is refused three times stops being retried. The line's state stays `sending` while the other cards' refunds stand, and a new refund of the line is refused (`refund_already`). The guest's line never reads refunded or failed, and staff cannot try again. The Log and the end of the night record the failure. `packages/core/src/service/line-refund-state.ts:63`, `payment-refunds.ts:515`; the test at `group-refund.test.ts:338` treats this state as intended.
3. **A share that is being let go reads "covered, paying the bill".** A phone that took no part shows the `closing` screen while the share is `cancelling`. That state means every hold is being let go: on expiry, "Cancel sharing", the last withdrawal or a bill change. So the guests are told the opposite of what is happening until the holds are released. `packages/shell/src/sharing.ts:269`; a test in `shell/testing/paying.ts` pins it.
4. **A table being shared turns its tile to the red "Payment".** Until now, red "Payment" meant a payment question waiting for staff. Sharing is routine, and it is now the highest-ranked tile word, so it hides a waiter call or an approval on that table's tile. #545 asked the tile to "show the money state", not that one. `apps/web/src/server/tonight/view.ts:781`.
5. **"Back to the bill" hides the share until it changes state.** The phone hides the share by its id and state, and the state stays `awaiting_guest` while parts arrive. A guest who taps back cannot rejoin until the share is covered or ends, or the page reloads. `apps/web/src/guest/services-client.ts:1488`.
6. **A guest who took their part back is told the wrong ending.** If the others then cover and pay, that phone reads "Nothing was charged" (true of their own card) rather than that the bill is paid. If the bill then changes, the guest's own reason, withdrawn, wins over "The bill changed", and "Start again" is not offered. `packages/shell/src/sharing.ts:305`.
7. **The admin map was not updated for #545.** Neither the sharing line nor "Cancel sharing" (three taps) is recorded, and nor are the waiter cards for every table of a group payment. `docs/guides/admin-map.md`.
8. **Smaller wording and edge cases.** These were traced by the reviewers.
   - The phone that loses a race for "the rest" is told about the €0.50 minimum.
   - An above-the-share refusal shows the amount left from before the race.
   - The time left never drops below "1 min" while the worker has not yet expired the share.
   - The sharing line on the table's sheet is a lone `<dt>`.
   - The progress line says "€27.50 of €109.00 paid" for money that is only held. That is #544's prescribed wording; D160 2.4 says "held".

## Open questions for Martin, each with a recommendation

- **One card's capture failed after the bill closed.** The whole payment then refuses every line refund, including to the cards that were charged. *Recommendation:* refund the captured cards in proportion and leave the failed one out, since it was never charged.
- **One line on a group payment makes one storno to-do per card.** That is four to-dos for one line on one fiscal receipt. *Recommendation:* one to-do per line, with the cards listed inside it.
- **Carried from the build:**
  - A table held by two parties at once is in no group (#319).
  - Whether a moved line keeps its id when an undo moves it back is undocumented for barsy and Mistral.
  - A dispute on one guest's hold has nowhere to be recorded yet.
  - Mistral's S1–S5 and the lawyer's F-questions still gate sharing at a Mistral venue.

## Tests that are missing

- The invite link opens the table (finding 1).
- One card's refund running out of tries (finding 2).
- A share ending while a guest types, and a guest who withdrew seeing the share covered or the bill changed (findings 5 and 6).
- A refund on a payment where a hold was released or its capture failed.
- Several lines refunded on one group payment, which tests each card's cap across refunds.
- The D181 credit on a group payment's refund.
