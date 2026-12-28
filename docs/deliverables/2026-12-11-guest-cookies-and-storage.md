# What the guest pages keep on a guest's phone, for the venue's cookie notice (#430, 12-11)

Made by the Menu design lead (Opus), 12-11, for #430. It describes, and does not rule. It answers what Restro stores on a guest's phone and what a venue can paste into its own notice. It takes no position on which of these items need consent. That is an interpretation, so it goes to the lawyer list (#52, below).

**Read from:** `staging` at `c0c42b65`; the code paths are named per row. The vendors' rows come from their public pages, read 12-11, with the address beside each fact.

## Correction to the ticket

#430 says the notice duty comes from the Bulgarian Electronic Communications Act. D119 corrected that on 10-20. The rule on storing or reading anything on a visitor's phone is ePrivacy Art. 5(3), which in Bulgaria is **Art. 4а of the Electronic Commerce Act (ЗЕТ)**. The consumer protection commission (КЗП) enforces it. The duty to inform sits with whoever runs the page the guest visits, so the notice is the venue's. Restro's part is to tell the venue accurately what is stored (#430's own reading, unchanged).

## Everything Restro's guest pages keep on the phone

Opening the menu from a table's QR code keeps that table's code in the tab. Every other item appears only after the guest does the thing in "Set when". No item holds a name, a phone number or any identifier of the person. The one exception is the receipt address, which the guest types themselves; it stays on their own phone.

| Name | Kind | Set when | What it holds | How long | Code |
|---|---|---|---|---|---|
| `restro_lang_<venue id>` | cookie, guest pages (`/m`) only | the guest picks a language | a language code (`bg`, `en`) | 180 days | `apps/web/src/guest/context.ts` |
| `restro_songs_<venue id>` | cookie, HttpOnly, sent only to `/api/songs` | the song page is read while requests are open, before anything is asked; each ask, join or greeting sends it again for another 36 hours | 256 random bits. The server keeps only their SHA-256, to know which requests are this guest's | 36 hours | `apps/web/src/server/songs/guest-session.ts` |
| `rm-layout:<venue>` | sessionStorage (this tab only) | the guest switches the menu's layout | the layout's name | until the tab closes | `packages/faces/editorial-market/src/use-layout.ts` |
| `restro.table.<venue id>` | sessionStorage | the page was opened from a table's QR code | the table's code (the one printed on the table) | until the tab closes | `apps/web/src/guest/context.ts` |
| `restro.locationPass` | sessionStorage | the location check passed | a short-lived pass the server issued. No coordinates | until the tab closes | `apps/web/src/guest/services-client.ts` |
| `restro.locationConsent:<venue name>` | localStorage | the guest answers the location screen (Allow or Not now) | the answer, the consent text's version, the service day's end | until the service day ends* | same |
| `restro.payHandle.<table code>` | localStorage | the guest starts paying | a random payment handle (128 bits). The server keeps only its hash | until the service day ends* (6 hours where the day has no end) | same |
| `restro.shareHandle.<table code>` | localStorage | the guest takes a share of a bill | a random handle for that share | same as above* | same |
| `restro.payRecent.<table code>` | localStorage | a payment from this phone went through | the payment's id, amount and time | with the handle* | same |
| `restro.payEmail.<table code>` | localStorage | the guest asks for the receipt by email | the address they typed. The server erases its own copy at the bill's close; this copy only words the Paid screen | with the handle* | same |
| `restro.songs.payment.<venue id>` | sessionStorage | a song request or greeting waits for its card hold | the request's id and a random payment handle | until the tab closes | `apps/web/src/songs/guest/use-songs.ts` |
| `restro.booking.prepayment.<venue id>` | sessionStorage | a booking asks for a prepayment | a random payment handle, and whether the booking is confirmed | until the tab closes | `apps/web/src/guest/booking-page.tsx` |
| `restro.payReturned`, `restro.songs.payment.returned.<venue id>`, `restro.booking.prepayment.returned.<venue id>` | sessionStorage | the card form sends the guest to their bank and back (3-D Secure) | a flag | until the tab closes | the three files above |

\* **How the local-storage items end.** A browser never expires local storage by itself. Each value carries its own end time, and the page deletes it the next time it reads it. That happens on the guest's next visit to that venue's page, or sooner when a payment is final or unknown. An item whose day has ended therefore stays inert on the phone until then. The venue's notice should say "until the end of the night, and deleted on your next visit" rather than promise it is gone at closing.

The booking pages (`/book`) set no cookie: the language cookie's path is `/m`, which they are not under. They keep only the prepayment rows above, in the tab.

### Other companies' scripts, and only on these steps

| Whose | Where it runs | What it keeps | Source |
|---|---|---|---|
| **Stripe** (card form, `js.stripe.com`) | only where a card is asked for: paying the bill, a song request's hold, a booking's prepayment. Its library is not loaded before that step | Stripe names no cookie for its fraud signals. They are sent to `m.stripe.com` by periodic requests. Stripe classes fraud prevention as essential, and says the data "is never used for advertising". Our code leaves those signals on, and D145 turns Link off, so Link's own storage item does not apply | stripe.com/legal/cookies-policy; docs.stripe.com/disputes/prevention/advanced-fraud-detection; stripe.com/cookie-settings |
| **Cloudflare Turnstile** (`challenges.cloudflare.com`) | only at these steps: an order sent onto the bill, the start of paying the table's bill (Send and Pay, `apps/web/src/server/guest-api.ts`), a booking request, a booking's cancel. Invisible unless Cloudflare doubts the visitor. Corrected 12-11 (#812): this row first left out Pay | Cloudflare names no cookie for a widget with pre-clearance off, which is our setting (D119). It processes the IP address, TLS fingerprint and browser header, and calls these signals "strictly necessary" for detecting bots | developers.cloudflare.com/turnstile/concepts/pre-clearance-support/; cloudflare.com/turnstile-privacy-policy/ |

Stripe's own policy says a merchant's visitors should be told about Stripe cookies on the merchant's site. That is the venue's notice again.

## The text a venue pastes

**English**

> **Restro (the menu, ordering and paying on your phone).** The page keeps on your phone only what the thing you use needs: your language choice (a cookie, 180 days, this venue's menu only); for song requests, a random code that tells the DJ's queue which requests are yours (a cookie, 36 hours); your table's code, the menu's layout, a pass from the location check, and a random payment code while a card payment, a song's hold or a booking's prepayment is under way (until you close the tab); and while you pay the bill, a random payment code, your answer to the location check, and the email address you gave for your receipt, if you did (until the end of the night, and deleted on your next visit). None of these identifies you, and none is used for advertising. Wherever you pay by card, our payment provider Stripe runs its card form and its fraud checks. When you send an order, start paying the bill or send a booking, Cloudflare Turnstile checks that you are not a robot. Each follows its own privacy policy.

**Български**

> **Restro (менюто, поръчките и плащането от телефона).** Страницата пази на телефона ви само необходимото за това, което използвате: избрания от вас език (бисквитка, 180 дни, само за менюто на това заведение); за музикални заявки — случаен код, по който опашката на диджея знае кои заявки са ваши (бисквитка, 36 часа); кода на масата, изгледа на менюто, пропуск от проверката на местоположението и случаен код на плащането, докато тече плащане с карта, задържане за песен или предплата за резервация (докато затворите раздела); а докато плащате сметката — случаен код на плащането, отговора ви за проверката на местоположението и имейл адреса за касовата бележка, ако сте дали такъв (до края на вечерта, и се изтриват при следващото ви посещение). Нито едно от тях не ви идентифицира и не се използва за реклама. Където плащате с карта, формата и проверките срещу измами са на доставчика ни на плащания Stripe. Когато изпращате поръчка, започвате плащане на сметката или изпращате резервация, Cloudflare Turnstile проверява, че не сте робот. Всеки от тях следва собствената си политика за поверителност.

The venue lists these items beside its own. Whether each item needs the guest's consent is the venue's call, on the lawyer's reading below. This text describes and does not claim an exemption.

## For the lawyer (recorded on #52)

One interpretation question, per the 11-18 rule that plain rules are researched and interpretation goes to the lawyer:

- **Which of the items above fall within the exemption of чл. 4а, ал. 2 ЗЕТ** ("strictly necessary" for a service the guest asked for)?
  - The 180-day language cookie is the one in doubt. WP29 Opinion 04/2012 treats a cookie that remembers a display choice the user made as exempt. The question is whether Bulgarian practice reads 180 days as within it.
  - The song session cookie exists from the guest opening the song page while requests are open. The payment handles and the tab-only items exist only after the guest asks for that service.
  - The location check already runs on consent (D119), so it is not part of the question.

If the language cookie falls outside the exemption, the build change is small: shorten it to the session, or drop it and keep the choice in the tab. It needs no consent banner. Nothing waits on the answer (Martin 12-11: law never blocks building).
