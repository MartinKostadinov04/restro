# Stripe sandbox checks 4, 5 and 7, and a refund on staging (#117)

Payments area lead, 12-18 to 12-22 (check 5 and the refund on staging were added 12-22). These checks ran in Stripe's sandbox (test mode, never a live account). Checks 4 and 5 and the refund ran against staging. Check 7 ran locally, from the pay harness against the connected test account. This file records the object and request ids, so anyone can look each step up in the Stripe dashboard. No key is printed here. Both restricted keys are `rk_test_`, 107 characters long.

- Platform: `acct_1UUOR7H6CXk2cWJd` (Restro Sandbox).
- Connected test account of checks 4 and 7: `acct_1UUjd8H6CXJeKV2v`.
- Connected test account of check 5 and the refund on staging: `acct_1UizlmH6CX5cwsOI` (Club Biad on staging).
- Still open from check 5: Google Pay on a real Android phone.

## Check 4: the provider's notices reach staging. PASSED (12-18)

- Payment intent `pi_3UlRzLH6CXJeKV2v1FnAw6Cl`.
- Events `evt_3UlRzLH6CXJeKV2v1mAlH1dX` and `evt_3UlRzLH6CXJeKV2v1BFLgoAT` (request `req_3wl03Gkbp9vO03`). Both were delivered to the staging webhook `we_1Ujg8oH6CXk2cWJdrcvLvCSL` and accepted.
- These results are also posted on #117 and #1021.

## Check 7: a share paid by several phones, a line refunded, a share let go. PASSED, with two observations

### 7a. Five phones pay one bill of €32.50

Payment `py_6D4wG70RajvmJRj3aQGADD`. Every intent is `livemode: false` with manual capture, and each was captured for exactly its own part.

| Hold | Part | Card | Payment intent | Charge | Request |
|---|---|---|---|---|---|
| `ph_5FWDib3ZpJARF0FGCFQqM9` | €0.50 | 4242 | `pi_3UoNZ9H6CXJeKV2v1MECM4md` | `ch_3UoNZ9H6CXJeKV2v155P1IXF` | `req_xQ3fqN3wy59Zj9` |
| `ph_7A6UNcoBY0IdOnlHLuIw69` | €10.00 | 3184 (3DS) | `pi_3UoNaKH6CXJeKV2v0qvbgEdc` | `ch_3UoNaKH6CXJeKV2v0DbrJbJJ` | `req_JidFORATJ6SIUp` |
| `ph_3UBQpGvXmH30QFC5Mf8Y0V` | €12.00 | 4242 | `pi_3UoNcIH6CXJeKV2v0owvjdEb` | `ch_3UoNcIH6CXJeKV2v03mj9sFS` | `req_AZMlO0VC9mvX65` |
| `ph_0rfDqTRuC1fVkL9dGZ9sjB` | €9.00 | 4242 | `pi_3UoNd8H6CXJeKV2v1gg9bEGV` | `ch_3UoNd8H6CXJeKV2v19OhOsOT` | `req_6cgWAuZ8Fw0NvL` |
| `ph_0jnrs10hfCOdUGxl7skZ4i` | €1.00 | 4242 | `pi_3UoNdlH6CXJeKV2v0U7m5363` | `ch_3UoNdlH6CXJeKV2v0Z9u6OgK` | `req_r60MFvcuGb4lrl` |

The bill closed with €32.50 paid.

### 7b. Staff refund one line (€10.50) across the five cards

`payment.refund_line` split the line into 0.16 + 0.32 + 2.90 + 3.23 + 3.89. The worker job sent 5 refunds, 0 failed, and read all 5 back.

| Refund | Stripe refund |
|---|---|
| `rf_4kQIZVkOpoT0beIXqMxAEP` | `re_3UoNZ9H6CXJeKV2v1gkq4Kb7` |
| `rf_6piyO0cbJzdjuFnzKLtDEm` | `re_3UoNdlH6CXJeKV2v0h7V0bBW` |
| `rf_14BnMQr41vHzhkQa2SMEsl` | `re_3UoNd8H6CXJeKV2v1gjDeKTQ` |
| `rf_38uyXwP6CKaIGXeYXU8oUM` | `re_3UoNaKH6CXJeKV2v0SEEsO48` |
| `rf_3JvwOWS1ncZgFMbIYHa2AI` | `re_3UoNcIH6CXJeKV2v0ndyXTPz` |

- **Sending it again refunds nothing twice.** Replaying with the same idempotency keys returned the same `re_` ids. A second job run sent 0. A second staff tap was refused with `refund_already`. Stripe shows one refund on each intent.
- **The platform key cannot refund.** A refund tried with it was refused: `StripePermissionError more_permissions_required`, HTTP 403, `req_4Yt6xCSQXvY8TZ`. Only the restricted refund key can refund.

### 7c. Staff cancel a share that is still gathering

Payment `py_0dM6VZVg4eh1Hc8p3BhM87`, with two parts held:

- €5.00: `ph_22FZ4YBiGxQV6FhSqsMZr6`, `pi_3UoNotH6CXJeKV2v0T5QGXmS`, `req_e18FK6AVTy7Uwp`
- €6.00: `ph_074PZ34cCyRDrkFrInzP0i`, `pi_3UoNrEH6CXJeKV2v1i7DISIf`, `req_5MwgJShFoWCzq0`

What happened after `share.cancel`:

- The payment and both holds became `released`, with reason `cancelled`. Nothing was captured.
- Both intents are `canceled` at Stripe.
- The guest phone showed "Nothing was charged." with "Back to the bill".

### 7d. A share runs out of time (D160: 10 minutes)

Payment `py_0mb9ZotskN1mTTLeI2DHTq`. Its gathering ended at 13:53:36.514Z. Two parts were held:

- €7.00: `ph_2EoP6xnoLRR2xipmVRI2wU`, `pi_3UoNvBH6CXJeKV2v1aHmvwiE`, `req_N1OaxNNag0FWry`
- €4.00: `ph_7WI2lzcuFt0Twn8IGTHLRx`, `pi_3UoNwcH6CXJeKV2v18ivbNnf`, `req_C3RgfCutGMD32r`

What happened when time ran out:

- The worker let the holds go 0.7 s after the deadline, and both were settled within 2.7 s.
- The payment and both holds became `released`, with reason `expired`. Nothing was captured and nothing was refunded.
- Both intents are `canceled` at Stripe, with `amount_received` 0.

### Observations (no bug filed)

1. **A late end screen.** For more than two minutes after the release, the €4.00 phone still showed "Your part is ready. Waiting for the others." with "Time's up". At the same time, `/api/guest/state` already answered `share.state: released, reason: expired`. The phone did end on "Nothing was charged." on its own later. The shell's `shareScreen` maps exactly that answer to the end screen.
   - **Likely cause:** the browser pane was hidden during the run, and a browser slows a background page's timers, so the poll fired late.
   - **Not yet shown:** that a phone in front shows the end screen within one poll.
   - **To cover it:** a Playwright run of share expiry with the page in front, as a follow-up if Martin wants it.
2. **Wording, for Menu design:**
   - A share that ran out of time ends on the general "Nothing was charged.". A single payment that ran out says "Your time ran out. Nothing was charged.", which is D127's words.
   - While parts are only held, the share header reads "€11.00 of €32.50 paid", although nothing is charged yet.

## Check 5: a wallet on a real phone, on staging. PASSED for Apple Pay (12-21); Google Pay not tried

Martin paid for one item at Table 32 from their phone with Apple Pay. The guest screen showed the payment number and offered the receipt.

- Payment intent `pi_3Up6j1H6CX5cwsOI0kEbUN3y`: `livemode: false`, manual capture, `succeeded`, captured in full (`req_XBCBEuaTSkC4bN`).
- Charge `ch_3Up6j1H6CX5cwsOI0P97bXC5`: Stripe records the wallet as `apple_pay`. The hold was placed at 2026-12-21T13:34:16Z and its `capture_before` is 2026-12-28T13:34:16Z, exactly 7 days later (`req_Wqzb9uzKhO9BEo`).
- The domain `restro.leventdev.com` is registered on the connected account: enabled, with Apple Pay and Google Pay both `active` (`req_VKnqbYQXCTJSYs`).
- An earlier attempt, `pi_3Up6goH6CX5cwsOI0WqEx6fV`, got no card. Restro cancelled it two minutes later and nothing was charged (`req_1intkLo33in7Bz`).
- **Not covered:** nobody has paid with Google Pay on a phone.

## A line marked "Not served" is refunded on staging. PASSED (12-22), after three failures

This is check 7b's refund, run through the deployed web app and worker for a payment with one card.

| When (Sofia) | Payment intent | Result |
|---|---|---|
| 12-21 15:37 | `pi_3Up6j1H6CX5cwsOI0kEbUN3y` | failed, 0 refunds at Stripe |
| 12-21 15:52 | the same | failed, 0 refunds at Stripe (`req_niQWFFKmWNa0qk`) |
| 12-22 12:43 | `pi_3UpQVnH6CX5cwsOI1bbVuvu1` | failed, 0 refunds at Stripe (`req_lnH2FMWLCA1OPm`) |
| 12-22 14:12 | the same | **refunded in full**: `re_3UpQVnH6CX5cwsOI1WGE62c1`, `succeeded`, stamped with our refund row (`req_1XmeB2x45Vha6S`) |

- **Restro's Log at 14:12** showed the three steps in order: asked for by staff, sent to Stripe, confirmed by Stripe. The three failures each said the refund did not go through, and no money moved.
- **The cause was the setting, not the code.** The staging worker's `STRIPE_REFUND_KEY` was 106 characters long, as read inside the running worker (reported through the Guide session); the working key has 107. One character was lost in pasting. With the key pasted again and the worker redeployed, the same line on the same payment was refunded.
- **The key passed the worker's own checks at start,** because they look at its prefix and not at whether Stripe accepts it.
- **The key itself was proven apart from the app:** a separate sandbox payment on the same account, `pi_3UpQZMH6CX5cwsOI0OK8femn`, was refunded with it from a developer's PC (`re_3UpQZMH6CX5cwsOI0Mm5htei`, `req_vqygrCegNF0x6j`). It is no payment of Restro's.
- **What made it slow to find:** the worker logged only `access_lost`. Since #1197 the log also carries Stripe's error type, HTTP status, code and request id. `docs/runbooks/staging-coolify.md` §9 says how to read them.
- **A refund must be sent the same service night.** Restro refuses one after the night has ended (`refund_not_tonight`), so the 12-21 payment was not refunded and the last two tries needed a new one.
