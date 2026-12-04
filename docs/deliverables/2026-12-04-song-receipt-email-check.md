# Song request paid by card: is an emailed receipt enough? (independent check, 2026-12-04)

Not legal advice. The reviewer is not a lawyer. Each legal point is tagged **[LAW]** (the text says it plainly) or **[READING]** (an interpretation a lawyer should confirm).

## Short answer

**Not enough.** A song request paid by card in the app, by a guest inside the club, for a song played in the club, is a card sale in the venue's commercial object. The venue must register it with **its own fiscal receipt (фискален бон) or system receipt (системен бон)**: on paper, or electronic and emailed only where the venue's setup allows electronic receipts (listed sales software, ИАСУТД, ЕСФП, or an e-shop). Neither Stripe's receipt nor a Restro email can replace it. The web-shop exception (a non-fiscal "sales document") does not fit, because the song is delivered inside the venue's commercial object.

## 1. What the code does today (origin/staging at ba7865b7, read 2026-12-04)

- **No email is asked for a song request.** The song request and support flow has no email field: nothing in `packages/core/src/service/songs/`, `apps/web/src/server/songs/` or `apps/web/app/api/songs/` reads or stores an email (git grep, staging; the only hits are test fixtures with empty `guestEmails: []`, e.g. `packages/core/src/service/songs/reports.test.ts:546-565`). I found no branch among the 40 most recent that adds one.
- **No Stripe receipt is asked for.** The hold is created with no `receipt_email` and no Customer: `packages/payments/stripe/src/provider.ts:505-525` (comment at 505-507: "no customer and no receipt email (D125 3.7)"; `capture_method: 'manual'`, card only, 3-D Secure).
- **Stripe's own receipts are switched off by the venue.** Card payments wait on the owner's tick "I turned off {provider}'s emails to guests about successful payments" (`apps/web/messages/en.json:3638`; tick `receiptEmailsOff` in `apps/web/src/ordering/settings/paying-panel.tsx:56`; banner `pb_s_emails`, `en.json:2536`).
- **The card form collects no email.** `apps/web/src/connectors/stripe/card-form.ts:161` mounts the Payment Element with `wallets: { link: 'never' }` and no billing-detail options.
- **The song hold needs no email.** `apps/worker/src/jobs/payments.ts:325-330`: the song hold kit "needs no guest email, no POS and no platform gate".
- **Song requests never reach the POS**, so no fiscal receipt is issued for them by any code path. (Contrast: table payments close on the POS and the worker emails the POS's own receipt file, `apps/worker/src/jobs/payments.ts:2158-2243`; prepayments ask the POS to issue a receipt at capture, D175.)
- **Timing:** capture only via `songs.capture_hold`, after a play-mark and its undo window (`packages/core/src/service/songs/commands.ts:422-433`); an unplayed request is released, "never a refund" (`commands.ts:435-447`).

So: **today a guest who pays for a song gets no receipt of any kind**, neither emailed nor fiscal. The design described in the question (email asked at payment) is not in the code.

## 2. The law, point by point

Sources read 2026-12-04: ЗДДС consolidated on lex.bg (https://lex.bg/laws/ldoc/2135533201, last amendment shown ДВ бр. 69/2026); Наредба Н-18 consolidated on lex.bg (https://lex.bg/bg/laws/ldoc/2135540645, last amendment shown ДВ бр. 42/2025; a later amendment, if any, was not verified); ЗЗП on lex.bg (https://lex.bg/laws/ldoc/2135513678); NRA page on the alternative regime (https://nra.bg/wps/portal/nra/fiskalni-ustroystva-supto-i-e-magazini/page.turgovia-v-internet-i-e-magazini/page.lternativen-rejim-za-registrirane-i-otchitane-na-prodajbite); Stripe docs (https://docs.stripe.com/receipts, https://docs.stripe.com/api/charges/object).

### 2.1 The base rule: a fiscal or system receipt for every card sale in the venue

- **[LAW]** ЗДДС чл. 118, ал. 1: every person, VAT-registered or not, must register and report its sales in a commercial object by a fiscal receipt from a fiscal device or a system receipt from an ИАСУТД, "независимо от това дали е поискан друг данъчен документ". The recipient must take it and keep it until leaving the object.
- **[LAW]** Н-18 чл. 3, ал. 1 and чл. 25, ал. 1, т. 1: the receipt is due for every payment except cash paid into a payment account, credit transfer, direct debit, cash transfer or postal money order. A card payment is not on that list.
- **[LAW]** ЗДДС § 1, т. 41: a "търговски обект" is any place or premises from which goods or services are sold. The club is one; the song is a service sold and performed there.
- **[LAW]** ЗДДС чл. 118, ал. 3 (as amended by ДВ бр. 115/2025, in force 01.01.2026): fiscal and system receipts "са хартиени документи" registering a sale in a commercial object paid in cash, by card or other means. The same law moved the old ал. 3а (card-not-present) to **ал. 3б** and added a new ал. 3а (vending machines may show the receipt on a display only). I could not read the pre-2026 wording of ал. 3 from a primary source; the NRA-press summary I found (kik-info) only covers the vending change.
- **[READING]** The new "paper" wording of ал. 3 sits beside ал. 21, which still allows an electronic fiscal receipt for four kinds of seller. I read ал. 21 as the special rule that survives; a lawyer should confirm that ал. 3's new wording does not narrow it.

### 2.2 The card-not-present exception (ЗДДС чл. 118, ал. 3б; § 1, т. 96) does not fit

- **[LAW]** ал. 3б allows, instead of a fiscal receipt, an electronic sales document not issued by a fiscal device, **only for "неприсъствено плащане с кредитна или дебитна карта"**.
- **[LAW]** § 1, т. 96 defines that payment as one initiated over the internet through a virtual POS, without physically reading the card, without the simultaneous physical presence of seller and buyer, **"по продажби, при които предоставянето на стоките или услугите става на място, различно от търговския обект на търговеца"**. All conditions are cumulative.
- **[LAW]** The song is played in the club, i.e. in the venue's own commercial object. The last condition fails on the text, whatever one thinks of the others.
- **[READING]** "Without the simultaneous physical presence of seller and buyer" also probably fails: the guest is on the venue's premises with its staff. Apple Pay / Google Pay on the guest's phone is still not a physical card read by the seller's terminal, so the "virtual POS" condition is probably met. Neither point changes the outcome, since the place-of-delivery condition already fails.

### 2.3 The e-shop alternative regime (Н-18 чл. 3, ал. 17; чл. 52м-52у) does not fit

- **[LAW]** Н-18 чл. 3, ал. 17: a seller through an e-shop may register sales by a non-fiscal sales document **"когато е извършено неприсъствено плащане с кредитна или дебитна карта"**, if its software meets чл. 52с and it accepts card-not-present payments. Н-18 чл. 2, ал. 1 takes the definition of that payment from ЗДДС § 1, т. 96. So the same place-of-delivery condition applies, and fails.
- **[LAW]** ЗДДС § 1, т. 87: an "електронен магазин" sells by a **distance contract under ЗЗП чл. 45**. ЗЗП чл. 45: a distance contract is concluded "без едновременното физическо присъствие на търговеца и потребителя", using only means of distance communication.
- **[READING]** A guest ordering from inside the club, with the venue's staff present, is probably not a distance contract, so the song page is probably not an "e-shop" at all. (EU Directive 2011/83, recital 20, which ЗЗП implements, treats a contract negotiated on the trader's premises as not a distance one; I did not open the directive, so this is a pointer, not a reading.) Again, the outcome does not depend on it.
- **[LAW]** Even where the regime applies, it carries duties nobody has today: registering the e-shop with the NRA before selling (чл. 52м, ал. 1; чл. 52т, ал. 1, Appendix 33), declaring payment providers and accounts (чл. 52р), software rules (чл. 52с, Appendix 29), a monthly SAF-T-style audit file by the 15th (чл. 52т, ал. 2), and losing the regime on any lapse (чл. 52у).
- **[LAW]** Content of the чл. 52о document (ал. 1): (1) name, number and date, the number **10 digits, rising by 1 per sale, unique across the e-shop and the trader**; (2) the seller's name, ЕИК, seat and management address, email or phone; (3) a unique customer order number; (4) the financial transaction's reference number; (5) item name, **tax-group code**, quantity, value, unit price, total and payment method; (6) a **QR code per Appendix 18а** with the e-shop's NRA number, the sale's date and time, the transaction reference, the amount and the order number.
- **[LAW]** чл. 52о, ал. 5: the document is given electronically "при извършване на плащането с дебитна или кредитна карта/авторизацията на нареждането за плащане от виртуалния ПОС".

### 2.4 What the guest's email *can* do: carry the venue's electronic fiscal receipt

- **[LAW]** ЗДДС чл. 118, ал. 21: the fiscal/system receipt may be generated electronically and sent electronically, with no paper, by sellers who (1) sell through an e-shop, (2) use listed sales software (СУПТО, ал. 16) in the commercial object, (3) use an ИАСУТД, or (4) use an ЕСФП. ал. 22: on the customer's request it is issued on paper.
- **[LAW]** Н-18 чл. 3, ал. 18 (listed software) and ал. 19 (e-shop, ИАСУТД, ЕСФП): allowed if the seller has the customer data needed to deliver it (чл. 52з, ал. 17; чл. 25, ал. 13) and, under ал. 19, keeps the method, date, hour and minute it was delivered. Delivery: to the customer's email address, or in the customer's profile on a website or app (чл. 52з, ал. 17; чл. 25, ал. 13).
- **[LAW]** Н-18 чл. 26, ал. 8: the electronic receipt follows Appendix 1, section V and **carries every field of чл. 26, ал. 1** (the fiscal logo may be left out).
- **[READING]** So an email address is useful, but only as the address to which the **venue's own fiscal receipt**, issued by its fiscal device under its listed software or ИАСУТД, is sent. A venue with a plain fiscal device outside those four categories cannot go paperless at all.

### 2.5 When the guest gives no email

- **[LAW]** With no email (or other electronic channel), the condition of Н-18 чл. 3, ал. 18, т. 2 / ал. 19, т. 1 is not met, so the receipt must be a **paper** fiscal receipt, given to the guest "едновременно с получаване на плащането" (чл. 25, ал. 6). The same applies if the venue's setup does not qualify for electronic receipts, or if the guest asks for paper (ЗДДС чл. 118, ал. 22).
- **[READING]** In practice that means a paper receipt printed at the bar's fiscal device and handed to the guest (or offered at the bar/DJ booth) when the money is taken. The law does not say how a guest who is somewhere in a crowded club is reached; it only puts the duty on the venue.

## 3. Does Stripe's standard email receipt meet any Bulgarian document's content rules?

Stripe docs (read 2026-12-04) state only that receipts always show the legal business name, customer support address, support email and privacy-policy URL (https://docs.stripe.com/receipts#support-requirements); `receipt_number` is "the transaction number that appears on email receipts", null until a receipt is sent (https://docs.stripe.com/api/charges/object). I found no Stripe doc that lists every field of a standard receipt, so fields not named there are marked "not documented".

**Against the fiscal receipt (Н-18 чл. 26, ал. 1), the document that actually applies:** it fails on the face of it. Stripe cannot produce t. 10 (the "ФИСКАЛЕН БОН" text and logo; logo optional electronically), t. 11 (fiscal device and fiscal memory numbers), t. 14 (control number), t. 16 (QR code with the FM number) or t. 17 (unique sale number, УНП), and the receipt is not registered in any fiscal memory or sent to the NRA (чл. 25, ал. 9). **[LAW]**: only a fiscal device or ИАСУТД can issue a fiscal/system receipt (ЗДДС чл. 118, ал. 1 and 3).

**Against the чл. 52о sales document (if, contrary to §2.2-2.3, the regime applied):**

| чл. 52о, ал. 1 | Stripe receipt | Verdict |
|---|---|---|
| т. 1 name, number, date; 10-digit, +1 per sale, unique per trader | a receipt number exists; format and sequence not documented, and Stripe numbers per Stripe account, not per the trader's whole business | fails / not shown |
| т. 2 seller name, ЕИК, seat and address, email or phone | legal name, support address and email are shown; ЕИК not a documented field | partly; ЕИК missing |
| т. 3 unique customer order number | only if put in the description; not a documented field | not shown |
| т. 4 financial transaction reference | the receipt/transaction number may serve | possibly |
| т. 5 item, tax-group code, qty, value, unit price, total, payment method | a description and total; card brand/last 4 likely; no tax-group code documented | fails (tax-group code) |
| т. 6 QR code per Appendix 18а with the NRA e-shop number | none | fails |

Also chl. 52о, ал. 5 wants the document at payment/authorisation, while Stripe sends its receipt only "after the payment succeeds" (receipts doc), i.e. at capture for a manual-capture payment **[READING]**. And Stripe's receipts are switched off in our design anyway (§1).

**Conclusion:** Stripe's receipt meets neither document's rules. It is a payment confirmation. **[READING]** Restro's own email, if one is added, is also only a payment confirmation; Н-18 чл. 7а, ал. 3 **[LAW]** forbids any non-fiscal document given to customers from using the words "Фискален/Фискална/Фискално/Фискални", and чл. 7а, ал. 1 forbids a bill-like document resembling a fiscal receipt.

## 4. When is the document due: authorisation or capture? And a released request?

- **[LAW]** Н-18 чл. 25, ал. 6: the fiscal receipt "се издава при извършване на плащането", and the seller hands it over "едновременно с получаване на плащането".
- **[READING]** An authorisation (hold) only reserves funds; the venue receives nothing until capture. I read "the payment" as the capture: the receipt is due when the DJ's play-mark leads to capture. This also matches the tax point (ЗДДС чл. 25, ал. 2: the service is supplied when it is performed, here the song played) and avoids issuing a receipt for a sale that may never happen. The contrary reading (authorisation = the guest's payment) exists because чл. 52о, ал. 5 names "авторизацията на нареждането за плащане" for the e-shop document; a lawyer should confirm which applies to a manual-capture card hold. Most fiscal practice I know of (hotel pre-authorisations) issues the receipt at the final charge, but I have no primary source for that, so it is not relied on.
- **[READING]** A released (unplayed) request needs **no document**: there is no sale and no payment. If a receipt had been issued at authorisation, the release would need a storno (Н-18 чл. 31), which is a further reason to issue at capture.
- **[READING]** Partial capture (if ever used): the receipt is for the captured amount.

## 5. What the venue would have to do (since the answer is "not enough")

1. **Issue its own fiscal (or system) receipt for every captured song payment**, at capture, through its fiscal device / sales software, with payment type "card". Not from Stripe, not from Restro.
2. **Paper by default**: hand it to the guest when the money is taken. The guest is in the club; the venue decides how (bar, DJ booth, a runner).
3. **Electronic and emailed only if** the venue qualifies under ЗДДС чл. 118, ал. 21 (listed СУПТО, ИАСУТД, ЕСФП) **and** its software can generate the electronic receipt; then Restro's email field can carry the venue's own receipt file to the guest, with the method and minute of delivery kept (Н-18 чл. 3, ал. 19, т. 2). Paper on the guest's request.
4. **No email given → paper.**
5. **Nothing for a released request.**
6. **For Restro:** song requests today never touch the POS, so the system offers the venue no way to do 1-3. Either (a) Restro asks the venue's POS to issue the receipt at capture, as D175 does for prepayments, with a till to-do as fallback, or (b) a till to-do for staff to ring the song up by hand at capture. Both mean the song feature does touch the POS after all, which is a product decision, not a legal one.
7. Penalty exposure if nothing is done **[LAW]**: ЗДДС чл. 185, ал. 1 (failure to issue a чл. 118 document); ЗДДС чл. 186 (sealing the object). Amounts not quoted here.

## 6. What needs a lawyer

1. Whether a card hold's **authorisation or its capture** is "the payment" for Н-18 чл. 25, ал. 6 (I say capture).
2. Whether ЗДДС чл. 118, ал. 3's new "paper documents" wording (ДВ бр. 115/2025) narrows the electronic receipt of ал. 21 (I say no).
3. Whether the venue's song page could ever count as an "e-shop" under § 1, т. 87 for the electronic-receipt route of Н-18 чл. 3, ал. 19 (I say probably not: not a distance contract). This matters only for a venue without listed software or an ИАСУТД.
4. The practical duty to hand a paper receipt to a guest who paid from a phone somewhere in the club (who, where, how quickly).

## 7. Comparison with the 12-03 research file

Sections 1-6 were written before opening `docs/research/2026-12-03-fiscal-rules-in-app-payments.md` (read afterwards with `git show origin/staging:...`). I spot-checked its citations that I had not read myself: Н-18 чл. 52з, ал. 3 ("софтуерът задължително управлява всички работещи фискални устройства в този обект") and ЗДДС чл. 25, ал. 7 (VAT due on an advance payment "при получаване на плащането") both match the lex.bg texts. I did not re-check ЗДДС чл. 66 (20%) or the NRA storno page and opinions it quotes.

**Where I agree**
1. Each capture needs the venue's fiscal receipt from its own device, at the capture (its Summary 4 and Q4; Н-18 чл. 3, ал. 1; чл. 25, ал. 1, т. 1 and ал. 6). Same conclusion.
2. The e-shop / card-not-present route is closed because the song is delivered in the club (§ 1, т. 96, last element). Same reading. I also agree it stays closed for a supporter who asks from outside the club, since the test is where the service is delivered.
3. Stripe's form meets the first elements of т. 96 (internet, virtual POS, no physical card read), Apple Pay and Google Pay included. Same reading, held a little more loosely here.
4. The only text tying a document to the authorisation is Н-18 чл. 52о, ал. 5, and it does not reach a fiscal device; the hold-or-capture timing is a lawyer question (its L36). Same.
5. A release needs no document. Same.
6. One receipt per capture when several supporters back one request ("за всяко плащане"). I did not cover supporters; I agree.
7. At a venue on listed software, the song sale must go through that software (ЗДДС чл. 118, ал. 18; Н-18 чл. 52з, ал. 3). I did not cover this; the text I checked supports it.
8. Handing a paper receipt to a guest somewhere in the club is the real difficulty (its L32). Same.
9. Restro's own emails stay bound by Н-18 чл. 7а, ал. 1 and 3. Same.

**Where I disagree or would add**
1. **The 2026 wording of ЗДДС чл. 118, ал. 3 is quoted only in part.** The file presents the card wording as the 01.01.2026 change ("Since 01.01.2026 the receipt is defined as registering a sale … с банкова кредитна или дебитна карта"). The same sentence now opens "Фискалният и системният бон са **хартиени** документи". For a question about an *emailed* receipt that is the most relevant word, and it is not mentioned. I also could not confirm from a primary source that the card wording is new rather than carried over. Suggest one lawyer question: does the new "paper" wording narrow the electronic receipt of ал. 21?
2. **The electronic receipt route is narrower in the file than in the texts.** Q4 says the electronic receipt "needs listed software and the guest's data for delivery (Н-18 чл. 3, ал. 18)". Since ДВ бр. 42/2025, Н-18 чл. 3, ал. 19 and чл. 25, ал. 13 also allow it for a venue using an **ИАСУТД or an ЕСФП** (and ЗДДС чл. 118, ал. 21, т. 3-4 already did). A venue on an ИАСУТД can therefore also email its receipt.
3. **The file does not weigh what an email at payment would change.** It assumes the supporter "leaves no email (D9)", which matches today's code. The design in Martin's question asks for one. With an email, a venue on listed software or an ИАСУТД could send its own electronic fiscal receipt at capture, which removes most of the hand-over problem of its L32. The email still never makes Stripe's or Restro's receipt enough. That is worth adding to #520's spec options (a) and (b).
4. **Option (b), "a till to-do at capture … shortly after"**, sits uneasily with "едновременно с получаване на плащането" (Н-18 чл. 25, ал. 6). The file asks the lawyer (L31), which is right; I would state plainly that the text does not allow a delay, so (b) is a fallback, not an equal option.
5. Minor: the file cites ЗДДС чл. 25, ал. 7 for "a hold is not money received". That paragraph sets when VAT becomes due on an advance payment; it supports the reading only by analogy. The receipt's own timing rule is Н-18 чл. 25, ал. 6.

No point in the 12-03 file contradicts this report's short answer.
