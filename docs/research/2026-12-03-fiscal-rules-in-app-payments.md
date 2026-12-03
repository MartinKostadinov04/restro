# Fiscal rules for in-app payments, prepayments and paid song requests: the December re-read
### Preparation for the lawyer (open items Q74, Q75; issue #8)

> **Not legal advice.** This file prepares questions for the lawyer and settles nothing. Every `[READING]` line is an interpretation, not a fact. The lawyer answers; where a point is only the venue's accountant's or the POS provider's to know, it is routed there.

*Researched 2026-12-03 against primary sources only. Issue #8 was first answered on 10-17 in `docs/deliverables/2026-10-17-fiscal-rules-in-app-payments.md` ("the 10-17 file", lawyer questions L1–L12), which extended Part 2 of `docs/research/2026-10-17-mypos-and-fiscal-receipts.md`. That pull request (#12) merged into a stage branch, so #8 stayed open. Since then the design moved: Stripe direct charges with manual capture (D125, D126), the payment table and its receipt (D122 §8), group payments (D160), the prepayment's receipt (D175, D181) and song requests that are held at the ask and captured on the play-mark (D163, D166, D170). This file re-reads the texts against that design. It cites the earlier work and repeats none of it.*

**Earlier research this file builds on** (all in `docs/deliverables/`):
- `2026-10-17-fiscal-rules-in-app-payments.md`: Q1–Q6 and L1–L12, read first.
- `2026-10-17-pos-integration-requirements.md`: what the POS must do per flow, and L13–L29.
- `2026-10-18-records-and-bill-closing.md`: record keeping, Н-18 чл. 52к.
- `2026-10-21-receipt-and-payment-law.md`: the electronic receipt, its five conditions, the payment type, and the 10-28 addendum on payment confirmations (чл. 7а).
- `2026-10-26-pilot-law-working-answers.md`: the pilot's working answers.
- `2026-11-24-split-by-amount-bulgaria.md`: group payments, part payments, F1–F9, and the 11-25 check of official sources.
- `2026-11-25-prepayment-online-receipt.md`: the prepayment's receipt, door A and door B, P1–P6 and M1–M5.

## How to read this document

- **[LAW]** the published text: a consolidated text on lex.bg (which republishes the State Gazette), quoted in Bulgarian with article, paragraph and point.
- **[NRA]** stated on a page of the National Revenue Agency (nra.bg).
- **[NRA, abstract]** an NRA opinion whose full text is behind a paywall; only the published abstract was read. It points the lawyer to a primary text and is never relied on alone.
- **[READING]** my interpretation. Not a fact.
- **[NOT FOUND]** the primary source is silent, or the page could not be reached.

Restro terms follow `GLOSSARY.md`: hold, release, capture, refund, prepayment (the ticket's "deposit"), song request, supporter, payment table, group payment, part payment. A **hold** is what the card networks call an authorisation; Stripe calls it a payment with manual capture.

**Versions read on 2026-12-03.** Each consolidated text was downloaded whole from lex.bg and searched as text.
- Наредба № Н-18 от 13.12.2006, https://lex.bg/bg/laws/ldoc/2135540645. The amendment list ends at "изм. и доп. ДВ. бр.42 от 23 Май 2025г.", the same as on 10-17 and 11-25.
- ЗДДС, https://lex.bg/laws/ldoc/2135533201. The list ends at "доп. ДВ. бр.69 от 31 Юли 2026г.", the same as on 11-25.
- ППЗДДС, https://lex.bg/bg/laws/ldoc/2135534826. Latest amendment in the text: ДВ бр. 54/2024.
- NRA pages "Документи за продажба" and "Сторно операции" (no dates on either; footer "© 2026"), and the abstracts of three NRA opinions listed under Sources.
- **No two versions disagree.** The texts read today match the quotes in the 10-17, 10-21 and 11-25 files wherever they overlap.
- **[NOT FOUND]** an amendment of Н-18 published in 2026. ЗДДС чл. 118, ал. 4, т. 10 ("редът и начинът за комуникацията между ФУ/ИАСУТД и информационни системи/софтуери, използвани от лицата", in force 01.01.2026) still has no implementing text in the ordinance. A Ministry of Finance file on a draft Н-18 amendment (`minfin.bg/upload/61343/Spravka+NID+Naredba+N-18.pdf`) refused an automated download (HTTP 403), so its date and content are unknown. L12 of the 10-17 file stays open.

---

## Summary

1. **Paying lines of an open table bill in the app** (D122 §8, D160): the primary texts support the ordinary fiscal receipt from the venue's device, issued by the POS at the close. ЗДДС чл. 118, ал. 3 names card payments among receipt payments. The receipt is due "за всяко плащане" (Н-18 чл. 25, ал. 1, т. 1) and may show several payment methods (чл. 26, ал. 1, т. 8). The open point is timing only: hold, then receipt, then capture seconds later. That is F2, F6 and F9 of the 11-24 file, unchanged.
2. **A prepayment taken before the night** (D175): the texts support a receipt at capture, registered in "ЧАСТИЧНИ ПЛАЩАНИЯ" and deducted on the final receipt (Н-18 чл. 26а). An NRA opinion of 28.04.2026 reaches the same answer for an online card deposit on a rental ([NRA, abstract]). Four points cut against a clean fit, and each is a lawyer question (L33, L34):
   - чл. 26а is an option ("се допуска"), not a duty;
   - its free text must name "конкретните стоки/услуги", which a table prepayment does not yet have;
   - it has no rule for a final payment that never comes (a no-show);
   - legally it is a part payment of the later sale, not a sale of its own.
3. **New for D181:** when the device runs under software, the final receipt must explain in "#" free text that the discount is due to a part payment (чл. 26а, ал. 2, second sentence). A close request that asks the POS for the advance discount has to make the POS print that line.
4. **Paid song requests have no receipt route.** Spec #520 writes to no POS "at any point". The texts point the other way:
   - each capture is a card payment for a service at the venue's trade site, so a fiscal receipt from the venue's device is due at the capture (ЗДДС чл. 118, ал. 1 and 3; Н-18 чл. 3, ал. 1; чл. 25, ал. 1, т. 1 and ал. 6);
   - at a venue on NRA-listed sales software, that software must manage every fiscal device, and the venue must use "само този софтуер" (ЗДДС чл. 118, ал. 18; Н-18 чл. 52з, ал. 3).

   A song request needs either D175's shape (a sale of its own, rung up at capture) or a till to-do. The VAT rate is 20% (ЗДДС чл. 66, ал. 1). A release needs no document [READING]. Lawyer questions L31, L32, L36.
5. **Refunds to a card may need no storno at all.** The NRA's own page says that when money is returned "по банков път (не в брой от търговския обект)", "за задължените лица не възниква задължение за издаване на сторно фискален/системен бон" ([NRA]). An NRA opinion on card refunds of cancelled hotel bookings says the same ([NRA, abstract]). barsy's help already held this (L20 of the pos-integration file). This is the first primary source for it.
   - It bears on D122 §8 (each refund row is a storno to-do), D148 (storno before refund) and D181 (storno on a discounted receipt).
   - The open part is whether a refund through the payment provider is "по банков път", and which document then corrects the turnover. Lawyer question L30.
6. **Restro's own obligations are unchanged.** Stripe direct charges keep the money off Restro (D125 3.4), so Н-18 чл. 29 does not reach it [READING]. The sales-software rules reach Restro only through a venue that chose listed software (10-17 file, Q5; L11, L21).

---

## Findings by question

### Q1. A card payment through the app inside the venue

The 10-17 file (Q1) and the 11-25 file (§1) set out the general rule, the alternative regime and every condition of it:
- registration of the online shop with the NRA under Н-18 чл. 52м and Прил. 33;
- the document's content under чл. 52о, ал. 1;
- accounts only in the venue's own name, чл. 52п;
- the software requirements and audit file, чл. 52с and Прил. 38;
- why the alternative regime does not reach a guest at the table (ЗДДС § 1, т. 87 and 96; ЗЗП чл. 45).

What the December re-read adds for Stripe's form embedded in Restro's page:

- **[LAW]** The definition of a card-not-present payment is cumulative. It is a payment "инициирана по интернет и осъществена чрез софтуерно идентифициране на кредитна или дебитна карта или друг картово базиран платежен инструмент от виртуално терминално устройство ПОС (Virtual POS Terminal) без физическо прочитане на картата и без едновременното физическо присъствие на продавача и купувача по продажби, при които предоставянето на стоките или услугите става на място, различно от търговския обект на търговеца". ЗДДС § 1, т. 96.
- **[READING]** Stripe's Payment Element meets the first three elements, Apple Pay and Google Pay included, since they are a "картово базиран платежен инструмент". A guest at the table fails the last two: staff and guest are present together, and the drink is served at the trade site. The embedding changes nothing in the 10-17 reading.
- **[LAW]** Since 01.01.2026 the receipt is defined as registering a sale "по която се плаща в брой, с чек, с ваучер, с банкова кредитна или дебитна карта или с други заместващи парите платежни средства". ЗДДС чл. 118, ал. 3, as amended by ДВ бр. 115/2025. A card payment is a receipt payment by the statute's own words.
- **[LAW]** In the alternative regime the document is handed over "при извършване на плащането с дебитна или кредитна карта/авторизацията на нареждането за плащане от виртуалния ПОС". Н-18 чл. 52о, ал. 5.
  - **[READING]** If the regime ever applied, its document would follow the hold, not the capture. A song request held for up to ninety minutes (D163), then released, would leave a document for a sale that never happened. The 10-17 file already advises against building for this regime; this is one more reason.
- **[NRA, abstract]** "При неприсъствено плащане с дебитна/кредитна карта по резервации хотелът по правило издава фискален бон." (NRA opinion on hotel online sales; number and date not shown.) The 11-25 file cites the same abstract; it is repeated here only as the pointer for L2 and P2.
- **[LAW]** The SUPTO rules reach the software only through the venue's choice. The venue "може да избере" listed software, and once it has, "е длъжно да ползва само този софтуер" (ЗДДС чл. 118, ал. 18). An ИАСУТД is outside ал. 18 (ал. 19). The consequences for Restro are in Q5.

### Q2. Who issues what when the POS prints the receipt and the app takes the money

Decided since 10-17: the receipt is the POS's ordinary one, read back by Restro (D122 §8). For a group payment it is one receipt with one card payment per guest (D160 §3). The 11-25 comment on #539 settles that no second receipt path exists for an open bill. Do the primary texts support that reading?

- **[LAW] Support.**
  - The receipt is due "за всяко плащане" (Н-18 чл. 25, ал. 1, т. 1), "при извършване на плащането", and is handed over "едновременно с получаване на плащането" (ал. 6).
  - It shows "обща сума за плащане и начин/и на плащане" (чл. 26, ал. 1, т. 8): several payment methods on one receipt are foreseen. The ordinance itself speaks of a "смесено плащане" (чл. 3, ал. 15, cited in the 11-24 file §6).
  - The issuer is "лицето по чл. 3", the venue (чл. 3, ал. 1).
  - **[READING]** An in-app payment on an open bill is an ordinary card sale at the trade site. The POS's ordinary receipt is the document, and no other document is foreseen beside it. The alternative document exists only "вместо" a receipt (чл. 3, ал. 17).
- **[READING] Where it is not settled.** Three points, none of them new:
  - **Timing.** The hold comes before the receipt and the capture after it (D122 §8, steps 2–4). Н-18 defines no "плащане" ([NOT FOUND] in § 1 of the additional provisions), and has no rule on holds (11-24 file §6). That is F2, F6 and F9.
  - **Several tables.** A payment table holding several tables' lines (D160 §2) is still one sale with one receipt. The texts know trade sites and sales, not tables.
  - **Model (b), part payment** (D160 §3, parked), is the чл. 26а route. It stays with F7, S11–S13.
- **[LAW] A receipt whose capture then fails** (D160 2.9). A storno for operator error is allowed with insufficient cash, "включително по отношение начина на плащане" (Н-18 чл. 31, ал. 3). It is made "до 7-о число на месеца, следващ месеца, в който е допусната грешката" (ал. 4, first sentence). D160 cites this deadline correctly.
  - **[READING]** Whether a capture that failed after a card receipt is an "операторска грешка" is not written anywhere (L35, which sharpens F4).
- **[LAW] The link between the two.** The receipt has no field for the provider's reference (10-17 file, Q2). The УНП links the sale only under listed software. D122 §8's dispute record keeps the receipt number, the fiscal memory number and the provider's payment id side by side, and no text requires more.

### Q3. Prepayments for reservations

The 10-17 file (Q3) and the 11-25 file (§1, §3) cover VAT at receipt (ЗДДС чл. 25, ал. 7), the invoice rules (чл. 113), the closed e-shop route (§ 1, т. 96), the electronic receipt's two doors, the no-show (NRA opinion of 26.10.2026 on hotels; CJEU C-277/05 against C-250/14) and the refund. D175 (firm, Martin 11-28) and D181 (firm, 11-28) build on them. The question here is whether the texts support D175's "sale of its own" and D181's deduction.

- **[NRA, abstract] New.** The NRA opinion of 28.04.2026 is titled "Издаване на фискален бон при онлайн плащане на депозит с банкова карта чрез виртуален ПОС по Наредба № Н-18/2006 г. и ЗДДС". It concerns a 30% online deposit for reserved ski equipment. It treats the deposit as "авансово плащане по конкретна облагаема доставка" and states "при плащането с кредитна/дебитна карта възниква задължение за издаване на фискален бон". Like a table, the equipment is used at the trade site. **[READING]** This is the nearest NRA analogue found for a table prepayment, and it supports D175's receipt at capture. Only the abstract was read.
- **[LAW] Support for the part-payment form:**
  - "За продажби, за които лице по чл. 3 приема частични плащания, се допуска ФУ/ИАСУТД да се програмира така, че продажбите да се регистрират в департамент с обобщено наименование 'ЧАСТИЧНИ ПЛАЩАНИЯ', в който се регистрират всички получени суми по частични плащания." Н-18 чл. 26а, ал. 1, first sentence.
  - "При окончателното плащане се регистрират всички стоки и услуги, след което се извършва стойностна отстъпка, равна на размера на частично заплатената/заплатените сума/и." Чл. 26а, ал. 2, first sentence.
  - **[READING]** These texts support D175's receipt at capture and D181's discount on the final receipt.
- **[LAW] New: the line D181's close must carry.** "При работа с ИАСУТД, както и когато фискалното устройство работи под управление на софтуер, в свободен текст, ограден със знак '#', се пояснява, че в този случай отстъпката в стойността на стоките се дължи на частично плащане." Чл. 26а, ал. 2, second sentence.
  - **[READING]** Every POS that drives a fiscal device is "софтуер". A connector that declares `advanceDiscountOnClose` must therefore make the POS print that "#" line, not only the discount. That is a question for the POS provider, to add to M4.
- **[READING] Where the texts cut against a clean fit:**
  - **It is an option.** чл. 26а says "се допуска". A venue may register the prepayment another way. The accountant's P4 decides, as D175 already says.
  - **The free text names goods.** "Информацията за продажбите на конкретните стоки/услуги, за които се извършва частично плащане, следва да е отразена като свободен текст" (ал. 1, second sentence). A table prepayment is paid before anything is ordered. Whether "#Предплата резервация 05.12, маса 12, 6 души#" is enough is not written anywhere. Lawyer question L33.
  - **It is not a sale of its own.** In чл. 26а's terms the prepayment is a part payment of the later sale, and the final receipt registers "всички стоки и услуги". D175's "separate bill" describes how the POS takes the money (a bill with one department line, closed at once). That does not conflict with the text, as long as the night's final receipt carries the discount (ал. 2). **[NOT FOUND]** Any rule that the part payment and the final payment must be on the same POS bill, the same device or the same day.
  - **The no-show.** чл. 26а has no rule for a final payment that never comes. How the receipt in "ЧАСТИЧНИ ПЛАЩАНИЯ" is corrected when the prepayment is kept stays L6 and P5. **[NOT FOUND]** in the ordinance.
- **[LAW] The VAT timing is unchanged.** The tax is due "при получаване на плащането (за размера на плащането)" when an advance comes before the tax event (ЗДДС чл. 25, ал. 7).
  - **[READING]** A hold is not money received, so VAT falls at capture. For a prepayment D175 captures at Confirm, so hold and capture are near each other and L7 matters little there.
  - Where the venue confirms days after booking, the gap is long, and L36 asks the general form.

### Q4. Paid song requests

The shape now: the card is held at the ask; capture happens only after the DJ marks the song played; release on refusal, after ninety minutes, at the night's sweep, or on the guest's withdrawal (D163). Each supporter is his own payment against one request (D166). The request has no table and no bill (D170; GLOSSARY "Song request"). Spec #520 says that "no POS is written to at any point". The 10-17 file (Q4) and the 11-25 file (last section) answer the parts that still hold. New against this shape:

- **[LAW] It is the venue's service at the standard rate.**
  - "Доставка на услуга е всяко извършване на услуга." ЗДДС чл. 9, ал. 1.
  - "Стандартната ставка на данъка е 20 на сто…" ЗДДС чл. 66, ал. 1. The reduced 9% rate covers accommodation, books, and food and hygiene goods for babies (чл. 66а, т. 1–3), and nothing like this.
  - Whether a DJ who is a separate business changes the seller stays L8.
- **[LAW] Each capture needs a receipt from the venue's device.**
  - Every seller must register sales "във или от търговски обект" with a fiscal receipt, except for the transfer methods listed (Н-18 чл. 3, ал. 1). A card is not among them (ЗДДС чл. 118, ал. 3).
  - The receipt is due "за всяко плащане" (Н-18 чл. 25, ал. 1, т. 1), at the payment (ал. 6).
  - The song is played in the club, the venue's trade site (ЗДДС § 1, т. 41). **[READING]** So the e-shop route is closed for a song request too, as the 11-25 file found, including for a supporter who asks from outside the club.
- **[READING] So "no POS at any point" leaves the capture without a receipt.** The money lands on the venue's account for a sale its device never registered. The cross-review of 11-22 (`2026-11-22-song-requests-cross-review.md`, "The sale has no receipt route") flagged the same gap. The texts admit two shapes:
  - **(a) A sale of its own at capture**, as D175 does for a prepayment: open a bill with no table, one line for the song request, the card payment, the close with its receipt. These are the front-end actions D110 allows. It needs the same POS capability as D175 (M1). The fiscal device is reachable, since the club is open when a song plays.
  - **(b) A till to-do at capture** for staff to ring the sale up, as D175's fallback does.
  - Which one is a spec question for #520, not for this file. Either way the moment is the capture (Н-18 чл. 25, ал. 6), not the night's end.
- **[LAW] At a venue on listed software there is no third way.** "Софтуерът задължително управлява всички работещи фискални устройства в този обект" (Н-18 чл. 52з, ал. 3), and the venue must use "само този софтуер" (ЗДДС чл. 118, ал. 18).
  - **[READING]** A song-request sale must enter that software, through its API or as an Annex 42 import (чл. 52з, ал. 10). A receipt from a second, unmanaged device is not allowed there. Lawyer question L31.
- **[READING] Several supporters on one request mean one receipt per capture** (чл. 25, ал. 1, т. 1: "за всяко плащане"). Each capture is a separate payment by a separate guest. Unlike a group payment (D160), they do not settle one bill together.
- **[LAW] Handing the receipt over is the hard part.** The receipt is handed over "едновременно с получаване на плащането" (Н-18 чл. 25, ал. 6), and the guest "е длъжен да получи" it and keep it until he leaves (ЗДДС чл. 118, ал. 1).
  - **[READING]** A supporter is somewhere in the club when his song plays, up to ninety minutes after he asked, and leaves no email (D9). Paper printed at the bar may never reach him.
  - The electronic receipt needs listed software and the guest's data for delivery (Н-18 чл. 3, ал. 18; 10-21 file §1). Door B needs a distance contract, which a guest in the club does not make (11-25 file).
  - This is Q80, now with the article it hinges on (L32).
- **[READING] Hold and release.** A hold is not money received (ЗДДС чл. 25, ал. 7), and a release takes nothing, so no receipt, storno or VAT arises (L7, the lawyer's to confirm).
  - The span matters more here than for a bill: up to ninety minutes between hold and capture, against seconds at the table. If the hold were "the payment" (F9), a receipt would be due at the ask, and every release would need a correction.
  - **[LAW]** The only text that ties a document to the card's authorisation is the e-shop's (Н-18 чл. 52о, ал. 5), and it does not reach a fiscal device. Lawyer question L36.
- **[NOT FOUND]** Any NRA text on paid music requests (unchanged from 10-17).

### Q5. Restro's own obligations

Unchanged from the 10-17 file (Q5), the 10-18 records file and the 10-21 file §2. Re-checked against today's texts:

- **[LAW]** Н-18 чл. 29, ал. 1 applies when a seller "събира суми от името и за сметка на друго лице". **[READING]** Under D125 3.4 every payment is a direct charge on the venue's own Stripe account, and Restro's key cannot refund (D125 3.5; D148 adds one worker step that refunds on the venue's account). Restro collects nothing, so чл. 29 does not reach it.
- **[LAW]** The definition of sales software is unchanged (ЗДДС § 1, т. 84). So are the venue-side rules that bind Restro:
  - "само този софтуер" (чл. 118, ал. 18);
  - no "външни модули" without the producer's authorisation (Н-18 чл. 52з, ал. 5);
  - the import route (чл. 52з, ал. 10–11, Прил. 42);
  - keeping what linked software creates, with read and export access for the inspector (чл. 52к, ал. 3).

  These are L11, L21 and the 10-21 pilot file's question 10.
- **[LAW]** Restro's own documents to guests stay bound by Н-18 чл. 7а, ал. 1 and 3: no running-total document resembling a receipt, and no form of "фискален" (10-21 file, 10-28 addendum; L9, Q81).
- **[NOT FOUND]** The implementing text for ЗДДС чл. 118, ал. 4, т. 10 (versions above). It is the one pending change that could put duties on software like Restro (L12).

### Q6. Refunds, reversals and releases

- **[NRA] New.** The NRA page "Сторно операции" states: "В случай, че се възстановяват суми изцяло или частично по банков път (не в брой от търговския обект), то за задължените лица не възниква задължение за издаване на сторно фискален/системен бон от ФУ/ИАСУТД."
- **[NRA, abstract] New.** The opinion "Документиране на възстановени суми по картови плащания при анулиране на резервации по Наредба № Н-18/2006 г." (number and date not shown) applies this to card refunds of hotel bookings: "НАП приема, че не възниква задължение за издаване на сторно фискален бон по чл. 31, … тъй като не се връща сума в брой, а операцията се отразява само в счетоводната отчетност".
- **[LAW] The text these rest on is cash-shaped:**
  - a storno for a return or a reduced tax base is documented "в момента на възстановяване изцяло или частично в брой" (Н-18 чл. 31, ал. 4);
  - a storno is refused "при недостатъчна касова наличност" (ал. 3);
  - only an approved ИАСУТД is expressly allowed to storno a refund paid back "по кредитна/дебитна карта" (ал. 3а).
- **[READING]** Read together, a refund to the guest's card through the payment provider needs **no storno receipt**, and is recorded in the venue's accounts. Where an approved ИАСУТД is used, a storno is allowed (ал. 3а). This is the first primary source for what barsy's help already said (L20 of the pos-integration file). It reaches several decisions:
  - **D122 §8** makes every refund row its own storno to-do. Under this reading that to-do may be unnecessary, or optional, for card refunds.
  - **D148**'s open point is whether the storno must come before the refund. It becomes whether one is needed at all.
  - **D181**'s storno on a discounted receipt is the same question.
  - **D160 2.15**'s proportional refunds to each card are the same.
- **[READING] What stays open.** Whether a provider refund to a card is "по банков път" as the NRA page means it (its parenthesis contrasts it only with cash from the trade site), and which accounting document then lowers the turnover and VAT base of the original receipt. Both are lawyer questions (L30). Until the lawyer answers, the storno to-do is the cautious choice: a storno that was not needed is allowed (ал. 3а for an ИАСУТД; [NOT FOUND] for a fiscal device), while a missing one, if needed, is not.
- **[LAW] A refund of an invoiced sale** is a credit note within 5 days (ЗДДС чл. 115, ал. 1–2). A fiscal device may issue it only for a cash refund (Н-18 чл. 31, ал. 9); an ИАСУТД also for a card (ал. 9а). This is unchanged from 10-17.
- **[READING] A release** is not a refund (GLOSSARY "Release"; D163): nothing was received, so there is nothing to document. A Stripe cancellation of an uncaptured payment is a release, not a reversal of a registered payment. The 10-17 file's "reversal before settlement" (L10) now arises only for a refund made after capture.

---

## Payment type → document → who issues → when → source

| Payment type (today's design) | Document | Who issues | When | Source |
|---|---|---|---|---|
| App payment of lines on an open table bill, through a payment table (D122 §8): whole bill, chosen lines, a linked group (D160 §2) | Fiscal receipt from the POS's normal close, payment type card; paper, electronic only under D122 §8's five conditions | Venue, its fiscal device through its POS | At the close; capture seconds later | Н-18 чл. 25, ал. 1, т. 1, ал. 6; чл. 26, ал. 1, т. 8; ЗДДС чл. 118, ал. 3 [READING on timing: F2, F6, F9] |
| Group payment, model (a) (D160 §3) | One fiscal receipt, one card payment per guest | Venue, as above | At the one close; every hold captured after it | чл. 26, ал. 1, т. 8; чл. 3, ал. 15 [F1, F6] |
| Part payment, model (b) (D160, parked) | Receipt per part in "ЧАСТИЧНИ ПЛАЩАНИЯ"; final receipt with a value discount | Venue | At each part | чл. 26а [F7; S11–S13] |
| Capture fails after the receipt (D160 2.9) | Storno for operator error, the payment method included | Venue | By the 7th of the next month | чл. 31, ал. 3–4 [READING, L35] |
| Prepayment taken at Confirm (D175) | Fiscal receipt in "ЧАСТИЧНИ ПЛАЩАНИЯ", free text "#…#"; electronic where door A or B is open; till to-do as fallback | Venue, through its POS | At capture, even if the club is closed | чл. 25, ал. 6, 8; чл. 26а, ал. 1; ЗДДС чл. 25, ал. 7; NRA 28.04.2026 [abstract] [L33, P3] |
| Prepayment deducted at an app close (D181) | Final receipt: every line, then a value discount equal to the prepayment, and a "#" line saying it is due to a part payment | Venue, through its POS | At the close | чл. 26а, ал. 2 [M4 + the "#" line] |
| Prepayment kept after a no-show | Open: probably compensation outside VAT; the correcting document is not written anywhere | Venue | Open | NRA 26.10.2026 [abstract]; CJEU C-277/05 [L6, P5] |
| Prepayment refunded (D136, venue's dashboard) | No storno if a card refund counts as "по банков път"; otherwise a storno at the refund. Credit note if invoiced | Venue | At the refund | NRA "Сторно операции"; чл. 31, ал. 3–4, 3а; ЗДДС чл. 115 [L30] |
| Song request: hold at the ask (D163) | None | — | — | ЗДДС чл. 25, ал. 7 [READING, L7, L36] |
| Song request: released (refused, 90 minutes, sweep, withdrawn) | None | — | — | [READING] GLOSSARY "Release"; D163 |
| Song request: captured after the play-mark, per supporter (D163, D166) | Fiscal receipt per capture, VAT 20%. **No route exists today**: #520 writes no POS | Venue, its fiscal device (through its listed software where it chose one) | At capture | Н-18 чл. 3, ал. 1; чл. 25, ал. 1, т. 1, ал. 6; ЗДДС чл. 118, ал. 1, 3, 18; чл. 9, ал. 1; чл. 66, ал. 1; Н-18 чл. 52з, ал. 3 [L31, L32] |
| Song request refunded after capture (D148's route or the dashboard) | As "prepayment refunded" | Venue | At the refund | [L30] |
| Refund of any app payment to the card (D148, D160 2.15, D181) | As "prepayment refunded" | Venue | At the refund | [L30] |
| Restro's fee to the venue | Invoice; no fiscal receipt when paid by transfer | Restro | Within 5 days of the tax event | ЗДДС чл. 113, ал. 1, 4; Н-18 чл. 3, ал. 1 [L11(c)] |

---

## Questions for the lawyer / Въпроси към юриста

Each can be answered yes or no, or by naming the condition. They continue the numbering of the earlier files: L1–L12 (10-17 file), L13–L29 (pos-integration file), P1–P3 (11-25 file), F1–F9 (11-24 file). L30–L36 are new.

**L30.** (Н-18 чл. 31, ал. 1, 3, 3а и 4; страница на НАП „Сторно операции"; sharpens L10 and L20)
- BG: Страницата на НАП „Сторно операции" посочва, че при възстановяване на суми „по банков път (не в брой от търговския обект)" не възниква задължение за сторно бон. Връщане на сума по картата на госта чрез доставчика на платежни услуги (Stripe), по сметка на заведението, такова възстановяване „по банков път" ли е? Ако да, с какъв документ се коригират оборотът и данъчната основа по първоначалния фискален бон, и допустим ли е все пак сторно бон от ФУ (не ИАСУТД)?
- EN: The NRA's "Сторно операции" page says no storno receipt is due when money is returned "по банков път (не в брой от търговския обект)". Is a refund to the guest's card through the payment provider (Stripe), from the venue's account, such a return? If yes, which document corrects the turnover and tax base of the original fiscal receipt, and is a storno from a fiscal device (not an ИАСУТД) still allowed?

**L31.** (Н-18 чл. 3, ал. 1; чл. 25, ал. 1, т. 1 и ал. 6; чл. 52з, ал. 3 и 10; ЗДДС чл. 118, ал. 1, 3 и 18)
- BG: Платена заявка за песен се заплаща с карта по сметката на заведението чрез уеб приложение, без сметка в POS системата, и се усвоява (capture), когато песента е пусната. Длъжно ли е заведението да регистрира всяко усвояване с фискален бон от своето ФУ в момента на усвояването? Ако заведението е избрало СУПТО по списъка, трябва ли продажбата да мине през този софтуер (чрез API или импорт по приложение № 42)? Достатъчна ли е задача за персонала да маркира продажбата на касата малко след усвояването?
- EN: A paid song request is paid by card to the venue's account through a web app, with no bill in the POS, and captured when the song is played. Must the venue register each capture with a fiscal receipt from its device at the moment of capture? If the venue chose listed sales software, must the sale go through that software (by API or an Annex 42 import)? Is a task for staff to ring the sale up at the till shortly after the capture enough?

**L32.** (Н-18 чл. 25, ал. 6; ЗДДС чл. 118, ал. 1; sharpens Q80)
- BG: Гост без маса, без акаунт и без имейл е заявил песен; песента е пусната до 90 минути по-късно и тогава сумата се усвоява. Как заведението изпълнява задължението да предостави фискалния бон „едновременно с получаване на плащането": достатъчно ли е бонът да се отпечата на бара и да се държи на разположение на госта? Ако не, назовете условието.
- EN: A guest with no table, no account and no email asked for a song; it plays up to 90 minutes later, and the money is captured then. How does the venue meet the duty to hand over the fiscal receipt "at the time the payment is received": is it enough to print it at the bar and keep it for the guest? If not, name the condition.

**L33.** (Н-18 чл. 26а, ал. 1 и 2)
- BG: Предплата за резервация на маса се плаща, преди да е поръчано каквото и да е. Достатъчно ли е свободният текст в департамент „ЧАСТИЧНИ ПЛАЩАНИЯ" да описва резервацията (дата, маса, брой гости) вместо „конкретните стоки/услуги"? Допустимо ли е окончателното плащане с отстъпката по ал. 2 да се извърши по друга сметка в POS системата (маса за плащане) и в друг ден, отколкото предплатата?
- EN: A table prepayment is paid before anything is ordered. Is it enough for the free text in the "ЧАСТИЧНИ ПЛАЩАНИЯ" department to describe the reservation (date, table, party size) instead of "the specific goods/services"? May the final payment with the ал. 2 discount be made on a different POS bill (a payment table), and on a different day, from the prepayment?

**L34.** (ЗДДС чл. 25, ал. 7; становище на НАП от 28.04.2026 г.)
- BG: Прилага ли се становището на НАП от 28.04.2026 г. (онлайн депозит с карта за наем на ски оборудване като „авансово плащане по конкретна облагаема доставка") към предплата за маса, която се приспада от неизвестна към момента консумация? Ако не, какво е условието?
- EN: Does the NRA's opinion of 28.04.2026 (an online card deposit for ski-equipment rental as "an advance for a specific taxable supply") apply to a table prepayment counted against consumption not yet known? If not, what is the condition?

**L35.** (Н-18 чл. 31, ал. 3 и 4; sharpens F4)
- BG: POS системата приключва сметката с фискален бон с вид плащане карта, а усвояването на сумата по картата след това окончателно не успява. „Операторска грешка, включително по отношение начина на плащане" ли е това, със сторно до 7-о число на следващия месец? Ако не, с какъв документ се коригира бонът?
- EN: The POS closes the bill with a fiscal receipt of payment type card, and the capture of the card then fails for good. Is that "an operator error, including as to the payment method", with a storno by the 7th of the next month? If not, which document corrects the receipt?

**L36.** (Н-18 чл. 25, ал. 6; чл. 52о, ал. 5; ЗДДС чл. 25, ал. 7; sharpens L7 and F9)
- BG: Сума по карта се блокира (hold) в момента на заявката и се усвоява до 90 минути по-късно, само ако песента бъде пусната; иначе блокирането се освобождава. Плащането по чл. 25, ал. 6 извършва ли се при блокирането или при усвояването? Ако е при блокирането, какъв документ се издава при освобождаване на блокираната сума?
- EN: A card amount is held when the song is requested and captured up to 90 minutes later, only if the song is played; otherwise the hold is released. Is the payment under чл. 25, ал. 6 made at the hold or at the capture? If at the hold, which document is issued when the hold is released?

**Still open from the earlier files and not repeated here:**
- L1 (the provider clause of чл. 3, ал. 1);
- L2 (in-venue payment is not remote);
- L3 (an anonymous session as a "профил");
- L5 (pay by bank);
- L6 and P5 (the no-show);
- L7 (the hold; L36 sharpens it);
- L8 (the DJ as a separate seller);
- L9 (the bill screen as a document);
- L10 (storno to a card; L30 sharpens it);
- L11 and L21 (Restro and listed software);
- L12 (the т. 10 amendment);
- P1–P3 (the booking page as an online shop; timing);
- F1–F9 (group and part payments).

L4 is answered as far as the texts go by P2 and the 11-25 file.

---

## Sources

**Bulgarian law (consolidated texts, read 2026-12-03)**
- Н-18: https://lex.bg/bg/laws/ldoc/2135540645
  - чл. 3, ал. 1, 15, 17–19; чл. 25, ал. 1, 6–8, 13; чл. 26, ал. 1, т. 8; чл. 26а, ал. 1–4; чл. 29, ал. 1; чл. 31, ал. 1–4, 3а, 9, 9а;
  - чл. 52з, ал. 3, 5, 10, 11, 17; чл. 52к, ал. 3; чл. 52о, ал. 1, 5; чл. 52п; § 1 of the additional provisions.
- ЗДДС: https://lex.bg/laws/ldoc/2135533201
  - чл. 9, ал. 1; чл. 25, ал. 7; чл. 66, ал. 1; чл. 66а; чл. 113; чл. 115;
  - чл. 118, ал. 1, 1а, 3, 3б, 4 (т. 10), 18, 19, 21, 22; § 1, т. 41, 84, 87, 96.
- ППЗДДС: https://lex.bg/bg/laws/ldoc/2135534826

**NRA**
- Документи за продажба: https://nra.bg/wps/portal/nra/fiskalni-ustroystva-supto-i-e-magazini/dokumenti-zaprodajba-i-storno-operatsii/Dokumenti-za-prdajba
- Сторно операции: https://nra.bg/wps/portal/nra/fiskalni-ustroystva-supto-i-e-magazini/dokumenti-zaprodajba-i-storno-operatsii/Storno-operacii
- Opinion abstracts on kik-info.com (full texts paywalled; only the abstracts were read, and the site served only to find them):
  - online card deposit, 28.04.2026: https://kik-info.com/stanovishta-na-nap/dc0e36265797d616474d74c58e98032e
  - card refunds of cancelled bookings (no number or date shown): https://kik-info.com/stanovishta-na-nap/adcf7b43d67be573eb0786cdbc51f816
  - card payments through a virtual POS for hotel online bookings (no number or date shown; cited first in the 11-25 file): https://kik-info.com/stanovishta-na-nap/1bc407b0b7627baaeac910c471121aa1

**Not reached**
- Ministry of Finance, file on a draft Н-18 amendment: https://www.minfin.bg/upload/61343/Spravka+NID+Naredba+N-18.pdf (HTTP 403 to an automated request; no sign-in was attempted).

**Restro**
- Decisions: D9, D98, D110, D122 (§8), D125, D126, D136, D148, D160, D163, D166, D170, D175, D181.
- Issues: spec #520 (song requests), the comment of 11-25 on #539 (the receipt for a group payment), #585 (the prepayment receipt).
