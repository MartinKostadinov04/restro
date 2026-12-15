# T31: the guest privacy notice, the guest terms, the DPIA, the records of processing and the venue agreement clauses (draft 0.1, 12-11)

Made by: builder agent (Sonnet) for [#812](https://github.com/MartinKostadinov04/restro/issues/812), 12-11, for the Menu design lead and Martin. Everything here is a draft for Martin to review (D114). **Not legal advice**: it is research and drafting for Martin, and the lawyer is asked only to interpret.

**Martin's rule, 12-11: law never blocks building.** So every point that needs a lawyer's interpretation is written into the draft as it stands, marked, and collected in section 8. Nothing waits on it.

**Marks used in every draft below.**
- **[MARTIN: …]**: a fact nobody has given us (Restro's legal entity, its address, a contact). Visible placeholders: never invented.
- **[LAWYER: …]**: an interpretation, not a plain rule. Plain rules were researched by agents (`2026-10-20-location-check-law-deep-research.md`, `2026-10-26-pilot-law-working-answers.md`, `2026-10-28-law-research-consumer-privacy.md`).
- **[UNKNOWN: …]**: a period or fact that the decisions and the code do not state. Never guessed.

**Sources, as the drafts use them.** Decisions D111 (what Restro keeps), D118 and D119 (the location check and its paperwork), D121 (the guest session and the location pass), D122 §4, §8 and §9 (the check, paying, service data and retention), D127 (the pay screen's checklist), D136 (booking and prepayment), D140 and D144 (guest records, what expires), D142 (usage counts), D163, D165, D189, D203 (song holds, greetings), D182 (the music provider's terms), D83 (purge), and the code's own purge job (`apps/worker/src/jobs/purge.ts`) and tables (`packages/db/src/schema.ts`). Research: the three files above and the 10-21 file. What the pages keep on a phone is [`2026-12-11-guest-cookies-and-storage.md`](2026-12-11-guest-cookies-and-storage.md) (PR #1123, branch `md/430-guest-cookie-notice`, not on `staging` yet): it is linked here and not restated, except for the four lines the notice carries.

## 0. What is in this file, and where the drafts are built

| Draft | Here | Built as |
|---|---|---|
| The guest privacy notice (Restro's), Bulgarian and English | section 1 | `/legal/privacy` (`?lang=en`) |
| The guest terms, Bulgarian and English | section 2 | `/legal/terms` (`?lang=en`) |
| A short DPIA | section 3 | file only |
| Restro's records of processing (Art. 30), and a template entry for a venue | section 4 | file only |
| The venue agreement clauses: Art. 26 annex, Art. 28 terms, the dated sub-processor annex | section 5 | file only |

The two pages are public, need no sign-in, read no database and no published file, and show their version and date at the top. The texts in sections 1 and 2 are the exact texts the pages draw (`apps/web/src/legal/privacy.ts`, `terms.ts`); a test fails if the two drift apart. While any section carries an open point, the page says in a banner that it is a draft.

## 1. The guest privacy notice (Restro's)

The research settled that **Restro gives the notice**, because Restro's page collects the data: `2026-10-20-location-check-law-deep-research.md`, section 5 ("Notice") and "What D118's design should change", item 5. The venue gives its own notice for what it controls; the screens link both.

### 1.1 Every item the research and D119 list, and where it is in the text

| Item | Where in the notice |
|---|---|
| Each party and its role: the venue controls orders and paying; Restro processes for the venue | "Who is responsible" |
| The location check is joint control (GDPR Art. 26): the essence of the arrangement and a contact point | "Who is responsible", third bullet |
| Consent as the basis; the check; nothing stored of the location | "The location check" |
| How to stop, and the alternatives | "The location check", last bullet |
| Turnstile and Cloudflare's two roles, the signals, US processing | "The check that you are not a robot" |
| The payment provider, as its own controller of card data | "Who is responsible", last bullet; "Payments" |
| Complaints to КЗЛД | "Your rights and how to use them" |
| Orders and order notes, with their periods (31 days for notes) | "Orders and order notes" |
| Payments, the emailed receipt address | "Payments" |
| Song requests and greetings | "Song requests and greetings" |
| Bookings | "Bookings" |
| What the pages keep on the phone | "What the pages keep on your phone" (the venue's cookie notice lists each item) |
| Usage counts | "Counts of how the pages are used" |
| Recipients and transfers | "Who receives your data" |
| Retention for each kind of data | in each section, and 1.2 below |
| Rights, withdrawal of consent, no automated decision | "Your rights and how to use them" |

### 1.2 Retention, with its source

Only what the decisions and the code state. An unknown is **[UNKNOWN]**.

| Data | Period | Source |
|---|---|---|
| The location | not stored: compared in memory and dropped; never in a log or an error report | D118, D121; `GLOSSARY.md` "Location check" |
| That a check passed, with the consent text's version (on the sent order) | as long as the sent order: 18 months from its service day | D119, D121 |
| The location pass | on the guest's phone, 2 hours by default (30 minutes to 6 hours), ends with the sitting, never past the service day; Restro keeps no copy | D121, D122 §4 |
| The unsent order of a table | erased at 31 days after its service day | `purge.ts`, `table_orders`; D122 §9 |
| Order notes (`sent_order_notes`) | 31 days after the service day | `purge.ts` (`service_date < night`); #55; #812 |
| Sent orders and sittings | 18 months from the service day; then only the night's totals | D111, D122 §9; `service-day-close.ts` |
| The Log, class `night` (orders and their states, pauses, alerts) | 31 days | D122 §9; `log.ts` (`NIGHT_RETENTION_DAYS`) |
| The Log, class `record` (payments, guard and permission changes) | 18 months | D122 §7 and §9; `log.ts` (`RECORD_RETENTION_MONTHS`) |
| Waiter calls and alerts | 31 days (an unanswered money alert is kept to the 18-month cutoff) | `purge.ts` |
| A payment: lines, tip, steps, provider reference, receipt number, dispute evidence | 18 months from the service day; while a dispute is open and 6 months after it closes | D111, D122 §8, D127 4.2 |
| A receipt email given on the pay screen | until the payment closes, then erased; never in a log | D127 (Martin 10-29) |
| A song payment's email | cleared at the capture or the release; the provider keeps it on the payment | D189 8a, 8b |
| Song requests: the song, the optional name, the greeting words, the cookie's hash | 18 months from the night | `purge.ts` (`song_requests`, #521) |
| The song cookie | 36 hours | cookies deliverable |
| A booking, a guest record, a private note | kept while the venue uses Restro; "nothing is wiped on a timer"; a guest's record is erased on request and their past reservations keep only the party and the table. **[UNKNOWN: a fixed period]** | D140, D144 |
| A prepayment | as a payment: 18 months from the service day | D136, D127 |
| Usage counts (`guest_events`) | 18 months; they hold no personal data | D142, D144 |
| A provider notice (the notice inbox) | 18 months from receipt; it holds no guest data | `data-architecture.md` |
| The per-phone random value of the request limits; a table's reading | in memory, minutes | D122 §4; `GLOSSARY.md` "Reading" |
| Backups of the database | dumps older than 30 days are removed; an erased row can stay in one until then | `stack.md` (`db-backup`) |
| A deleted venue | restorable 30 days, then purged; payment records wait for their 18 months | D83; `purge.ts` |
| Error reports, the web host's and Cloudflare's own request logs, the email service's copies of booking emails | **[UNKNOWN]**: not stated; Sentry is chosen with personal data off, and not wired yet (`stack.md`) | D122 §9 asks "whether Railway logs headers" before the pilot |

### 1.3 What the pages keep on the phone

Written up in [`2026-12-11-guest-cookies-and-storage.md`](2026-12-11-guest-cookies-and-storage.md) (cookies, session and local storage, and the two outside scripts). The notice carries four lines of it and tells the guest that the venue's own cookie notice lists every item. Which of those items need consent is the lawyer's reading, recorded there and in section 8.

### 1.4 The text, in English

**Privacy notice** · Version 0.1 · Date 11 December 2026

This is Restro’s notice. Restro runs the menu, ordering, paying, song-request and booking pages you opened at a venue. The venue has its own notice for what it does with your orders and payments: the screen that brought you here links to it.

**1. Who is responsible**

Several parties handle your data, and each has its own part.

- The venue you are at decides what is ordered and paid and why. It is the controller of your orders, your bill, your payments and your bookings. Its legal name, company number (ЕИК) and address are behind “About the venue” on the pay screen.
- Restro processes those orders, payments and bookings for the venue, on the venue’s instructions. Restro: [MARTIN: Restro’s legal name, seat, address and company number (ЕИК)].
- For the location check, the venue and Restro decide together and are joint controllers (GDPR Art. 26). The venue switches the check on and sets its spot and radius. Restro designed the check and runs it. Each answers for its own part, and you can use your rights against either. Restro is the one contact for it: [MARTIN: Restro’s privacy contact email].
- Restro alone is the controller of the limits and alerts that protect the service from abuse, such as how often a phone tried to send an order.
- {provider} is the payment provider. It takes your card details itself and decides for itself what it keeps for fraud checks and the law. Restro never sees your card number.

**2. What the pages keep on your phone**

The pages keep on your phone only what the thing you use needs. None of it identifies you, and none of it is used for advertising.

- Your language choice: a cookie for that venue’s menu, 180 days.
- For song requests, a random code that tells the queue which requests are yours: a cookie, 36 hours. Restro keeps only a one-way hash of it.
- Your table’s code, the menu’s layout, a pass from the location check and a random payment code while a payment, a song’s hold or a booking’s prepayment is under way: until you close the tab.
- While you pay the bill: a random payment code, your answer to the location check and the email address you gave for a receipt, if you gave one. They end with the night and are deleted on your next visit.

The venue’s own cookie notice lists every item with its name and its lifetime.

**3. The location check**

Before you add to your table’s bill or send an order onto it, the venue and Restro check that your phone is in the venue, so nobody outside can order onto your table’s bill.

- Your consent is the basis: the Allow button on the screen (GDPR Art. 6(1)(a); the Electronic Commerce Act, Art. 4а). Your phone asks again, because the screen’s consent is to the venue and Restro, and the phone’s own prompt names neither.
- Your phone sends its position with the request. The server compares it with the venue’s spot in memory and drops it at once. It is never stored, logged or sent to error reports.
- What is kept: that the check passed, and the version of the consent text, on the order record. No coordinates and no identifier of your phone. That record is kept as long as the order (see Orders).
- A pass from a passed check stays on your phone for 2 hours by default (the venue can set 30 minutes to 6 hours). It ends with your table’s sitting and never lasts past the night.
- You can say no, or stop at any time with “Stop location check” on the screen. Then you can still see the menu, pay first where the venue offers it, call a waiter or order from your waiter. Stopping does not undo what was already done.

**4. The check that you are not a robot**

When you send an order, start a payment or send a booking request, Cloudflare Turnstile checks that you are not a program. Usually you see nothing; only if Cloudflare is unsure does a box appear for you to tap. Cloudflare reads signals from your browser for this, such as your IP address and browser details.

- Cloudflare does this for Restro, to protect your table’s bill from fake orders (GDPR Art. 6(1)(f), legitimate interest). Without it, anyone could flood a table’s bill.
- Cloudflare’s own terms also let it use these signals to improve its bot detection, as a controller of its own. We cannot switch that off. [LAWYER: whether this reuse takes the check outside the exemption of Art. 4а(4)(2) of the Electronic Commerce Act; asked on #52 after the pilot.]
- Cloudflare may process the data in the United States, under the EU–US Data Privacy Framework. Restro keeps nothing of these signals.

**5. Orders and order notes**

The venue is the controller. Restro keeps what it needs to send your order to the venue’s till and to show it on the bill: the items, quantities, the price shown, any note you wrote on an item, the table and the time. The basis is the contract between you and the venue (GDPR Art. 6(1)(b)). The record is also the evidence if you say “I ordered and it never came”.

- The order you build at the table, before you send it: erased with its night, 31 days at the latest.
- Notes you write on items: erased 31 days after the night.
- The sent order (items, quantities, prices, table, time, the consent version): kept 18 months from its service day, which ends at 07:00 by default. After that only the night’s totals remain, with no name or note.
- The venue’s Log of what happened in service (orders and their states, pauses, alerts): kept 31 days. Payment entries and changes to the venue’s limits and permissions are kept 18 months.
- No identifier of your phone, device or IP address stays on an order record past the night.

**6. Payments**

You pay by card through {provider}, on the venue’s own account. Your card details go from your browser to {provider}. Restro never sees them. {provider} is the controller of your card data for its own purposes: read its privacy notice (it is linked on the pay screen).

- What Restro keeps on the payment record: the lines you chose and their prices, the tip, each step with its time (held, moved, closed, taken or released), the table and bar, the result of the bank’s check (3-D Secure), the payment’s reference and authorisation code at {provider}, and the venue’s receipt number. No card digits and no identifier of your phone, device or IP address.
- Why: to carry out your payment for the venue, and to give the venue the evidence to answer a dispute (GDPR Art. 6(1)(b) and (f)).
- How long: 18 months from the service day. While a dispute is open, and for 6 months after it closes, longer.
- A receipt email you give on the pay screen is kept only until the payment closes, and then erased. It is never in a log. The receipt itself is the venue’s own, issued by its till, never by Restro.
- The venue keeps its own accounting records of the sale for the periods the law sets. Those are the venue’s.

**7. Song requests and greetings**

The venue is the controller. A request has no table and no bill.

- What Restro keeps: the song, the name you chose to show (only if you gave one), the greeting words you typed, the hold on your card and how the request ended, with the one-way hash of your song cookie. Nothing you type in a greeting is read out before the DJ has seen it.
- How long: the request and its greeting, 18 months from its night. The cookie itself lasts 36 hours.
- An email you give for the provider’s receipt goes to {provider} with the hold. Restro erases its own copy when the hold ends, at the capture or the release. {provider} keeps the address on the payment.
- The song search sends what you type from Restro’s server to a music provider (YouTube) and gets song titles back. Your phone does not talk to the provider, and the search is not linked to you.
- Your money is held, never taken, until the DJ marks your song played or your greeting read. Releasing a hold is not a refund: nothing was taken.

**8. Bookings**

The venue is the controller. For a booking Restro keeps your name, phone, email, the party’s size, the night and spot, your note, and the venue’s answer. Everything that happens to your booking or your money reaches you by email. The basis is the steps you ask the venue to take before a contract, and the contract itself (GDPR Art. 6(1)(b)).

- The venue keeps its guest records and reservations while it uses Restro. Nothing is erased on a timer. [UNKNOWN: a fixed period; the lawyer’s term for how long a venue may keep a guest’s record, D140.]
- You can ask the venue to erase your guest record. Your past reservations then keep only the party and the table.
- A prepayment is a payment: it is kept as described under Payments, 18 months. {provider} keeps its own record of the card.

**9. Counts of how the pages are used**

Restro counts how a night went: that a menu was opened, which dish was opened, a language chosen, the steps of an order and a payment. These counts hold no name, phone number, email, IP address, device identifier, user agent, position or text you typed, and nothing links one visit to another. They are kept 18 months.

**10. Technical records and backups**

- Error reports leave personal data out. Your table’s code is kept out of error reports and logs.
- Backups of the database are kept 30 days. A record erased earlier can remain in a backup until then.
- A venue deleted in Restro can be restored for 30 days, and its data is then erased, except payment records, which wait for their 18 months.
- [UNKNOWN: how long Restro’s web host and Cloudflare keep their own request logs, and whether the host logs headers; to be checked before the pilot, D122 §9.]

**11. Who receives your data**

- The venue and its staff: your orders, bill, payments, bookings, song requests and greetings. The DJ sees the song, the name you chose to show and your greeting.
- The venue’s till provider: the lines of your order, as the venue’s own processor.
- {provider}: the payment, as described above.
- Restro’s service providers, who process for Restro in the European Union unless said otherwise below: hosting, the database (Ireland), file storage and delivery, Cloudflare (delivery, rate limits and the robot check), an email service for booking and receipt emails, error reporting without personal data, and alerts to the Restro team. The venue can read the dated list of them.
- Cloudflare may process data in the United States under the EU–US Data Privacy Framework. [UNKNOWN: whether the team-alert provider processes outside the European Economic Area, and whether any alert carries a guest’s name or contact.]

Restro does not sell your data and does not use it for advertising.

**12. Your rights and how to use them**

You may ask to see your data, to have it corrected or erased, to restrict or object to its use, and to receive it. Where you gave consent, you can withdraw it at any time. Withdrawing does not affect what was done before.

- About an order, a payment or a booking: ask the venue.
- About the location check, or anything Restro does itself: write to [MARTIN: Restro’s privacy contact email]. We answer within one month.
- You can complain to the Commission for Personal Data Protection (КЗЛД): 2 Prof. Tsvetan Lazarov Blvd., Sofia 1592, kzld@cpdp.bg, www.cpdp.bg.

No decision about you is made by a machine with a legal or similar effect. The limits on how often a phone may send are technical and apply to everyone alike.

**13. Changes to this notice**

When this notice changes, its version and date at the top change. A change that matters to you, such as a new purpose, is shown where you meet it.

### 1.5 The text, in Bulgarian

**Политика за поверителност** · Версия 0.1 · Дата 11.12.2026

Това е политиката на Restro. Restro поддържа менюто, поръчките, плащането, заявките за песни и резервациите, които отворихте в заведението. Заведението има своя политика за това, което прави с поръчките и плащанията ви: екранът, от който стигнахте дотук, сочи към нея.

**1. Кой отговаря**

С данните ви работят няколко страни и всяка има своя дял.

- Заведението, в което сте, решава какво се поръчва и плаща и защо. То е администратор на поръчките, сметката, плащанията и резервациите ви. Фирмата, ЕИК и адресът му са зад „Данни за заведението“ на екрана за плащане.
- Restro обработва тези поръчки, плащания и резервации за заведението и по негови указания. Restro: [MARTIN: фирма, седалище, адрес и ЕИК на Restro].
- За проверката на местоположението заведението и Restro решават заедно и са съвместни администратори (чл. 26 от GDPR). Заведението включва проверката и задава мястото и радиуса ѝ. Restro я е проектирало и я изпълнява. Всеки отговаря за своя дял и можете да упражните правата си спрямо всеки от тях. Restro е единственият контакт за нея: [MARTIN: имейл на Restro за въпроси по поверителността].
- Само Restro е администратор на ограниченията и сигналите, които пазят услугата от злоупотреба, например колко често телефон е опитал да изпрати поръчка.
- {provider} е доставчикът на плащания. Той приема данните от картата ви сам и сам решава какво пази за проверки срещу измами и по закон. Restro никога не вижда номера на картата ви.

**2. Какво пазят страниците на телефона ви**

Страниците пазят на телефона ви само необходимото за това, което ползвате. Нищо от него не ви идентифицира и нищо не се използва за реклама.

- Избраният от вас език: бисквитка за менюто на това заведение, 180 дни.
- За заявките за песни — случаен код, по който опашката знае кои заявки са ваши: бисквитка, 36 часа. Restro пази само еднопосочна хеш стойност от него.
- Кодът на масата, изгледът на менюто, пропуск от проверката на местоположението и случаен код на плащането, докато тече плащане, задържане за песен или предплата за резервация: докато затворите раздела.
- Докато плащате сметката — случаен код на плащането, отговорът ви за проверката на местоположението и имейлът за бележка, ако сте дали такъв. Те свършват с вечерта и се изтриват при следващото ви посещение.

Бисквитките на заведението описват всеки елемент с името и срока му.

**3. Проверка на местоположението**

Преди да добавите към сметката на масата си или да изпратите поръчка към нея, заведението и Restro проверяват дали телефонът ви е в заведението, за да не може никой отвън да поръчва към сметката на масата ви.

- Основанието е вашето съгласие: бутонът „Разреши“ на екрана (чл. 6, пар. 1, буква а от GDPR; чл. 4а от Закона за електронната търговия). Телефонът ви пита отново, защото съгласието на екрана е към заведението и Restro, а запитването на телефона не назовава нито едното, нито другото.
- Телефонът ви изпраща позицията си със заявката. Сървърът я сравнява с мястото на заведението в паметта и веднага я изхвърля. Тя никога не се съхранява, не се записва в дневници и не се изпраща към докладите за грешки.
- Пази се само това, че проверката е минала, и версията на текста на съгласието, към записа на поръчката. Няма координати и няма идентификатор на телефона ви. Записът се пази колкото и поръчката (вижте „Поръчки“).
- Пропуск от минала проверка остава на телефона ви 2 часа по подразбиране (заведението може да зададе от 30 минути до 6 часа). Той свършва със седенето на масата ви и никога не надхвърля вечерта.
- Можете да откажете или да спрете по всяко време с „Спри проверката на местоположението“ на екрана. Тогава пак можете да гледате менюто, да плащате първо там, където заведението предлага това, да извикате сервитьор или да поръчате при сервитьора. Спирането не отменя вече направеното.

**4. Проверката, че не сте робот**

Когато изпращате поръчка, започвате плащане или изпращате заявка за резервация, Cloudflare Turnstile проверява, че не сте програма. Обикновено не виждате нищо; само ако Cloudflare се съмнява, се показва поле, което да натиснете. За нея Cloudflare чете сигнали от браузъра ви, например IP адреса и данни за браузъра.

- Cloudflare го прави за Restro, за да защити сметката на масата ви от фалшиви поръчки (чл. 6, пар. 1, буква е от GDPR, законен интерес). Без нея всеки би могъл да залее сметката на масата.
- Условията на Cloudflare му позволяват да използва тези сигнали и за да подобрява разпознаването на ботове, като администратор със свои цели. Не можем да изключим това. [LAWYER: дали тази повторна употреба изважда проверката извън изключението на чл. 4а, ал. 4, т. 2 от Закона за електронната търговия; питаме по #52 след пилота.]
- Cloudflare може да обработва данните в Съединените щати, по Рамката за защита на данните ЕС–САЩ. Restro не пази нищо от тези сигнали.

**5. Поръчки и бележки към поръчки**

Заведението е администратор. Restro пази това, което му трябва, за да изпрати поръчката ви към касовата система на заведението и да я покаже в сметката: артикулите, количествата, показаната цена, бележката, ако сте писали такава към артикул, масата и часа. Основанието е договорът между вас и заведението (чл. 6, пар. 1, буква б от GDPR). Записът е и доказателство, ако кажете „поръчах и не дойде“.

- Поръчката, която съставяте на масата, преди да я изпратите: изтрива се с вечерта си, най-късно след 31 дни.
- Бележките към артикулите: изтриват се 31 дни след вечерта.
- Изпратената поръчка (артикули, количества, цени, маса, час, версията на съгласието): пази се 18 месеца от работния ден, който по подразбиране свършва в 07:00. След това остават само сборовете за вечерта, без име и бележка.
- Дневникът на заведението за случилото се в работата (поръчки и състоянията им, паузи, сигнали): пази се 31 дни. Записите за плащания и промените в ограниченията и правата на заведението се пазят 18 месеца.
- Идентификатор на телефона, устройството или IP адреса ви не остава към запис на поръчка след вечерта.

**6. Плащания**

Плащате с карта през {provider}, по собствената сметка на заведението. Данните от картата ви отиват от браузъра ви направо при {provider}. Restro никога не ги вижда. {provider} е администратор на данните от картата ви за свои цели: прочетете неговата политика за поверителност (връзката е на екрана за плащане).

- Какво пази Restro в записа на плащането: избраните от вас редове и цените им, бакшишът, всяка стъпка с часа ѝ (задържане, преместване, приключване, взимане или освобождаване), масата и бара, резултатът от проверката на банката (3-D Secure), номерът на плащането и кодът за одобрение при {provider} и номерът на бележката на заведението. Без цифри от карта и без идентификатор на телефона, устройството или IP адреса ви.
- Защо: за да изпълни плащането ви за заведението и да му даде доказателствата, с които да отговори на спор (чл. 6, пар. 1, букви б и е от GDPR).
- Колко дълго: 18 месеца от работния ден. Докато има отворен спор, и 6 месеца след приключването му, по-дълго.
- Имейл за бележка, който дадете на екрана за плащане, се пази само докато плащането приключи и после се изтрива. Той никога не е в дневник. Самата бележка е на заведението и се издава от касовата му система, никога от Restro.
- Заведението води свои счетоводни записи за продажбата за сроковете, които определя законът. Те са на заведението.

**7. Заявки за песни и поздрави**

Заведението е администратор. Заявката няма маса и няма сметка.

- Какво пази Restro: песента, името, което сте избрали да се показва (само ако сте дали такова), думите на поздрава, които сте написали, задържането върху картата ви и как е приключила заявката, заедно с еднопосочната хеш стойност на бисквитката ви за песните. Нищо от написаното в поздрав не се прочита на глас, преди диджеят да го е видял.
- Колко дълго: заявката и поздравът ѝ, 18 месеца от вечерта им. Самата бисквитка трае 36 часа.
- Имейл, който давате за бележката на доставчика, отива при {provider} със задържането. Restro изтрива своето копие, когато задържането свърши — при взимането или при освобождаването. {provider} пази адреса към плащането.
- Търсенето на песни изпраща написаното от вас от сървъра на Restro към доставчик на музика (YouTube) и получава заглавия на песни. Телефонът ви не се свързва с доставчика, а търсенето не е свързано с вас.
- Парите ви се задържат и не се вземат, докато диджеят не отбележи песента ви като пусната или поздрава ви като прочетен. Освобождаването на задържане не е възстановяване: нищо не е било взето.

**8. Резервации**

Заведението е администратор. За резервация Restro пази името, телефона, имейла, големината на компанията, вечерта и мястото, бележката ви и отговора на заведението. Всичко, което се случва с резервацията или парите ви, стига до вас по имейл. Основанието са стъпките, които искате заведението да предприеме преди договор, и самият договор (чл. 6, пар. 1, буква б от GDPR).

- Заведението пази гостовите си досиета и резервациите, докато ползва Restro. Нищо не се изтрива по таймер. [UNKNOWN: определен срок; срокът, който ще определи юристът, за колко дълго заведение може да пази досието на гост, D140.]
- Можете да поискате от заведението да изтрие досието ви. Тогава миналите ви резервации пазят само компанията и масата.
- Предплатата е плащане: пази се така, както е описано в „Плащания“, 18 месеца. {provider} води свой запис за картата.

**9. Броячи за ползването на страниците**

Restro брои как е минала една вечер: че е отворено меню, кое ястие е отворено, избран ли е език, стъпките на поръчка и плащане. В тези броячи няма име, телефон, имейл, IP адрес, идентификатор на устройство, данни за браузъра, позиция или написан от вас текст и нищо не свързва едно посещение с друго. Пазят се 18 месеца.

**10. Технически записи и резервни копия**

- Докладите за грешки не съдържат лични данни. Кодът на масата ви се държи извън докладите за грешки и дневниците.
- Резервните копия на базата данни се пазят 30 дни. Запис, изтрит по-рано, може да остане в копие дотогава.
- Изтрито в Restro заведение може да се възстанови до 30 дни, после данните му се изтриват, освен записите за плащания, които чакат своите 18 месеца.
- [UNKNOWN: колко дълго хостът на уеб приложението на Restro и Cloudflare пазят собствените си дневници със заявки и записва ли хостът заглавията; да се провери преди пилота, D122 §9.]

**11. Кой получава данните ви**

- Заведението и служителите му: поръчките, сметката, плащанията, резервациите, заявките за песни и поздравите ви. Диджеят вижда песента, името, което сте избрали да се показва, и поздрава ви.
- Доставчикът на касовата система на заведението: редовете от поръчката ви, като обработващ данни на заведението.
- {provider}: плащането, както е описано по-горе.
- Доставчиците на услуги на Restro, които обработват данни за Restro в Европейския съюз, освен ако е казано друго по-долу: хостинг, базата данни (Ирландия), съхранение и доставка на файлове, Cloudflare (доставка, ограничения на честотата и проверката за роботи), имейл услуга за имейлите за резервации и бележки, докладване на грешки без лични данни и сигнали към екипа на Restro. Заведението може да прочете датирания им списък.
- Cloudflare може да обработва данни в Съединените щати по Рамката за защита на данните ЕС–САЩ. [UNKNOWN: обработва ли доставчикът на сигналите към екипа данни извън Европейското икономическо пространство и може ли сигнал да носи име или контакт на гост.]

Restro не продава данните ви и не ги използва за реклама.

**12. Вашите права и как да ги упражните**

Можете да поискате да видите данните си, да се поправят или изтрият, да се ограничи или да възразите срещу използването им и да ги получите. Където сте дали съгласие, можете да го оттеглите по всяко време. Оттеглянето не засяга направеното преди това.

- За поръчка, плащане или резервация: питайте заведението.
- За проверката на местоположението или за нещо, което Restro прави само: пишете на [MARTIN: имейл на Restro за въпроси по поверителността]. Отговаряме до един месец.
- Можете да подадете жалба до Комисията за защита на личните данни (КЗЛД): бул. „Проф. Цветан Лазаров“ № 2, София 1592, kzld@cpdp.bg, www.cpdp.bg.

Никакво решение за вас не се взема от машина с правно или подобно значение. Ограниченията колко често може да изпраща един телефон са технически и важат еднакво за всички.

**13. Промени в тази политика**

Когато политиката се промени, версията и датата горе се променят. Промяна, която има значение за вас, например нова цел, се показва там, където я срещате.

## 2. The guest terms

D127's checklist for the pay screen, and where the terms meet it:

| What D127 and the 10-26 file require | Where |
|---|---|
| Complaints and refunds go to the venue | "Paying in the app", 7th bullet |
| The venue's legal name, ЕИК and address behind a link | "Orders and bills are with the venue", 4th bullet; "Paying in the app" (the pay screen's "About the venue" link) |
| "Payment processed by [provider] for [venue]. Restro does not receive your money." | "Paying in the app", 1st bullet |
| The tip is optional, starts at zero, goes to the venue | "Paying in the app", 2nd bullet |
| No fee for paying by card | "Paying in the app", 2nd bullet (ЗЗП чл. 62в; the 10-21 file: charge none) |
| No right of withdrawal for food and drink served | "Orders and bills are with the venue", last bullet (with a lawyer point) |
| The receipt is the venue's; the app's confirmation is not one | "Paying in the app", 6th bullet |
| Song holds: "held, never taken until played or read out" (D163, D203) | "Song requests and greetings" |
| The provider's terms, in our own (D182 point 6, the provider's policy III.A.1) | "Song requests and greetings", 1st bullet |
| A booking's prepayment (D136) | "Bookings and prepayments" |

The glossary's terms are used: order, bill, hold, release, captured as "taken", greeting, requests.

### 2.1 The text, in English

**Terms for guests** · Version 0.1 · Date 11 December 2026

These terms cover the Restro pages you open at a venue: the menu, ordering, paying, song requests and bookings. Restro is the service. What you buy, you buy from the venue.

**1. What Restro is to you**

Restro is a service run for the venue. It shows you the venue’s menu and lets you send an order to the venue, pay its bill, ask the DJ for a song and ask for a booking from your phone. Restro does not sell you food, drink or entertainment, and does not hold your money.

Restro: [MARTIN: Restro’s legal name, seat, address, company number (ЕИК) and contact email].

**2. Orders and bills are with the venue**

- The venue sells to you. Its prices are shown in euro with VAT. The menu is the venue’s, and so are the allergen and ingredient details on it.
- When you send an order, it goes onto your table’s bill at the venue’s till. The page says “Added to your bill” only once the till has it. If it cannot say so, it tells you, and nothing is promised.
- The venue’s staff can still change, refuse or take back what is on the bill, as they always could. What the bill shows is what the till holds.
- Questions and complaints about what you ordered, its price or the service go to the venue. Its legal name, company number (ЕИК) and address are behind “About the venue” on the pay screen.
- You order and are served in the venue. We treat this as a contract made on the venue’s premises, which carries no right to withdraw for food and drink served to you. [LAWYER: confirm that an order made from a phone at the table is not a distance contract, and what that means for the right of withdrawal.]

**3. The location check**

To add to your table’s bill, the venue and Restro check your location, with your consent (see the privacy notice). If you say no, you can still see the menu, pay first where the venue offers it, call a waiter or order from your waiter.

**4. Paying in the app**

- You pay by card through {provider}, on the venue’s own account. {provider} processes the payment for the venue. Restro never receives or holds your money.
- You see the lines, the total in euro with VAT and the tip before you pay. The tip is optional and starts at zero. It goes to the venue, and it is not a service charge. No fee is added for paying by card.
- The venue sets the smallest card payment. Below it the Pay button is greyed and says so.
- The bank may ask you to confirm the payment. If the bill changed since you opened it, the page says so and shows the new bill before you pay.
- You are charged only once the venue’s till has closed what you paid for. If it cannot, the money is released and the page says “Nothing was charged”. If the page cannot tell, it says the venue is checking and you do not need to pay again.
- Your receipt is the venue’s own, from its till. Your waiter brings it. The payment confirmation in the app is not a receipt.
- Complaints and refunds go to the venue, which can refund you from its own payment account. If your bank starts a dispute, the venue answers it.
- [LAWYER: whether the pay screen must show the venue’s legal name and company number itself when the venue trades under a brand that differs from its company name.]

**5. Song requests and greetings**

- The song search uses YouTube’s catalogue. By using the song requests you agree to be bound by the YouTube Terms of Service (https://www.youtube.com/t/terms).
- A request is a request: the DJ decides whether and when to play your song. Nothing promises a time or a place beyond the place the page shows.
- When you ask, your money is held, not taken. It is taken only when the DJ marks your song played. It is released, never taken, if the DJ does not play it, if the time shown on the screen passes without a play, or if the night ends first. A release is not a refund: nothing was taken, so nothing goes back.
- You can take your request back while it is still waiting, not once it has reached the DJ.
- Everyone who pays for a request tonight pays the same price. Requests paid for come before free ones, and among them the song with the most money behind it comes first.
- A greeting is its own order, at its own price, with its own hold. You can attach it to a song of yours that has not played yet, or order it alone. Nothing you type is read out before the DJ has seen it, and the DJ may refuse it: the money for a refused greeting is released, and you may order another. The money for a greeting is taken only when the DJ marks it said.
- If a request asked for with money is not marked at all, you are not charged.
- If you give an email, the payment provider sends you its own receipt once the money is taken. It is not a fiscal receipt.

**6. Bookings and prepayments**

- A booking you make on the booking page is a request until the venue answers. The venue confirms it, giving it its spots, or declines it. A request nobody answers is declined at the end of the night. Each answer, and everything that happens to your money, reaches you by email.
- You can book only inside the venue’s working hours.
- Where the venue asks for a prepayment, you read its own prepayment and refund wording before you pay. The money is held, not taken, until the booking is answered: it is taken when the venue confirms (or at once where the venue confirms automatically) and released if the venue declines. If a hold runs out, the request stays open and marked as no longer paid, and the venue can offer you the payment link again.
- Refunds follow the venue’s own policy, through the venue. The prepayment’s fiscal receipt is the venue’s. [LAWYER: the wording of the prepayment and refund notice; the venue’s accountant on who issues the receipt when a guest never arrives.]

**7. Using the pages fairly**

- Order from the table you are at. Do not use programs to send orders, payments or requests, and do not try to order onto a bill that is not yours or from outside the venue.
- The pages limit how often a phone may send, to keep one person from blocking the others at the table. If you hit a limit, the page says so, and a short wait is enough.

**8. When the service pauses**

Ordering and paying can pause for a table or the whole venue, for example when the till does not answer or the venue pauses them. The menu stays, and the page shows the last bill it read, with its age. Order from your waiter meanwhile.

**9. Responsibility**

Restro answers for how the service works: that your order and your payment are handled as the page says. The venue answers for what it sells. Nothing here limits the rights you have by law as a consumer. [LAWYER: whether any limit on Restro’s liability to a guest can be drafted at all, and in what words.]

**10. Law and complaints**

Bulgarian law applies. Take a complaint to the venue first. You can also turn to the Commission for Consumer Protection (КЗП), and about your personal data to the Commission for Personal Data Protection (КЗЛД), as the privacy notice says.

**11. Changes to these terms**

When the terms change, their version and date at the top change. A change applies to what you start afterwards.

### 2.2 The text, in Bulgarian

**Общи условия за гости** · Версия 0.1 · Дата 11.12.2026

Тези условия обхващат страниците на Restro, които отваряте в заведението: менюто, поръчките, плащането, заявките за песни и резервациите. Restro е услугата. Каквото купувате, го купувате от заведението.

**1. Какво е Restro за вас**

Restro е услуга, която се предоставя за заведението. Тя ви показва менюто на заведението и ви позволява от телефона си да изпратите поръчка към заведението, да платите сметката му, да поискате песен от диджея и да поискате резервация. Restro не ви продава храна, напитки или развлечение и не държи парите ви.

Restro: [MARTIN: фирма, седалище, адрес, ЕИК и имейл за контакт на Restro].

**2. Поръчките и сметките са при заведението**

- Заведението ви продава. Цените му са в евро с ДДС. Менюто е на заведението, както и данните за алергените и съставките в него.
- Когато изпратите поръчка, тя отива към сметката на масата ви в касовата система на заведението. Страницата казва „Добавено към сметката ви“ едва когато касовата система го е приела. Ако не може да каже това, ви го казва и нищо не се обещава.
- Служителите на заведението могат да променят, откажат или върнат това, което е в сметката, както винаги са могли. Сметката показва това, което държи касовата система.
- Въпросите и оплакванията за поръчаното, цената му или обслужването се отправят към заведението. Фирмата, ЕИК и адресът му са зад „Данни за заведението“ на екрана за плащане.
- Поръчвате и ви обслужват в заведението. Приемаме, че това е договор, сключен в търговския обект, който няма право на отказ за поднесени ви храна и напитки. [LAWYER: потвърждение, че поръчка от телефона на масата не е договор от разстояние, и какво означава това за правото на отказ.]

**3. Проверка на местоположението**

За да добавите към сметката на масата си, заведението и Restro проверяват местоположението ви с вашето съгласие (вижте политиката за поверителност). Ако откажете, пак можете да гледате менюто, да плащате първо там, където заведението предлага това, да извикате сервитьор или да поръчате при сервитьора.

**4. Плащане в приложението**

- Плащате с карта през {provider}, по собствената сметка на заведението. {provider} обработва плащането за заведението. Restro никога не получава и не държи парите ви.
- Виждате редовете, общата сума в евро с ДДС и бакшиша, преди да платите. Бакшишът е по желание и започва от нула. Отива при заведението и не е такса за обслужване. За плащане с карта не се добавя такса.
- Заведението определя най-малкото плащане с карта. Под него бутонът за плащане е изсивен и го казва.
- Банката може да поиска да потвърдите плащането. Ако сметката се е променила, откакто сте я отворили, страницата го казва и показва новата сметка, преди да платите.
- Таксувани сте едва когато касовата система на заведението е приключила платеното от вас. Ако не може, парите се освобождават и страницата казва „Нищо не е таксувано“. Ако страницата не може да каже, пише, че заведението проверява и не е нужно да плащате отново.
- Бележката ви е на заведението, от касовата му система. Сервитьорът ви я носи. Потвърждението за плащане в приложението не е бележка.
- Оплакванията и възстановяванията са при заведението, което може да ви възстанови сума от собствената си платежна сметка. Ако банката ви започне спор, заведението отговаря на него.
- [LAWYER: трябва ли екранът за плащане сам да показва фирмата и ЕИК на заведението, когато то работи под търговско име, различно от фирмата.]

**5. Заявки за песни и поздрави**

- Търсенето на песни ползва каталога на YouTube. Като използвате заявките за песни, вие се съгласявате да бъдете обвързани от Условията за ползване на YouTube (https://www.youtube.com/t/terms).
- Заявката е молба: диджеят решава дали и кога да пусне песента ви. Нищо не обещава час или място освен мястото, което показва страницата.
- Когато заявите, парите ви се задържат, не се вземат. Вземат се само когато диджеят отбележи песента ви като пусната. Освобождават се и никога не се вземат, ако диджеят не я пусне, ако времето, показано на екрана, мине без пускане или ако вечерта свърши преди това. Освобождаването не е възстановяване: нищо не е взето, така че няма какво да се връща.
- Можете да оттеглите заявката си, докато още чака, не и след като е стигнала до диджея.
- Всеки, който плаща за заявка тази вечер, плаща една и съща цена. Платените заявки са преди безплатните, а сред тях първа е песента, за която са платени най-много пари.
- Поздравът е отделна поръчка, с отделна цена и отделно задържане. Можете да го прикачите към своя песен, която още не е пусната, или да го поръчате сам. Нищо написано от вас не се чете на глас, преди диджеят да го е видял, и той може да го откаже: парите за отказан поздрав се освобождават и можете да поръчате друг. Парите за поздрав се вземат само когато диджеят го отбележи като прочетен.
- Ако заявка, поискана с пари, изобщо не бъде отбелязана, не се таксувате.
- Ако дадете имейл, доставчикът на плащания ви изпраща собствена бележка, щом парите бъдат взети. Тя не е фискален бон.

**6. Резервации и предплащане**

- Резервация, която правите на страницата за резервации, е заявка, докато заведението не отговори. Заведението я потвърждава, като ѝ дава места, или я отказва. Заявка, на която никой не отговори, се отказва в края на вечерта. Всеки отговор и всичко, което се случва с парите ви, стига до вас по имейл.
- Можете да резервирате само в работното време на заведението.
- Където заведението иска предплата, четете неговия текст за предплатата и възстановяването, преди да платите. Парите се задържат, не се вземат, докато резервацията не получи отговор: вземат се, когато заведението потвърди (или веднага, когато заведението потвърждава автоматично), и се освобождават, ако заведението откаже. Ако задържането изтече, заявката остава отворена и отбелязана като вече неплатена, а заведението може да ви предложи връзката за плащане отново.
- Възстановяванията следват собствените правила на заведението и минават през него. Фискалният бон за предплатата е на заведението. [LAWYER: текстът на съобщението за предплата и възстановяване; счетоводителят на заведението — кой издава бона, когато гост не дойде.]

**7. Коректно ползване на страниците**

- Поръчвайте от масата, на която сте. Не използвайте програми за изпращане на поръчки, плащания или заявки и не се опитвайте да поръчвате към чужда сметка или отвън заведението.
- Страниците ограничават колко често може да изпраща един телефон, за да не пречи един човек на останалите на масата. Ако стигнете ограничение, страницата го казва и кратко изчакване е достатъчно.

**8. Когато услугата е на пауза**

Поръчките и плащането могат да са на пауза за маса или за цялото заведение, например когато касовата система не отговаря или заведението ги спре. Менюто остава, а страницата показва последно прочетената сметка с възрастта ѝ. Междувременно поръчвайте при сервитьора.

**9. Отговорност**

Restro отговаря за това как работи услугата: поръчката и плащането ви да се обработват така, както казва страницата. Заведението отговаря за това, което продава. Нищо тук не ограничава правата, които имате по закон като потребител. [LAWYER: може ли изобщо да се напише ограничение на отговорността на Restro към гост и с какви думи.]

**10. Приложим закон и жалби**

Прилага се българското право. Отнесете оплакването първо към заведението. Можете да се обърнете и към Комисията за защита на потребителите (КЗП), а за личните си данни — към Комисията за защита на личните данни (КЗЛД), както казва политиката за поверителност.

**11. Промени в тези условия**

Когато условията се променят, версията и датата им горе се променят. Промяната важи за това, което започнете след нея.

## 3. A short DPIA (Restro, for all venues)

Made under GDPR Art. 35(1): "a single assessment may address a set of similar processing operations", here the same guest pages at every venue. Started from `2026-10-28-law-research-consumer-privacy.md` question 19 and the 10-21 and 10-26 working answers (section 4).

**Who signs.** The venue is the controller for orders, payments and bookings, so it carries its own DPIA for them, and Restro helps under Art. 28(3)(f) with this one. Restro co-signs the location part as joint controller. Signed for Restro: **[MARTIN: name, role, date]**.

### 3.1 Is a DPIA needed?

- КЗЛД's 2019 list (Art. 35(4)) has eight items. The only location item is location "for profiling purposes" with legal or similarly significant effects. Payments are not on it. So the list does not require one.
- WP248 rev.01's criteria met: (4) location data, "whose collection questions the freedom of movement"; (9) processing that prevents data subjects from using a service (a refusal closes on-the-bill ordering). Payment data counts only weakly: Restro holds no card numbers and no device identifiers (D127 4.2). Large scale is not met at the pilot: one venue. Two criteria mean a DPIA "in most cases", so it is the safe course.

### 3.2 The processing, in short

| Operation | Data | Basis | Controller |
|---|---|---|---|
| The location check | a phone's position, in memory only; the consent text's version on the order | consent (Art. 6(1)(a); ЗЕТ чл. 4а) | the venue and Restro, jointly (Art. 26) |
| Orders and order notes | items, quantities, prices, free-text notes, table, time | contract (6(1)(b)) | the venue; Restro processes |
| Paying in the app | amounts, steps, the provider's references, the receipt's numbers; an optional receipt email | contract (6(1)(b)); legal claims (6(1)(f)) for dispute evidence | the venue; Restro processes; the provider is its own controller for card data |
| Song requests and greetings | the song, an optional name, up to 200 characters of greeting, a hashed session code, an optional email | contract (6(1)(b)) | the venue; Restro processes |
| Bookings and prepayments | name, phone, email, party, spot, note, the venue's answer | contract and pre-contract steps (6(1)(b)) | the venue; Restro processes |
| The robot check, request limits, guard counts and alerts | IP address and browser signals (at Cloudflare), a per-phone random value in memory, counts per venue and table | legitimate interest (6(1)(f)): keeping fake orders off a table's bill | Restro; Cloudflare for its own bot detection |
| Usage counts | none personal (D142) | not personal data | Restro |

Retention for each is in section 1.2. No profiling and no automated decision with a legal or similar effect.

### 3.3 Necessity and proportionality

- **Purpose.** On-the-bill orders go into the POS unpaid, so anyone with a table code could put drinks on a table's bill. A photo of the code is enough (D118; one documented case, Kunming 2023).
- **Minimum data.** The position is compared in memory and dropped; the consent record holds the text's version and the outcome, never coordinates (D119).
- **Alternatives rejected, and why** (D118): a PIN on the back of the table card (anyone inside can turn the card over, it adds a step for every guest, and location already covers outsiders); codes that expire (they need screens or staff work); "one phone, one table per night" (a reservation can span several tables). The check protects the venue and the other guests from outsiders only; it is not claimed to stop someone inside or someone who fakes coordinates.
- **The exemption is arguable, not relied on.** Whether one unstored location read is "strictly necessary" for a service the guest asked for (ЗЕТ чл. 4а, ал. 4, т. 2) is arguable (WP194 §3.3, DSK Rn. 74, AEPD for; WP224 §7.4, CNIL Q16 and the EDPB-EDPS Joint Opinion 2/2026 against). Restro builds on consent, which costs little: the phone asks anyway and a refusal fails closed.
- **Transparency.** The consent screen names who checks and why, that nothing is stored, the alternatives and that the guest can stop; the notice carries the rest.

### 3.4 Risks and measures

| # | Risk to a guest | Measures | Residual |
|---|---|---|---|
| 1 | A guest's position leaks or is kept | Not stored; read in memory, dropped at once; kept out of logs and error reports (D118, D121); the pass carries no coordinates and Restro keeps no copy | Low |
| 2 | Consent is not free or not informed (a refusal closes one feature) | Equal "Not now"; the menu, the bill, paying and pay-first orders stay open; a waiter adds to the same bill; "Stop location check" in the page; the text names who, why, nothing stored, the alternatives; a refusal is never asked again that day; the consent version is recorded without coordinates. The weak point: a waiter is slower in a loud club, and Opinion 08/2024 warns that bigger differences weaken equivalence. **[LAWYER: whether pay-first or a waiter adding to the same bill is an "equivalent alternative"; question 2 of the 10-20 file.]** | Low to medium |
| 3 | False refusals indoors | Indoors, positions come from Wi-Fi and masts, off by tens to hundreds of metres; the radius starts at 150 m and a circle wider than about 1 km counts as "can't check"; it fails closed, to a waiter. The radius is set from the pilot's field test, which Martin runs. **[UNKNOWN: the field test's results; not yet recorded.]** | Medium until the field test |
| 4 | A fake order still gets through (someone inside, or faked coordinates) | A cap per order (€150 by default), a pace limit per table, "open for phones" (staff open tables), and the waiter's reversal at the POS (D118, D122 §4). The residual is the venue's, as it is today without Restro | Low |
| 5 | Payment data | No card data touches Restro: the card form is the provider's own; no card digits and no phone, device or IP identifier on the payment record; the payment key can create, take and cancel payments and read charges and disputes only (D125, D127); the provider's notices are signature-checked | Low |
| 6 | An order note holds health data (for example an allergy) | Notes are erased at 31 days; used only to print on the bar's ticket; never used otherwise. **[LAWYER: whether an allergy note is health data under Art. 9, and what the basis is, since the guest chooses to write it for the venue's staff.]** | Low to medium |
| 7 | Song requests and greetings: a guest's words and name seen by the DJ and the room | The name is optional and never one the guest did not give (D162); nothing typed is read aloud before the DJ has seen it (D167, D203); the cookie is kept only as a hash; 18 months | Low |
| 8 | Guest records and bookings kept without a timer (D140) | Erased on a guest's request, past reservations keeping only the party and the table; the venue sets its own use; Restro keeps them only for the venue. **[UNKNOWN: a fixed period; the lawyer’s term for how long a venue may keep a guest’s record, D140.]** | Medium until a period is set |
| 9 | The robot check: Cloudflare's own reuse of the signals | Invisible mode, only at Send, at a payment's start and at a booking request; pre-clearance off; Restro's own limits are the main defence. Martin 10-29: keep it at the pilot and take the low risk; Cloudflare is asked in writing whether the reuse can be switched off (no answer recorded). The CNIL fined NS Cards €105,000 where a CAPTCHA also served its provider's own analysis (SAN-2023-023), so this stays on the list. **[LAWYER: question 3 of the 10-20 file, after the pilot.]** | Low to medium |
| 10 | Transfers outside the EEA | The database is in Ireland, files in the EU jurisdiction, Sentry's EU region. Cloudflare may process in the US under the EU–US Data Privacy Framework. **[UNKNOWN: where the team-alert provider and the email service process.]** | Low to medium |
| 11 | Staff or Restro's team see more than they need | Row-level security on every table, no owner role and no `BYPASSRLS` in app code; staff roles by permission; the backup role is `SELECT` only (D143); table codes are 128 random bits, stored as a hash, kept out of logs | Low |
| 12 | Backups keep what was erased | Dumps older than 30 days are removed, so an erased row survives in a backup at most 30 days; the notice says so | Low |
| 13 | Restro uses a venue's data for itself | Barred in the venue agreement: no marketing, no benchmarking across venues, no own use of what it reads from the provider; its own uses are listed apart (section 5, Annex B) | Low |

### 3.5 Conclusion

The residual risk after these measures is **low to medium, not high**, so no prior consultation of КЗЛД (Art. 36) is needed. **[LAWYER: that "not high" finding; question 5 of the 10-20 file.]** The DPIA is reviewed when the field test's results are in, before a second venue joins, and whenever a purpose is added.

## 4. Restro's records of processing (Art. 30)

The under-250-staff exemption of Art. 30(5) does not help: the processing is not occasional (the location check runs at every order). Restro keeps one record as controller and one as processor. A proposed EU easing is unconfirmed and is not relied on. The Digital Omnibus is not law (10-26 file §4.4).

**Restro:** **[MARTIN: legal name, seat, address, company number (ЕИК), contact email, and whether a data protection officer is appointed]**.

### 4.1 Restro as controller (Art. 30(1))

| # | Processing | Purpose | Data subjects and data | Recipients | Transfers | Retention | Security |
|---|---|---|---|---|---|---|---|
| C1 | The location check (joint with the venue, Art. 26) | Keep outsiders from ordering onto a table's bill | Guests: a phone's position, in memory; the consent text's version and outcome on the order | none | none | the position is not stored; the version, 18 months with the order | see 4.3 |
| C2 | Platform security: request limits, guard counts, alerts, the robot check | Protect the service and the venues from flooding and fake orders | Guests: IP address and browser signals (at Cloudflare), a per-phone random value; counts per venue and table | Cloudflare (processor; also controller of its own bot-detection use); the Restro team | US, under the EU–US Data Privacy Framework (Cloudflare) | the random value, minutes in memory; guard counts are Log entries, 31 days or 18 months by class **[UNKNOWN: the class of a tripped limit]**; Cloudflare's own logs **[UNKNOWN]** | see 4.3 |
| C3 | Usage counts | Know how a night went | none personal (D142) | the venue's owner, in its reports | none | 18 months | see 4.3 |
| C4 | Accounts of the venues' users (owners, managers, staff with an account) | Sign in and run the admin | Venue staff: name, email, role, sessions | the email service | **[UNKNOWN]** | **[UNKNOWN]** | see 4.3 |
| C5 | Restro's own billing of venues | Invoice the subscription | Venue contacts: name, email, company details | **[UNKNOWN]** | **[UNKNOWN]** | the periods bookkeeping law sets (D111: "to be checked against the official text") | see 4.3 |

### 4.2 Restro as processor (Art. 30(2)), for each venue as controller

| # | Processing for the venue | Categories | Sub-processors | Transfers | Retention |
|---|---|---|---|---|---|
| P1 | Orders, sent orders, bills read from the POS, the Log | Guests' orders and notes; the table; times | hosting, database, file storage and delivery, Cloudflare | Cloudflare: US under the DPF | section 1.2 |
| P2 | Payments and dispute evidence, on the venue's own payment account | Amounts, tips, the provider's references, the receipt's numbers; an optional receipt email | the same; the payment provider is the venue's own | as above | 18 months; a dispute plus 6 months |
| P3 | Song requests and greetings | Song, optional name, greeting words, a hashed session code, an optional email (erased at the capture or release) | the same | as above | 18 months from the night |
| P4 | Bookings, guest records, private notes, prepayments, booking emails | Name, phone, email, party, note, the venue's answer | the same, and the email service | as above; **[UNKNOWN]** for the email service | while the venue uses Restro; a guest erased on request; prepayments 18 months |
| P5 | Published files (menu, booking page, song queue) | no personal data (rule 3) | file storage and delivery | as above | until republished or the venue is purged |

Restro's processing is for the venue and on its instructions (Annex B). The venue's till provider is the venue's own processor, not Restro's sub-processor.

### 4.3 The security measures both records point to (Art. 32)

- Row-level security on every service and menu table; the app role has no owner rights and no `BYPASSRLS`; erasing is the purge job's alone, through its own role (D83).
- Restricted payment key; no card data, and no phone, device or IP identifier, on a payment record; the provider's notices are signature-checked and stored once (D125, D127).
- Table codes are at least 128 random bits, stored as a hash and compared in constant time, sent in a header and never in an address, kept out of logs, Sentry and Cloudflare's logs (D122 §9). A payment handle is stored only as a hash.
- The POS's credentials are sealed with a public key the web app cannot open (D55); staff PINs are stored sealed.
- Structured logs without personal data and without secrets; error reports with personal data off.
- EU hosting for the database and files; hourly backups into a separate bucket with its own key, dumps older than 30 days removed (D143).

### 4.4 Template entry for a venue (the venue's own record as controller)

The venue fills this in for its use of Restro. Restro's processor record (4.2) is the other half.

| Field | Entry |
|---|---|
| Controller | **[the venue: legal name, ЕИК, seat, address, contact]** |
| Processing | Guests' orders and bills ordered through Restro; payments in the app; song requests and greetings (where switched on); bookings and guest records (where switched on) |
| Purpose | Taking and serving orders and paying for them; the venue's disputes; running requests and bookings |
| Basis | Contract with the guest (6(1)(b)); legal claims (6(1)(f)); consent for the location check where the venue is joint controller (6(1)(a)) |
| Data subjects | Guests; the venue's staff |
| Data | Orders and notes; payment records; song requests and greetings; booking and guest records |
| Recipients | Restro (processor); the venue's till provider (the venue's own processor); the payment provider |
| Transfers | Cloudflare in the US under the DPF, through Restro |
| Retention | as section 1.2; the venue's own accounting records follow its tax and accounting law |
| Security | Restro's measures (4.3) and the venue's own |
| Joint control | The location check, with Restro (Annex A) |

## 5. The venue agreement clauses

A venue accepts these when it takes Restro. The Commission's standard clauses (Decision 2021/915) can be the base for Annex B **[LAWYER: to confirm the clause set]**. The numbers of days below are proposals.

### Annex A. Joint control of the location check (GDPR Art. 26)

1. **Scope.** This annex covers only the collecting of a phone's position and its comparison with the venue's spot, to decide whether the phone may add to or send on-the-bill items at a table. Nothing else.
2. **Who does what.** The **venue** switches the check on or off and sets its spot, its radius and how long a pass lasts; keeps the alternatives open whenever the check is on (paying first where it offers it, a waiter who adds to the same bill); and trains its staff to answer a guest who says no without any disadvantage. **Restro** designed the check and runs it; writes and shows the consent screen and its text; makes the "Stop location check" control work; compares the position in memory and drops it; records only that the check passed and the consent text's version; keeps the position out of every store, log and error report; and secures the check.
3. **Purpose and basis.** To keep outsiders from ordering onto a table's bill. The basis is the guest's consent (Art. 6(1)(a); ЗЕТ чл. 4а).
4. **Data.** The position, in memory for the length of one comparison; the consent text's version and the outcome. No coordinates and no phone identifier are stored. No recipient receives them.
5. **Information.** Restro gives the Art. 13 information and the essence of this arrangement in its notice at `/legal/privacy`, and the consent screen links it. The venue links Restro's notice beside its own and does not contradict it.
6. **Contact point and rights.** The guest's contact point is Restro: **[MARTIN: Restro's privacy contact email]**. A guest may use their rights against either party. A party that receives a request about the check forwards it to Restro within 3 working days; Restro answers within the legal time and tells the venue.
7. **Withdrawal.** A guest may stop the check at any time in the page. Neither party treats a refusal or a stop as a reason to refuse service the guest can still have.
8. **Security and breaches.** Each party tells the other without undue delay, and within 24 hours of finding out, of a breach touching the check. Restro notifies КЗЛД and the guests where this is required for the check.
9. **Records and other use.** Each party records the check in its Art. 30 record. Neither uses the position or the consent record for any other purpose.
10. **Between the parties.** Each answers for its own part. Toward a guest, Art. 82 applies as the law says. **[LAWYER: the split of liability between the parties.]**
11. **Term.** For as long as the venue has the check on, and for the retention of the consent record.
12. **Whether this is joint control at all.** The 10-28 file (question 18) reads it as joint control and says that if КЗЛД saw Restro as a sole controller, this annex would simply over-comply. **[LAWYER: question 4 of the 10-20 file, joint versus independent control.]**

### Annex B. Processing on the venue's behalf (GDPR Art. 28)

1. **Parties, subject and duration.** The venue is the controller and Restro its processor, for as long as the venue uses Restro, and for the retention and erasure steps in clause 10.
2. **Nature and purpose.** Restro runs the guest pages and the staff screens for the venue: it takes and sends orders to the venue's POS and shows the bill; takes payments on the venue's own payment account; keeps the Log and the dispute evidence; runs song requests and greetings; runs bookings, guest records and prepayments; sends the booking and receipt emails.
3. **Data and data subjects.** Guests, and the venue's staff with accounts. The data types are those in the retention table (section 1.2).
4. **Documented instructions.** Restro processes only on the venue's documented instructions: this agreement and the venue's settings and actions in Restro. **The venue instructs Restro to write orders and payments into its POS, and to take payments on its payment account, as a waiter would** (D110, D127). Restro tells the venue if it thinks an instruction breaks the law.
5. **The payment provider.** Restro uses the venue's payment connection only on the venue's documented instructions and only for the purposes in D125 and D127 (taking, holding, releasing and cancelling the venue's guests' payments; reading charges and disputes). It makes no use of the data it reads from the provider for its own purposes. The venue's contract with the provider is the venue's own. The provider is a controller of its own data for its own purposes (fraud, law, its products); the venue's notice links the provider's policy. The word "controller" in the provider's API (the party that bears fees and losses) has no meaning under the GDPR here.
6. **Restro's own uses, listed apart.** Restro is a controller, not a processor, for: platform-wide security monitoring; the guard counts and alerts to its own team; usage counts without personal data; and its own billing of the venue. It does none of the following with the venue's data: marketing, benchmarking venues against each other, selling, or keeping evidence to defend itself against the venue. The 10-28 file (question 17) names that last edge: "name it in the agreement, or don't do it".
7. **Dispute evidence and the Log** are processed on the venue's instructions, with the contents and retention in section 1.2. Restro does not answer a dispute itself.
8. **Confidentiality.** Everyone at Restro who can reach the data is bound to confidentiality.
9. **Security.** The measures in section 4.3, kept current.
10. **Retention, return and erasure.** The periods in section 1.2. **Before erasing a venue's orders, payments or Log, Restro offers the venue an export** (D122 §9). A deleted venue is restorable for 30 days and then purged; its payment records wait for their 18 months; backups drop out within 30 days. At the end Restro erases or returns the data, and then deletes the copies unless the law requires keeping them. **[LAWYER: whether Н-18 чл. 52к, ал. 3 (a venue on listed software keeps the information its POS exchanges with) covers Restro's own records and Log; question 17 of the 10-21 file.]**
11. **Sub-processors.** The venue gives a general authorisation for the sub-processors in Annex C. Restro gives the venue **at least 30 days' notice before adding or replacing one**; the venue may object within 14 days on reasonable grounds; if the objection is not resolved, the venue may end the agreement without penalty. Restro binds each sub-processor to the same duties and answers for it. The list is dated and kept readily available (EDPB Opinion 22/2024, para. 31).
12. **Assistance.** Restro helps the venue with guests' requests (forwarded within 3 working days), with breaches (notice without undue delay and within 24 hours of finding out), and with DPIAs and prior consultation, starting from Restro's own DPIA (section 3).
13. **Audits.** Restro gives the venue the information to show compliance, and allows an audit by the venue or its auditor once a year on 30 days' notice, or when a breach requires one. **[LAWYER: whether to offer a report in place of an on-site audit.]**
14. **Transfers.** Only those in Annex C. Cloudflare may process in the United States under the EU–US Data Privacy Framework.
15. **The venue's own duties.** The venue gives its guests its own notice (and links the payment provider's and Restro's); keeps its legal details (name, ЕИК, address, privacy link) true in Restro's settings; and keeps its own accounting records.
16. **Law and authority.** Bulgarian law; КЗЛД is the competent authority.

### Annex C. Sub-processors of Restro, dated 2026-12-11

"Where" is where the data is processed, as the stack document states it. A contact for each is **[MARTIN: legal entity, address and contact point per sub-processor]**, as the EDPB asks for (name, address, contact person).

| Sub-processor | What it does for Restro | Guest data it sees | Where | Source |
|---|---|---|---|---|
| Supabase | The database (Postgres 17): all service data and the menus' draft data. Data API, Auth and Storage are off | All service data in section 1.2 | EU, Ireland | `stack.md`; D43, D54 |
| Cloudflare | Delivery of the published files and images (CDN), the proxy and rate limits, the robot check (Turnstile), and object storage (R2, EU jurisdiction) for files and backups | Request metadata (IP address, browser signals); backups contain the database | EU for storage; the check may run in the US under the EU–US Data Privacy Framework | `stack.md`; D119 |
| The web and worker host | Runs the web app and the worker. Staging runs on Martin's own server in the EU (D172, D184). **[MARTIN: the production host, still open (D172), and its legal entity]** | Everything the app handles | EU (staging) | `stack.md` |
| Resend | Email: login links, invitations, booking emails and receipts. **[UNKNOWN: confirm it is wired; where it processes; its transfer basis]** | A guest's email, name and booking's details | **[UNKNOWN]** | `stack.md` |
| Sentry | Error reports, EU region, personal data off. Chosen, not wired yet | None by design | EU | `stack.md` |
| Telegram | Alerts to the Restro team's chat. **[UNKNOWN: where it processes; confirm no alert carries a guest's name or contact]** | None by design | **[UNKNOWN]** | `stack.md`; D120 |
| Healthchecks.io | The worker's heartbeat ping | None | **[UNKNOWN]** | `stack.md` |

**Named, but not Restro's sub-processors:** the venue's **till provider** (the venue's own processor), the **payment provider** (the venue's own account; a controller of its own data for its own purposes), and the **music provider** that answers song searches (Restro's server sends what the guest typed; the guest's phone never calls it; D182).

## 6. The pages: what was built

- `/legal/privacy` and `/legal/terms`: public server pages (`apps/web/app/legal/`), Bulgarian by default, English with `?lang=en` (as `lang` on the guest pages). Each shows its version and date at the top, a contents list, and the sections; a draft banner shows while any section carries an open point. No database, no published file, no sign-in (the proxy's matcher leaves `/legal/` alone).
- The text is a typed content module (`apps/web/src/legal/`), one object per document per language, a list of sections each with a heading and paragraphs or bullet lists; one component draws any of them.
- The payment provider's name is not typed in the pages: it comes from the web app's connectors (`realProviderLabels`), as the pay screen takes its own.
- **Where a guest reaches them** (decided on #812): the location consent screen's [Privacy] opens Restro's notice, and the venue's own notice stays one tap beside it; the pay screen's legal lines, the song page and the booking page each carry "Privacy" and "Terms", and the venue's own notice beside them where it has one (#1136). The menu itself gets no new link.
- **The venue's notice on Restro's page** (#1136, built as the lead's call). The address is published in a file the page reads: the venue's booking file `b/<venue id>.json` carries `privacy_url` (its `https://` address only) once the venue's four legal details are in. Every published venue has that file, whatever its modules, so a venue with neither songs nor bookings carries its address too. Saving or clearing the legal details in Settings › Ordering queues the file at once, with no menu publish. The guest screens that link Restro's notice (the location consent, the pay screen, the song page and the booking page) open `/legal/privacy?venue=<public code>`, with nothing else in the address: no table, token or address. The code only picks the files: the page reads `v/<code>.json`, then that venue's booking file, and starts with one line, "This venue's own notice: <venue name>", linking the address the file holds. A code that is not one, leads to no published venue (a deleted venue's `v/` file is withdrawn) or to a venue with no address draws the page as before, and the code itself is never drawn. The song and booking pages also show the venue's own notice beside Restro's two links, where it has one. The language switch on the page does not carry the code on.

## 7. What the research settled, and what this changes

- Restro, not the venue, gives the notice (10-20 file §5).
- The notice and the DPIA get shorter at the pilot: no electronic receipt, so no receipt-email purpose beyond the optional address (10-26 file §4.3). The notice keeps the optional address because D127 offers the field wherever a connector can issue the electronic receipt.
- Roles: the venue controls orders and paying; Restro processes (10-21, 10-28 Q17); the location check is joint (10-28 Q18); Restro alone controls platform security.
- D119 names Turnstile "managed mode"; Martin 10-29 and D122’s note on D119 then fixed it to **invisible**. The code runs it as `interaction-only` (`apps/web/src/guest/turnstile.ts`): nothing shows unless Cloudflare is unsure, then a box to tap. The notice says so.
- D119 and the consent screen's own text (D121, D122): the screens already tell the guest who checks, that nothing is stored, the alternatives and that they can stop. The notice repeats it with the rest.

## 8. Every open point, in one list

**[LAWYER]: interpretation, not a plain rule.** I record these on #52.

- [LAWYER: whether pay-first or a waiter adding to the same bill is an "equivalent alternative"; question 2 of the 10-20 file.] (3.4 Risks and measures)
- [LAWYER: whether an allergy note is health data under Art. 9, and what the basis is, since the guest chooses to write it for the venue's staff.] (3.4 Risks and measures)
- [LAWYER: question 3 of the 10-20 file, after the pilot.] (3.4 Risks and measures)
- [LAWYER: that "not high" finding; question 5 of the 10-20 file.] (3.5 Conclusion)
- [LAWYER: to confirm the clause set] (5. The venue agreement clauses)
- [LAWYER: the split of liability between the parties.] (Annex A. Joint control of the location check (GDPR Art. 26))
- [LAWYER: question 4 of the 10-20 file, joint versus independent control.] (Annex A. Joint control of the location check (GDPR Art. 26))
- [LAWYER: whether Н-18 чл. 52к, ал. 3 (a venue on listed software keeps the information its POS exchanges with) covers Restro's own records and Log; question 17 of the 10-21 file.] (Annex B. Processing on the venue's behalf (GDPR Art. 28))
- [LAWYER: whether to offer a report in place of an on-site audit.] (Annex B. Processing on the venue's behalf (GDPR Art. 28))
- [LAWYER: whether this reuse takes the check outside the exemption of Art. 4а(4)(2) of the Electronic Commerce Act; asked on #52 after the pilot.] (The privacy notice, "The check that you are not a robot")
- [LAWYER: confirm that an order made from a phone at the table is not a distance contract, and what that means for the right of withdrawal.] (The guest terms, "Orders and bills are with the venue")
- [LAWYER: whether the pay screen must show the venue’s legal name and company number itself when the venue trades under a brand that differs from its company name.] (The guest terms, "Paying in the app")
- [LAWYER: the wording of the prepayment and refund notice; the venue’s accountant on who issues the receipt when a guest never arrives.] (The guest terms, "Bookings and prepayments")
- [LAWYER: whether any limit on Restro’s liability to a guest can be drafted at all, and in what words.] (The guest terms, "Responsibility")

**[MARTIN]: facts nobody has given.** Visible placeholders in the drafts.

- [MARTIN: name, role, date] (3. A short DPIA (Restro, for all venues))
- [MARTIN: legal name, seat, address, company number (ЕИК), contact email, and whether a data protection officer is appointed] (4. Restro's records of processing (Art. 30))
- [MARTIN: Restro's privacy contact email] (Annex A. Joint control of the location check (GDPR Art. 26))
- [MARTIN: legal entity, address and contact point per sub-processor] (Annex C. Sub-processors of Restro, dated 2026-12-11)
- [MARTIN: the production host, still open (D172), and its legal entity] (Annex C. Sub-processors of Restro, dated 2026-12-11)
- [MARTIN: Restro’s legal name, seat, address and company number (ЕИК)] (The privacy notice, "Who is responsible")
- [MARTIN: Restro’s privacy contact email] (The privacy notice, "Who is responsible")
- [MARTIN: Restro’s legal name, seat, address, company number (ЕИК) and contact email] (The guest terms, "What Restro is to you")

**[UNKNOWN]: periods or facts the decisions and the code do not state.**

- [UNKNOWN] (1.2 Retention, with its source)
- [UNKNOWN: a fixed period] (1.2 Retention, with its source)
- [UNKNOWN: the field test's results; not yet recorded.] (3.4 Risks and measures)
- [UNKNOWN: a fixed period; the lawyer’s term for how long a venue may keep a guest’s record, D140.] (3.4 Risks and measures)
- [UNKNOWN: where the team-alert provider and the email service process.] (3.4 Risks and measures)
- [UNKNOWN: the class of a tripped limit] (4.1 Restro as controller (Art. 30(1)))
- [UNKNOWN: confirm it is wired; where it processes; its transfer basis] (Annex C. Sub-processors of Restro, dated 2026-12-11)
- [UNKNOWN: where it processes; confirm no alert carries a guest's name or contact] (Annex C. Sub-processors of Restro, dated 2026-12-11)
- [UNKNOWN: how long Restro’s web host and Cloudflare keep their own request logs, and whether the host logs headers; to be checked before the pilot, D122 §9.] (The privacy notice, "Technical records and backups")
- [UNKNOWN: whether the team-alert provider processes outside the European Economic Area, and whether any alert carries a guest’s name or contact.] (The privacy notice, "Who receives your data")

## Sources

The decisions and files named at the top, and: `apps/worker/src/jobs/purge.ts` (the periods), `packages/core/src/service/log.ts` (`NIGHT_RETENTION_DAYS`, `RECORD_RETENTION_MONTHS`), `packages/db/src/schema.ts` (`song_requests`, `sent_order_notes`, `payments`), `docs/architecture/stack.md` (sub-processors, backups), `docs/architecture/data-architecture.md` (service tables, notices), `GLOSSARY.md`. Outside: EDPB Opinion 22/2024 on processors and sub-processors, para. 31 (the dated list); EDPB Guidelines 07/2020 on controller and processor; WP248 rev.01; GDPR Arts. 5, 6, 7, 13, 26, 28, 30, 32, 35, 36; Commission Decision 2021/915; КЗЛД, https://www.cpdp.bg/en/ (contact: 2 Prof. Tsvetan Lazarov Blvd., Sofia 1592, kzld@cpdp.bg, read 12-11).
