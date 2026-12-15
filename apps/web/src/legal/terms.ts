// Restro’s terms for guests (#812, T31; D72, D110, D127 §1.6, D136, D163, D189, D203). A draft, as
// `privacy.ts` is: a section with an open point says so (`open`) and carries a visible `[MARTIN: …]`,
// `[LAWYER: …]` or `[UNKNOWN: …]` marker. The sources of every line are in
// `docs/deliverables/2026-12-11-t31-guest-privacy-terms-dpa.md`. The payment provider is
// `{provider}`: the page fills the name in from the web app’s connectors (`documents.ts`).
import type { LegalDocument } from './types'

export const TERMS_VERSION = '0.1'
export const TERMS_DATE = '2026-12-11'

export const TERMS_EN: LegalDocument = {
  id: 'terms',
  lang: 'en',
  title: 'Terms for guests',
  version: TERMS_VERSION,
  date: TERMS_DATE,
  intro:
    'These terms cover the Restro pages you open at a venue: the menu, ordering, paying, song requests and bookings. Restro is the service. What you buy, you buy from the venue.',
  sections: [
    {
      id: 'what',
      heading: 'What Restro is to you',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Restro is a service run for the venue. It shows you the venue’s menu and lets you send an order to the venue, pay its bill, ask the DJ for a song and ask for a booking from your phone. Restro does not sell you food, drink or entertainment, and does not hold your money.',
        },
        {
          kind: 'p',
          text: 'Restro: [MARTIN: Restro’s legal name, seat, address, company number (ЕИК) and contact email].',
        },
      ],
    },
    {
      id: 'orders',
      heading: 'Orders and bills are with the venue',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'The venue sells to you. Its prices are shown in euro with VAT. The menu is the venue’s, and so are the allergen and ingredient details on it.',
            'When you send an order, it goes onto your table’s bill at the venue’s till. The page says “Added to your bill” only once the till has it. If it cannot say so, it tells you, and nothing is promised.',
            'The venue’s staff can still change, refuse or take back what is on the bill, as they always could. What the bill shows is what the till holds.',
            'Questions and complaints about what you ordered, its price or the service go to the venue. Its legal name, company number (ЕИК) and address are behind “About the venue” on the pay screen.',
            'You order and are served in the venue. We treat this as a contract made on the venue’s premises, which carries no right to withdraw for food and drink served to you. [LAWYER: confirm that an order made from a phone at the table is not a distance contract, and what that means for the right of withdrawal.]',
          ],
        },
      ],
    },
    {
      id: 'location',
      heading: 'The location check',
      blocks: [
        {
          kind: 'p',
          text: 'To add to your table’s bill, the venue and Restro check your location, with your consent (see the privacy notice). If you say no, you can still see the menu, pay first where the venue offers it, call a waiter or order from your waiter.',
        },
      ],
    },
    {
      id: 'paying',
      heading: 'Paying in the app',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'You pay by card through {provider}, on the venue’s own account. {provider} processes the payment for the venue. Restro never receives or holds your money.',
            'You see the lines, the total in euro with VAT and the tip before you pay. The tip is optional and starts at zero. It goes to the venue, and it is not a service charge. No fee is added for paying by card.',
            'The venue sets the smallest card payment. Below it the Pay button is greyed and says so.',
            'The bank may ask you to confirm the payment. If the bill changed since you opened it, the page says so and shows the new bill before you pay.',
            'You are charged only once the venue’s till has closed what you paid for. If it cannot, the money is released and the page says “Nothing was charged”. If the page cannot tell, it says the venue is checking and you do not need to pay again.',
            'Your receipt is the venue’s own, from its till. Your waiter brings it. The payment confirmation in the app is not a receipt.',
            'Complaints and refunds go to the venue, which can refund you from its own payment account. If your bank starts a dispute, the venue answers it.',
            '[LAWYER: whether the pay screen must show the venue’s legal name and company number itself when the venue trades under a brand that differs from its company name.]',
          ],
        },
      ],
    },
    {
      id: 'songs',
      heading: 'Song requests and greetings',
      blocks: [
        {
          kind: 'list',
          items: [
            'The song search uses YouTube’s catalogue. By using the song requests you agree to be bound by the YouTube Terms of Service (https://www.youtube.com/t/terms).',
            'A request is a request: the DJ decides whether and when to play your song. Nothing promises a time or a place beyond the place the page shows.',
            'When you ask, your money is held, not taken. It is taken only when the DJ marks your song played. It is released, never taken, if the DJ does not play it, if the time shown on the screen passes without a play, or if the night ends first. A release is not a refund: nothing was taken, so nothing goes back.',
            'You can take your request back while it is still waiting, not once it has reached the DJ.',
            'Everyone who pays for a request tonight pays the same price. Requests paid for come before free ones, and among them the song with the most money behind it comes first.',
            'A greeting is its own order, at its own price, with its own hold. You can attach it to a song of yours that has not played yet, or order it alone. Nothing you type is read out before the DJ has seen it, and the DJ may refuse it: the money for a refused greeting is released, and you may order another. The money for a greeting is taken only when the DJ marks it said.',
            'If a request asked for with money is not marked at all, you are not charged.',
            'If you give an email, the payment provider sends you its own receipt once the money is taken. It is not a fiscal receipt.',
          ],
        },
      ],
    },
    {
      id: 'bookings',
      heading: 'Bookings and prepayments',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'A booking you make on the booking page is a request until the venue answers. The venue confirms it, giving it its spots, or declines it. A request nobody answers is declined at the end of the night. Each answer, and everything that happens to your money, reaches you by email.',
            'You can book only inside the venue’s working hours.',
            'Where the venue asks for a prepayment, you read its own prepayment and refund wording before you pay. The money is held, not taken, until the booking is answered: it is taken when the venue confirms (or at once where the venue confirms automatically) and released if the venue declines. If a hold runs out, the request stays open and marked as no longer paid, and the venue can offer you the payment link again.',
            'Refunds follow the venue’s own policy, through the venue. The prepayment’s fiscal receipt is the venue’s. [LAWYER: the wording of the prepayment and refund notice; the venue’s accountant on who issues the receipt when a guest never arrives.]',
          ],
        },
      ],
    },
    {
      id: 'use',
      heading: 'Using the pages fairly',
      blocks: [
        {
          kind: 'list',
          items: [
            'Order from the table you are at. Do not use programs to send orders, payments or requests, and do not try to order onto a bill that is not yours or from outside the venue.',
            'The pages limit how often a phone may send, to keep one person from blocking the others at the table. If you hit a limit, the page says so, and a short wait is enough.',
          ],
        },
      ],
    },
    {
      id: 'availability',
      heading: 'When the service pauses',
      blocks: [
        {
          kind: 'p',
          text: 'Ordering and paying can pause for a table or the whole venue, for example when the till does not answer or the venue pauses them. The menu stays, and the page shows the last bill it read, with its age. Order from your waiter meanwhile.',
        },
      ],
    },
    {
      id: 'responsibility',
      heading: 'Responsibility',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Restro answers for how the service works: that your order and your payment are handled as the page says. The venue answers for what it sells. Nothing here limits the rights you have by law as a consumer. [LAWYER: whether any limit on Restro’s liability to a guest can be drafted at all, and in what words.]',
        },
      ],
    },
    {
      id: 'law',
      heading: 'Law and complaints',
      blocks: [
        {
          kind: 'p',
          text: 'Bulgarian law applies. Take a complaint to the venue first. You can also turn to the Commission for Consumer Protection (КЗП), and about your personal data to the Commission for Personal Data Protection (КЗЛД), as the privacy notice says.',
        },
      ],
    },
    {
      id: 'changes',
      heading: 'Changes to these terms',
      blocks: [
        {
          kind: 'p',
          text: 'When the terms change, their version and date at the top change. A change applies to what you start afterwards.',
        },
      ],
    },
  ],
}

export const TERMS_BG: LegalDocument = {
  id: 'terms',
  lang: 'bg',
  title: 'Общи условия за гости',
  version: TERMS_VERSION,
  date: TERMS_DATE,
  intro:
    'Тези условия обхващат страниците на Restro, които отваряте в заведението: менюто, поръчките, плащането, заявките за песни и резервациите. Restro е услугата. Каквото купувате, го купувате от заведението.',
  sections: [
    {
      id: 'what',
      heading: 'Какво е Restro за вас',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Restro е услуга, която се предоставя за заведението. Тя ви показва менюто на заведението и ви позволява от телефона си да изпратите поръчка към заведението, да платите сметката му, да поискате песен от диджея и да поискате резервация. Restro не ви продава храна, напитки или развлечение и не държи парите ви.',
        },
        {
          kind: 'p',
          text: 'Restro: [MARTIN: фирма, седалище, адрес, ЕИК и имейл за контакт на Restro].',
        },
      ],
    },
    {
      id: 'orders',
      heading: 'Поръчките и сметките са при заведението',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'Заведението ви продава. Цените му са в евро с ДДС. Менюто е на заведението, както и данните за алергените и съставките в него.',
            'Когато изпратите поръчка, тя отива към сметката на масата ви в касовата система на заведението. Страницата казва „Добавено към сметката ви“ едва когато касовата система го е приела. Ако не може да каже това, ви го казва и нищо не се обещава.',
            'Служителите на заведението могат да променят, откажат или върнат това, което е в сметката, както винаги са могли. Сметката показва това, което държи касовата система.',
            'Въпросите и оплакванията за поръчаното, цената му или обслужването се отправят към заведението. Фирмата, ЕИК и адресът му са зад „Данни за заведението“ на екрана за плащане.',
            'Поръчвате и ви обслужват в заведението. Приемаме, че това е договор, сключен в търговския обект, който няма право на отказ за поднесени ви храна и напитки. [LAWYER: потвърждение, че поръчка от телефона на масата не е договор от разстояние, и какво означава това за правото на отказ.]',
          ],
        },
      ],
    },
    {
      id: 'location',
      heading: 'Проверка на местоположението',
      blocks: [
        {
          kind: 'p',
          text: 'За да добавите към сметката на масата си, заведението и Restro проверяват местоположението ви с вашето съгласие (вижте политиката за поверителност). Ако откажете, пак можете да гледате менюто, да плащате първо там, където заведението предлага това, да извикате сервитьор или да поръчате при сервитьора.',
        },
      ],
    },
    {
      id: 'paying',
      heading: 'Плащане в приложението',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'Плащате с карта през {provider}, по собствената сметка на заведението. {provider} обработва плащането за заведението. Restro никога не получава и не държи парите ви.',
            'Виждате редовете, общата сума в евро с ДДС и бакшиша, преди да платите. Бакшишът е по желание и започва от нула. Отива при заведението и не е такса за обслужване. За плащане с карта не се добавя такса.',
            'Заведението определя най-малкото плащане с карта. Под него бутонът за плащане е изсивен и го казва.',
            'Банката може да поиска да потвърдите плащането. Ако сметката се е променила, откакто сте я отворили, страницата го казва и показва новата сметка, преди да платите.',
            'Таксувани сте едва когато касовата система на заведението е приключила платеното от вас. Ако не може, парите се освобождават и страницата казва „Нищо не е таксувано“. Ако страницата не може да каже, пише, че заведението проверява и не е нужно да плащате отново.',
            'Бележката ви е на заведението, от касовата му система. Сервитьорът ви я носи. Потвърждението за плащане в приложението не е бележка.',
            'Оплакванията и възстановяванията са при заведението, което може да ви възстанови сума от собствената си платежна сметка. Ако банката ви започне спор, заведението отговаря на него.',
            '[LAWYER: трябва ли екранът за плащане сам да показва фирмата и ЕИК на заведението, когато то работи под търговско име, различно от фирмата.]',
          ],
        },
      ],
    },
    {
      id: 'songs',
      heading: 'Заявки за песни и поздрави',
      blocks: [
        {
          kind: 'list',
          items: [
            'Търсенето на песни ползва каталога на YouTube. Като използвате заявките за песни, вие се съгласявате да бъдете обвързани от Условията за ползване на YouTube (https://www.youtube.com/t/terms).',
            'Заявката е молба: диджеят решава дали и кога да пусне песента ви. Нищо не обещава час или място освен мястото, което показва страницата.',
            'Когато заявите, парите ви се задържат, не се вземат. Вземат се само когато диджеят отбележи песента ви като пусната. Освобождават се и никога не се вземат, ако диджеят не я пусне, ако времето, показано на екрана, мине без пускане или ако вечерта свърши преди това. Освобождаването не е възстановяване: нищо не е взето, така че няма какво да се връща.',
            'Можете да оттеглите заявката си, докато още чака, не и след като е стигнала до диджея.',
            'Всеки, който плаща за заявка тази вечер, плаща една и съща цена. Платените заявки са преди безплатните, а сред тях първа е песента, за която са платени най-много пари.',
            'Поздравът е отделна поръчка, с отделна цена и отделно задържане. Можете да го прикачите към своя песен, която още не е пусната, или да го поръчате сам. Нищо написано от вас не се чете на глас, преди диджеят да го е видял, и той може да го откаже: парите за отказан поздрав се освобождават и можете да поръчате друг. Парите за поздрав се вземат само когато диджеят го отбележи като прочетен.',
            'Ако заявка, поискана с пари, изобщо не бъде отбелязана, не се таксувате.',
            'Ако дадете имейл, доставчикът на плащания ви изпраща собствена бележка, щом парите бъдат взети. Тя не е фискален бон.',
          ],
        },
      ],
    },
    {
      id: 'bookings',
      heading: 'Резервации и предплащане',
      open: true,
      blocks: [
        {
          kind: 'list',
          items: [
            'Резервация, която правите на страницата за резервации, е заявка, докато заведението не отговори. Заведението я потвърждава, като ѝ дава места, или я отказва. Заявка, на която никой не отговори, се отказва в края на вечерта. Всеки отговор и всичко, което се случва с парите ви, стига до вас по имейл.',
            'Можете да резервирате само в работното време на заведението.',
            'Където заведението иска предплата, четете неговия текст за предплатата и възстановяването, преди да платите. Парите се задържат, не се вземат, докато резервацията не получи отговор: вземат се, когато заведението потвърди (или веднага, когато заведението потвърждава автоматично), и се освобождават, ако заведението откаже. Ако задържането изтече, заявката остава отворена и отбелязана като вече неплатена, а заведението може да ви предложи връзката за плащане отново.',
            'Възстановяванията следват собствените правила на заведението и минават през него. Фискалният бон за предплатата е на заведението. [LAWYER: текстът на съобщението за предплата и възстановяване; счетоводителят на заведението — кой издава бона, когато гост не дойде.]',
          ],
        },
      ],
    },
    {
      id: 'use',
      heading: 'Коректно ползване на страниците',
      blocks: [
        {
          kind: 'list',
          items: [
            'Поръчвайте от масата, на която сте. Не използвайте програми за изпращане на поръчки, плащания или заявки и не се опитвайте да поръчвате към чужда сметка или отвън заведението.',
            'Страниците ограничават колко често може да изпраща един телефон, за да не пречи един човек на останалите на масата. Ако стигнете ограничение, страницата го казва и кратко изчакване е достатъчно.',
          ],
        },
      ],
    },
    {
      id: 'availability',
      heading: 'Когато услугата е на пауза',
      blocks: [
        {
          kind: 'p',
          text: 'Поръчките и плащането могат да са на пауза за маса или за цялото заведение, например когато касовата система не отговаря или заведението ги спре. Менюто остава, а страницата показва последно прочетената сметка с възрастта ѝ. Междувременно поръчвайте при сервитьора.',
        },
      ],
    },
    {
      id: 'responsibility',
      heading: 'Отговорност',
      open: true,
      blocks: [
        {
          kind: 'p',
          text: 'Restro отговаря за това как работи услугата: поръчката и плащането ви да се обработват така, както казва страницата. Заведението отговаря за това, което продава. Нищо тук не ограничава правата, които имате по закон като потребител. [LAWYER: може ли изобщо да се напише ограничение на отговорността на Restro към гост и с какви думи.]',
        },
      ],
    },
    {
      id: 'law',
      heading: 'Приложим закон и жалби',
      blocks: [
        {
          kind: 'p',
          text: 'Прилага се българското право. Отнесете оплакването първо към заведението. Можете да се обърнете и към Комисията за защита на потребителите (КЗП), а за личните си данни — към Комисията за защита на личните данни (КЗЛД), както казва политиката за поверителност.',
        },
      ],
    },
    {
      id: 'changes',
      heading: 'Промени в тези условия',
      blocks: [
        {
          kind: 'p',
          text: 'Когато условията се променят, версията и датата им горе се променят. Промяната важи за това, което започнете след нея.',
        },
      ],
    },
  ],
}
