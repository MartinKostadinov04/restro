// Restro’s privacy notice for guests (#812, T31; D119, D121, D122 §8–9, D127, D111, D142, D163,
// D189, D203). A draft: each section that still carries an open point says so (`open`), and the
// point is written into the text as a visible `[MARTIN: …]`, `[LAWYER: …]` or `[UNKNOWN: …]` marker.
// The drafts and the sources of every line are in
// `docs/deliverables/2026-12-11-t31-guest-privacy-terms-dpa.md`. The payment provider is
// `{provider}`: the page fills the name in from the web app’s connectors (`documents.ts`).
//
// Retention figures come from the decisions and the code only: the Log 31 days or 18 months
// (D122 §9), order notes and the unsent order 31 days, sent orders and payments 18 months from
// their service day (D111, D127), a dispute 6 months past its close (D122 §8).
import type { LegalDocument } from './types'

export const PRIVACY_VERSION = '0.1'
export const PRIVACY_DATE = '2026-12-11'

export const PRIVACY_EN: LegalDocument = {
  id: 'privacy',
  lang: 'en',
  title: 'Privacy notice',
  version: PRIVACY_VERSION,
  date: PRIVACY_DATE,
  intro:
    'This is Restro’s notice. Restro runs the menu, ordering, paying, song-request and booking pages you opened at a venue. The venue has its own notice for what it does with your orders and payments: the screen that brought you here links to it.',
  sections: [
    {
      id: 'who',
      heading: 'Who is responsible',
      open: true,
      blocks: [
        { kind: 'p', text: 'Several parties handle your data, and each has its own part.' },
        {
          kind: 'list',
          items: [
            'The venue you are at decides what is ordered and paid and why. It is the controller of your orders, your bill, your payments and your bookings. Its legal name, company number (ЕИК) and address are behind “About the venue” on the pay screen.',
            'Restro processes those orders, payments and bookings for the venue, on the venue’s instructions. Restro: [MARTIN: Restro’s legal name, seat, address and company number (ЕИК)].',
            'For the location check, the venue and Restro decide together and are joint controllers (GDPR Art. 26). The venue switches the check on and sets its spot and radius. Restro designed the check and runs it. Each answers for its own part, and you can use your rights against either. Restro is the one contact for it: [MARTIN: Restro’s privacy contact email].',
            'Restro alone is the controller of the limits and alerts that protect the service from abuse, such as how often a phone tried to send an order.',
            '{provider} is the payment provider. It takes your card details itself and decides for itself what it keeps for fraud checks and the law. Restro never sees your card number.',
          ],
        },
      ],
    },
    {
      id: 'phone',
      heading: 'What the pages keep on your phone',
      blocks: [
        {
          kind: 'p',
          text: 'The pages keep on your phone only what the thing you use needs. None of it identifies you, and none of it is used for advertising.',
        },
        {
          kind: 'list',
          items: [
            'Your language choice: a cookie for that venue’s menu, 180 days.',
            'For song requests, a random code that tells the queue which requests are yours: a cookie, 36 hours. Restro keeps only a one-way hash of it.',
            'Your table’s code, the menu’s layout, a pass from the location check and a random payment code while a payment, a song’s hold or a booking’s prepayment is under way: until you close the tab.',
            'While you pay the bill: a random payment code, your answer to the location check and the email address you gave for a receipt, if you gave one. They end with the night and are deleted on your next visit.',
          ],
        },
        {
          kind: 'p',
          text: 'The venue’s own cookie notice lists every item with its name and its lifetime.',
        },
      ],
    },
    {
      id: 'location',
      heading: 'The location check',
      blocks: [
        {
          kind: 'p',
          text: 'Before you add to your table’s bill or send an order onto it, the venue and Restro check that your phone is in the venue, so nobody outside can order onto your table’s bill.',
        },
        {
          kind: 'list',
          items: [
            'Your consent is the basis: the Allow button on the screen (GDPR Art. 6(1)(a); the Electronic Commerce Act, Art. 4а). Your phone asks again, because the screen’s consent is to the venue and Restro, and the phone’s own prompt names neither.',
            'Your phone sends its position with the request. The server compares it with the venue’s spot in memory and drops it at once. It is never stored, logged or sent to error reports.',
            'What is kept: that the check passed, and the version of the consent text, on the order record. No coordinates and no identifier of your phone. That record is kept as long as the order (see Orders).',
            'A pass from a passed check stays on your phone for 2 hours by default (the venue can set 30 minutes to 6 hours). It ends with your table’s sitting and never lasts past the night.',
            'You can say no, or stop at any time with “Stop location check” on the screen. Then you can still see the menu, pay first where the venue offers it, call a waiter or order from your waiter. Stopping does not undo what was already done.',
          ],
        },
      ],
    },
    {
      id: 'bot-check',
      heading: 'The check that you are not a robot',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'When you send an order, start a payment or send a booking request, Cloudflare Turnstile checks that you are not a program. Usually you see nothing; only if Cloudflare is unsure does a box appear for you to tap. Cloudflare reads signals from your browser for this, such as your IP address and browser details.',
        },
        {
          kind: 'list',
          items: [
            'Cloudflare does this for Restro, to protect your table’s bill from fake orders (GDPR Art. 6(1)(f), legitimate interest). Without it, anyone could flood a table’s bill.',
            'Cloudflare’s own terms also let it use these signals to improve its bot detection, as a controller of its own. We cannot switch that off. [LAWYER: whether this reuse takes the check outside the exemption of Art. 4а(4)(2) of the Electronic Commerce Act; asked on #52 after the pilot.]',
            'Cloudflare may process the data in the United States, under the EU–US Data Privacy Framework. Restro keeps nothing of these signals.',
          ],
        },
      ],
    },
    {
      id: 'orders',
      heading: 'Orders and order notes',
      blocks: [
        {
          kind: 'p',
          text: 'The venue is the controller. Restro keeps what it needs to send your order to the venue’s till and to show it on the bill: the items, quantities, the price shown, any note you wrote on an item, the table and the time. The basis is the contract between you and the venue (GDPR Art. 6(1)(b)). The record is also the evidence if you say “I ordered and it never came”.',
        },
        {
          kind: 'list',
          items: [
            'The order you build at the table, before you send it: erased with its night, 31 days at the latest.',
            'Notes you write on items: erased 31 days after the night.',
            'The sent order (items, quantities, prices, table, time, the consent version): kept 18 months from its service day, which ends at 07:00 by default. After that only the night’s totals remain, with no name or note.',
            'The venue’s Log of what happened in service (orders and their states, pauses, alerts): kept 31 days. Payment entries and changes to the venue’s limits and permissions are kept 18 months.',
            'No identifier of your phone, device or IP address stays on an order record past the night.',
          ],
        },
      ],
    },
    {
      id: 'payments',
      heading: 'Payments',
      blocks: [
        {
          kind: 'p',
          text: 'You pay by card through {provider}, on the venue’s own account. Your card details go from your browser to {provider}. Restro never sees them. {provider} is the controller of your card data for its own purposes: read its privacy notice (it is linked on the pay screen).',
        },
        {
          kind: 'list',
          items: [
            'What Restro keeps on the payment record: the lines you chose and their prices, the tip, each step with its time (held, moved, closed, taken or released), the table and bar, the result of the bank’s check (3-D Secure), the payment’s reference and authorisation code at {provider}, and the venue’s receipt number. No card digits and no identifier of your phone, device or IP address.',
            'Why: to carry out your payment for the venue, and to give the venue the evidence to answer a dispute (GDPR Art. 6(1)(b) and (f)).',
            'How long: 18 months from the service day. While a dispute is open, and for 6 months after it closes, longer.',
            'A receipt email you give on the pay screen is kept only until the payment closes, and then erased. It is never in a log. The receipt itself is the venue’s own, issued by its till, never by Restro.',
            'The venue keeps its own accounting records of the sale for the periods the law sets. Those are the venue’s.',
          ],
        },
      ],
    },
    {
      id: 'songs',
      heading: 'Song requests and greetings',
      blocks: [
        {
          kind: 'p',
          text: 'The venue is the controller. A request has no table and no bill.',
        },
        {
          kind: 'list',
          items: [
            'What Restro keeps: the song, the name you chose to show (only if you gave one), the greeting words you typed, the hold on your card and how the request ended, with the one-way hash of your song cookie. Nothing you type in a greeting is read out before the DJ has seen it.',
            'How long: the request and its greeting, 18 months from its night. The cookie itself lasts 36 hours.',
            'An email you give for the provider’s receipt goes to {provider} with the hold. Restro erases its own copy when the hold ends, at the capture or the release. {provider} keeps the address on the payment.',
            'The song search sends what you type from Restro’s server to a music provider (YouTube) and gets song titles back. Your phone does not talk to the provider, and the search is not linked to you.',
            'Your money is held, never taken, until the DJ marks your song played or your greeting read. Releasing a hold is not a refund: nothing was taken.',
          ],
        },
      ],
    },
    {
      id: 'bookings',
      heading: 'Bookings',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'The venue is the controller. For a booking Restro keeps your name, phone, email, the party’s size, the night and spot, your note, and the venue’s answer. Everything that happens to your booking or your money reaches you by email. The basis is the steps you ask the venue to take before a contract, and the contract itself (GDPR Art. 6(1)(b)).',
        },
        {
          kind: 'list',
          items: [
            'The venue keeps its guest records and reservations while it uses Restro. Nothing is erased on a timer. [UNKNOWN: a fixed period; the lawyer’s term for how long a venue may keep a guest’s record, D140.]',
            'You can ask the venue to erase your guest record. Your past reservations then keep only the party and the table.',
            'A prepayment is a payment: it is kept as described under Payments, 18 months. {provider} keeps its own record of the card.',
          ],
        },
      ],
    },
    {
      id: 'usage',
      heading: 'Counts of how the pages are used',
      blocks: [
        {
          kind: 'p',
          text: 'Restro counts how a night went: that a menu was opened, which dish was opened, a language chosen, the steps of an order and a payment. These counts hold no name, phone number, email, IP address, device identifier, user agent, position or text you typed, and nothing links one visit to another. They are kept 18 months.',
        },
      ],
    },
    {
      id: 'technical',
      heading: 'Technical records and backups',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'Error reports leave personal data out. Your table’s code is kept out of error reports and logs.',
            'Backups of the database are kept 30 days. A record erased earlier can remain in a backup until then.',
            'A venue deleted in Restro can be restored for 30 days, and its data is then erased, except payment records, which wait for their 18 months.',
            '[UNKNOWN: how long Restro’s web host and Cloudflare keep their own request logs, and whether the host logs headers; to be checked before the pilot, D122 §9.]',
          ],
        },
      ],
    },
    {
      id: 'recipients',
      heading: 'Who receives your data',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'The venue and its staff: your orders, bill, payments, bookings, song requests and greetings. The DJ sees the song, the name you chose to show and your greeting.',
            'The venue’s till provider: the lines of your order, as the venue’s own processor.',
            '{provider}: the payment, as described above.',
            'Restro’s service providers, who process for Restro in the European Union unless said otherwise below: hosting, the database (Ireland), file storage and delivery, Cloudflare (delivery, rate limits and the robot check), an email service for booking and receipt emails, error reporting without personal data, and alerts to the Restro team. The venue can read the dated list of them.',
            'Cloudflare may process data in the United States under the EU–US Data Privacy Framework. [UNKNOWN: whether the team-alert provider processes outside the European Economic Area, and whether any alert carries a guest’s name or contact.]',
          ],
        },
        { kind: 'p', text: 'Restro does not sell your data and does not use it for advertising.' },
      ],
    },
    {
      id: 'rights',
      heading: 'Your rights and how to use them',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'You may ask to see your data, to have it corrected or erased, to restrict or object to its use, and to receive it. Where you gave consent, you can withdraw it at any time. Withdrawing does not affect what was done before.',
        },
        {
          kind: 'list',
          items: [
            'About an order, a payment or a booking: ask the venue.',
            'About the location check, or anything Restro does itself: write to [MARTIN: Restro’s privacy contact email]. We answer within one month.',
            'You can complain to the Commission for Personal Data Protection (КЗЛД): 2 Prof. Tsvetan Lazarov Blvd., Sofia 1592, kzld@cpdp.bg, www.cpdp.bg.',
          ],
        },
        {
          kind: 'p',
          text: 'No decision about you is made by a machine with a legal or similar effect. The limits on how often a phone may send are technical and apply to everyone alike.',
        },
      ],
    },
    {
      id: 'changes',
      heading: 'Changes to this notice',
      blocks: [
        {
          kind: 'p',
          text: 'When this notice changes, its version and date at the top change. A change that matters to you, such as a new purpose, is shown where you meet it.',
        },
      ],
    },
  ],
}

export const PRIVACY_BG: LegalDocument = {
  id: 'privacy',
  lang: 'bg',
  title: 'Политика за поверителност',
  version: PRIVACY_VERSION,
  date: PRIVACY_DATE,
  intro:
    'Това е политиката на Restro. Restro поддържа менюто, поръчките, плащането, заявките за песни и резервациите, които отворихте в заведението. Заведението има своя политика за това, което прави с поръчките и плащанията ви: екранът, от който стигнахте дотук, сочи към нея.',
  sections: [
    {
      id: 'who',
      heading: 'Кой отговаря',
      open: true,
      blocks: [
        { kind: 'p', text: 'С данните ви работят няколко страни и всяка има своя дял.' },
        {
          kind: 'list',
          items: [
            'Заведението, в което сте, решава какво се поръчва и плаща и защо. То е администратор на поръчките, сметката, плащанията и резервациите ви. Фирмата, ЕИК и адресът му са зад „Данни за заведението“ на екрана за плащане.',
            'Restro обработва тези поръчки, плащания и резервации за заведението и по негови указания. Restro: [MARTIN: фирма, седалище, адрес и ЕИК на Restro].',
            'За проверката на местоположението заведението и Restro решават заедно и са съвместни администратори (чл. 26 от GDPR). Заведението включва проверката и задава мястото и радиуса ѝ. Restro я е проектирало и я изпълнява. Всеки отговаря за своя дял и можете да упражните правата си спрямо всеки от тях. Restro е единственият контакт за нея: [MARTIN: имейл на Restro за въпроси по поверителността].',
            'Само Restro е администратор на ограниченията и сигналите, които пазят услугата от злоупотреба, например колко често телефон е опитал да изпрати поръчка.',
            '{provider} е доставчикът на плащания. Той приема данните от картата ви сам и сам решава какво пази за проверки срещу измами и по закон. Restro никога не вижда номера на картата ви.',
          ],
        },
      ],
    },
    {
      id: 'phone',
      heading: 'Какво пазят страниците на телефона ви',
      blocks: [
        {
          kind: 'p',
          text: 'Страниците пазят на телефона ви само необходимото за това, което ползвате. Нищо от него не ви идентифицира и нищо не се използва за реклама.',
        },
        {
          kind: 'list',
          items: [
            'Избраният от вас език: бисквитка за менюто на това заведение, 180 дни.',
            'За заявките за песни — случаен код, по който опашката знае кои заявки са ваши: бисквитка, 36 часа. Restro пази само еднопосочна хеш стойност от него.',
            'Кодът на масата, изгледът на менюто, пропуск от проверката на местоположението и случаен код на плащането, докато тече плащане, задържане за песен или предплата за резервация: докато затворите раздела.',
            'Докато плащате сметката — случаен код на плащането, отговорът ви за проверката на местоположението и имейлът за бележка, ако сте дали такъв. Те свършват с вечерта и се изтриват при следващото ви посещение.',
          ],
        },
        {
          kind: 'p',
          text: 'Бисквитките на заведението описват всеки елемент с името и срока му.',
        },
      ],
    },
    {
      id: 'location',
      heading: 'Проверка на местоположението',
      blocks: [
        {
          kind: 'p',
          text: 'Преди да добавите към сметката на масата си или да изпратите поръчка към нея, заведението и Restro проверяват дали телефонът ви е в заведението, за да не може никой отвън да поръчва към сметката на масата ви.',
        },
        {
          kind: 'list',
          items: [
            'Основанието е вашето съгласие: бутонът „Разреши“ на екрана (чл. 6, пар. 1, буква а от GDPR; чл. 4а от Закона за електронната търговия). Телефонът ви пита отново, защото съгласието на екрана е към заведението и Restro, а запитването на телефона не назовава нито едното, нито другото.',
            'Телефонът ви изпраща позицията си със заявката. Сървърът я сравнява с мястото на заведението в паметта и веднага я изхвърля. Тя никога не се съхранява, не се записва в дневници и не се изпраща към докладите за грешки.',
            'Пази се само това, че проверката е минала, и версията на текста на съгласието, към записа на поръчката. Няма координати и няма идентификатор на телефона ви. Записът се пази колкото и поръчката (вижте „Поръчки“).',
            'Пропуск от минала проверка остава на телефона ви 2 часа по подразбиране (заведението може да зададе от 30 минути до 6 часа). Той свършва със седенето на масата ви и никога не надхвърля вечерта.',
            'Можете да откажете или да спрете по всяко време с „Спри проверката на местоположението“ на екрана. Тогава пак можете да гледате менюто, да плащате първо там, където заведението предлага това, да извикате сервитьор или да поръчате при сервитьора. Спирането не отменя вече направеното.',
          ],
        },
      ],
    },
    {
      id: 'bot-check',
      heading: 'Проверката, че не сте робот',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Когато изпращате поръчка, започвате плащане или изпращате заявка за резервация, Cloudflare Turnstile проверява, че не сте програма. Обикновено не виждате нищо; само ако Cloudflare се съмнява, се показва поле, което да натиснете. За нея Cloudflare чете сигнали от браузъра ви, например IP адреса и данни за браузъра.',
        },
        {
          kind: 'list',
          items: [
            'Cloudflare го прави за Restro, за да защити сметката на масата ви от фалшиви поръчки (чл. 6, пар. 1, буква е от GDPR, законен интерес). Без нея всеки би могъл да залее сметката на масата.',
            'Условията на Cloudflare му позволяват да използва тези сигнали и за да подобрява разпознаването на ботове, като администратор със свои цели. Не можем да изключим това. [LAWYER: дали тази повторна употреба изважда проверката извън изключението на чл. 4а, ал. 4, т. 2 от Закона за електронната търговия; питаме по #52 след пилота.]',
            'Cloudflare може да обработва данните в Съединените щати, по Рамката за защита на данните ЕС–САЩ. Restro не пази нищо от тези сигнали.',
          ],
        },
      ],
    },
    {
      id: 'orders',
      heading: 'Поръчки и бележки към поръчки',
      blocks: [
        {
          kind: 'p',
          text: 'Заведението е администратор. Restro пази това, което му трябва, за да изпрати поръчката ви към касовата система на заведението и да я покаже в сметката: артикулите, количествата, показаната цена, бележката, ако сте писали такава към артикул, масата и часа. Основанието е договорът между вас и заведението (чл. 6, пар. 1, буква б от GDPR). Записът е и доказателство, ако кажете „поръчах и не дойде“.',
        },
        {
          kind: 'list',
          items: [
            'Поръчката, която съставяте на масата, преди да я изпратите: изтрива се с вечерта си, най-късно след 31 дни.',
            'Бележките към артикулите: изтриват се 31 дни след вечерта.',
            'Изпратената поръчка (артикули, количества, цени, маса, час, версията на съгласието): пази се 18 месеца от работния ден, който по подразбиране свършва в 07:00. След това остават само сборовете за вечерта, без име и бележка.',
            'Дневникът на заведението за случилото се в работата (поръчки и състоянията им, паузи, сигнали): пази се 31 дни. Записите за плащания и промените в ограниченията и правата на заведението се пазят 18 месеца.',
            'Идентификатор на телефона, устройството или IP адреса ви не остава към запис на поръчка след вечерта.',
          ],
        },
      ],
    },
    {
      id: 'payments',
      heading: 'Плащания',
      blocks: [
        {
          kind: 'p',
          text: 'Плащате с карта през {provider}, по собствената сметка на заведението. Данните от картата ви отиват от браузъра ви направо при {provider}. Restro никога не ги вижда. {provider} е администратор на данните от картата ви за свои цели: прочетете неговата политика за поверителност (връзката е на екрана за плащане).',
        },
        {
          kind: 'list',
          items: [
            'Какво пази Restro в записа на плащането: избраните от вас редове и цените им, бакшишът, всяка стъпка с часа ѝ (задържане, преместване, приключване, взимане или освобождаване), масата и бара, резултатът от проверката на банката (3-D Secure), номерът на плащането и кодът за одобрение при {provider} и номерът на бележката на заведението. Без цифри от карта и без идентификатор на телефона, устройството или IP адреса ви.',
            'Защо: за да изпълни плащането ви за заведението и да му даде доказателствата, с които да отговори на спор (чл. 6, пар. 1, букви б и е от GDPR).',
            'Колко дълго: 18 месеца от работния ден. Докато има отворен спор, и 6 месеца след приключването му, по-дълго.',
            'Имейл за бележка, който дадете на екрана за плащане, се пази само докато плащането приключи и после се изтрива. Той никога не е в дневник. Самата бележка е на заведението и се издава от касовата му система, никога от Restro.',
            'Заведението води свои счетоводни записи за продажбата за сроковете, които определя законът. Те са на заведението.',
          ],
        },
      ],
    },
    {
      id: 'songs',
      heading: 'Заявки за песни и поздрави',
      blocks: [
        {
          kind: 'p',
          text: 'Заведението е администратор. Заявката няма маса и няма сметка.',
        },
        {
          kind: 'list',
          items: [
            'Какво пази Restro: песента, името, което сте избрали да се показва (само ако сте дали такова), думите на поздрава, които сте написали, задържането върху картата ви и как е приключила заявката, заедно с еднопосочната хеш стойност на бисквитката ви за песните. Нищо от написаното в поздрав не се прочита на глас, преди диджеят да го е видял.',
            'Колко дълго: заявката и поздравът ѝ, 18 месеца от вечерта им. Самата бисквитка трае 36 часа.',
            'Имейл, който давате за бележката на доставчика, отива при {provider} със задържането. Restro изтрива своето копие, когато задържането свърши — при взимането или при освобождаването. {provider} пази адреса към плащането.',
            'Търсенето на песни изпраща написаното от вас от сървъра на Restro към доставчик на музика (YouTube) и получава заглавия на песни. Телефонът ви не се свързва с доставчика, а търсенето не е свързано с вас.',
            'Парите ви се задържат и не се вземат, докато диджеят не отбележи песента ви като пусната или поздрава ви като прочетен. Освобождаването на задържане не е възстановяване: нищо не е било взето.',
          ],
        },
      ],
    },
    {
      id: 'bookings',
      heading: 'Резервации',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Заведението е администратор. За резервация Restro пази името, телефона, имейла, големината на компанията, вечерта и мястото, бележката ви и отговора на заведението. Всичко, което се случва с резервацията или парите ви, стига до вас по имейл. Основанието са стъпките, които искате заведението да предприеме преди договор, и самият договор (чл. 6, пар. 1, буква б от GDPR).',
        },
        {
          kind: 'list',
          items: [
            'Заведението пази гостовите си досиета и резервациите, докато ползва Restro. Нищо не се изтрива по таймер. [UNKNOWN: определен срок; срокът, който ще определи юристът, за колко дълго заведение може да пази досието на гост, D140.]',
            'Можете да поискате от заведението да изтрие досието ви. Тогава миналите ви резервации пазят само компанията и масата.',
            'Предплатата е плащане: пази се така, както е описано в „Плащания“, 18 месеца. {provider} води свой запис за картата.',
          ],
        },
      ],
    },
    {
      id: 'usage',
      heading: 'Броячи за ползването на страниците',
      blocks: [
        {
          kind: 'p',
          text: 'Restro брои как е минала една вечер: че е отворено меню, кое ястие е отворено, избран ли е език, стъпките на поръчка и плащане. В тези броячи няма име, телефон, имейл, IP адрес, идентификатор на устройство, данни за браузъра, позиция или написан от вас текст и нищо не свързва едно посещение с друго. Пазят се 18 месеца.',
        },
      ],
    },
    {
      id: 'technical',
      heading: 'Технически записи и резервни копия',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'Докладите за грешки не съдържат лични данни. Кодът на масата ви се държи извън докладите за грешки и дневниците.',
            'Резервните копия на базата данни се пазят 30 дни. Запис, изтрит по-рано, може да остане в копие дотогава.',
            'Изтрито в Restro заведение може да се възстанови до 30 дни, после данните му се изтриват, освен записите за плащания, които чакат своите 18 месеца.',
            '[UNKNOWN: колко дълго хостът на уеб приложението на Restro и Cloudflare пазят собствените си дневници със заявки и записва ли хостът заглавията; да се провери преди пилота, D122 §9.]',
          ],
        },
      ],
    },
    {
      id: 'recipients',
      heading: 'Кой получава данните ви',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'Заведението и служителите му: поръчките, сметката, плащанията, резервациите, заявките за песни и поздравите ви. Диджеят вижда песента, името, което сте избрали да се показва, и поздрава ви.',
            'Доставчикът на касовата система на заведението: редовете от поръчката ви, като обработващ данни на заведението.',
            '{provider}: плащането, както е описано по-горе.',
            'Доставчиците на услуги на Restro, които обработват данни за Restro в Европейския съюз, освен ако е казано друго по-долу: хостинг, базата данни (Ирландия), съхранение и доставка на файлове, Cloudflare (доставка, ограничения на честотата и проверката за роботи), имейл услуга за имейлите за резервации и бележки, докладване на грешки без лични данни и сигнали към екипа на Restro. Заведението може да прочете датирания им списък.',
            'Cloudflare може да обработва данни в Съединените щати по Рамката за защита на данните ЕС–САЩ. [UNKNOWN: обработва ли доставчикът на сигналите към екипа данни извън Европейското икономическо пространство и може ли сигнал да носи име или контакт на гост.]',
          ],
        },
        {
          kind: 'p',
          text: 'Restro не продава данните ви и не ги използва за реклама.',
        },
      ],
    },
    {
      id: 'rights',
      heading: 'Вашите права и как да ги упражните',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Можете да поискате да видите данните си, да се поправят или изтрият, да се ограничи или да възразите срещу използването им и да ги получите. Където сте дали съгласие, можете да го оттеглите по всяко време. Оттеглянето не засяга направеното преди това.',
        },
        {
          kind: 'list',
          items: [
            'За поръчка, плащане или резервация: питайте заведението.',
            'За проверката на местоположението или за нещо, което Restro прави само: пишете на [MARTIN: имейл на Restro за въпроси по поверителността]. Отговаряме до един месец.',
            'Можете да подадете жалба до Комисията за защита на личните данни (КЗЛД): бул. „Проф. Цветан Лазаров“ № 2, София 1592, kzld@cpdp.bg, www.cpdp.bg.',
          ],
        },
        {
          kind: 'p',
          text: 'Никакво решение за вас не се взема от машина с правно или подобно значение. Ограниченията колко често може да изпраща един телефон са технически и важат еднакво за всички.',
        },
      ],
    },
    {
      id: 'changes',
      heading: 'Промени в тази политика',
      blocks: [
        {
          kind: 'p',
          text: 'Когато политиката се промени, версията и датата горе се променят. Промяна, която има значение за вас, например нова цел, се показва там, където я срещате.',
        },
      ],
    },
  ],
}
