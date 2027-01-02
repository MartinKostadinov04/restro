import { describe, expect, it } from 'vitest'

import { ALERT_RULES, PAYMENT_REFUND_ROUTE_OFF_KIND } from './alert-rules'
import {
  type AlertLocale,
  alertLocale,
  alertMessage,
  clearedLine,
  digestMessage,
  doneButtonText,
  doneLine,
  linkedMessage,
  reminderMessage,
  restroTeamName,
  type TelegramAnswer,
  tableLabel,
  telegramAnswer,
} from './alert-text'

const context = (locale: AlertLocale) => ({
  locale,
  venueName: 'Club Nova',
  tableLabel: tableLabel(locale, { name: null, number: '7' }),
  source: 'barsy',
})

const unconfirmed = {
  kind: 'order_unconfirmed',
  details: {
    reference: 'K7Q',
    items: [
      { name: 'Gin tonic', options: [], qty: 2 },
      { name: 'Mojito', options: ['no mint'], qty: 1 },
    ],
    notes: 'a guest note that must never travel',
    delivery: {},
  },
}

describe('alertLocale', () => {
  it('words Bulgarian for bg_BG and English for anything else', () => {
    expect(alertLocale('bg_BG')).toBe('bg')
    for (const other of ['en_GB', 'en_US', 'de_DE', '', null, undefined]) {
      expect(alertLocale(other)).toBe('en')
    }
  })
})

describe('restroTeamName', () => {
  it('stands where a name would after Done by, in the venue’s language (D211)', () => {
    const at = new Date('2026-10-26T21:10:00Z')
    const line = (locale: AlertLocale) =>
      doneLine(restroTeamName(locale), at, 'Europe/Sofia', locale)
    expect(line('en')).toBe('Done by Restro’s team, 23:10')
    expect(line('bg')).toBe('Готово от екипа на Restro, 23:10')
  })
})

describe('tableLabel', () => {
  it('uses the table’s own name, else its number, in the venue’s language', () => {
    expect(tableLabel('en', { name: 'Terrace 3', number: '7' })).toBe('Terrace 3')
    expect(tableLabel('en', { name: null, number: '7' })).toBe('Table 7')
    expect(tableLabel('bg', { name: null, number: '7' })).toBe('Маса 7')
    expect(tableLabel('bg', { name: null, number: null })).toBeNull()
  })
})

type Step = 'new' | 'reminder' | 'back' | 'still_paused'

/** Every kind the alerts word, in both languages: kind, details, step, EN title, BG title. */
const KINDS: readonly [string, Record<string, unknown>, Step, string, string][] = [
  [
    'order_unconfirmed',
    unconfirmed.details,
    'new',
    'Table 7: an order couldn’t be confirmed',
    'Маса 7: изпратена поръчка без потвърждение',
  ],
  [
    'ordering_paused',
    {},
    'new',
    'Ordering is paused at Club Nova',
    'Поръчките в Club Nova са спрени',
  ],
  [
    'ordering_paused',
    {},
    'reminder',
    'Ordering is still paused at Club Nova',
    'Поръчките в Club Nova все още са спрени',
  ],
  [
    'ordering_paused',
    {},
    'still_paused',
    'Ordering is still paused at Club Nova',
    'Поръчките в Club Nova все още са спрени',
  ],
  [
    'ordering_paused',
    {},
    'back',
    'Ordering is back at Club Nova',
    'Поръчките в Club Nova са пуснати отново',
  ],
  [
    'ordering_paused',
    { scope: 'bar', barName: 'Rooftop' },
    'new',
    'Ordering is paused at Rooftop, Club Nova',
    'Поръчките в Rooftop, Club Nova са спрени',
  ],
  [
    'pre_opening_check',
    {},
    'new',
    'Club Nova can’t open: Restro can’t work with barsy',
    'Club Nova не може да отвори: Restro не може да работи с barsy',
  ],
  [
    'order_pace',
    {},
    'new',
    'Club Nova: Table 7 hit the order pace limit',
    'Club Nova: Маса 7 достигна лимита за поръчки',
  ],
  [
    'order_rate',
    {},
    'new',
    'Club Nova: Table 7 changed its order too fast',
    'Club Nova: поръчката на Маса 7 се променя твърде бързо',
  ],
  [
    'connection_unstable',
    {},
    'new',
    'Club Nova: the connection to barsy is unstable',
    'Club Nova: връзката с barsy е нестабилна',
  ],
  [
    'connection_unreadable',
    { pauseId: 'pa_1' },
    'new',
    'Club Nova: Restro can’t read barsy’s answers. Check the connector.',
    'Club Nova: Restro не може да разчете отговорите на barsy. Проверете конектора.',
  ],
  [
    'table_code_block',
    {},
    'new',
    'Club Nova: a network was blocked after too many wrong table codes',
    'Club Nova: мрежа е блокирана след твърде много грешни кодове на маси',
  ],
  [
    'item_out_of_stock',
    { name: 'Mojito' },
    'new',
    'Out of stock in barsy: Mojito. Hidden from the guest menu.',
    'Изчерпано в barsy: Mojito. Скрито от менюто за гостите.',
  ],
  [
    'item_out_of_stock',
    {},
    'new',
    'Out of stock in barsy: an item. Hidden from the guest menu.',
    'Изчерпано в barsy: артикул. Скрито от менюто за гостите.',
  ],
  [
    'payment_unconfirmed',
    {},
    'new',
    'Table 7: a card payment is unconfirmed',
    'Маса 7: плащане с карта без потвърждение',
  ],
  [
    'payment_lines_not_back',
    {},
    'new',
    'Table 7: a card payment’s items are not back on the table',
    'Маса 7: артикулите на плащане с карта не са върнати на масата',
  ],
  [
    'payment_check_failed',
    {},
    'new',
    'Table 7: a card payment was stopped before closing',
    'Маса 7: плащане с карта е спряно преди приключване',
  ],
  [
    'payment_stranded',
    {},
    'new',
    'Table 7: check where a card payment’s items are',
    'Маса 7: проверете къде са артикулите от плащане с карта',
  ],
  [
    'bill_to_close',
    {},
    'new',
    'Table 7: close the empty bill in barsy',
    'Маса 7: приключете празната сметка в barsy',
  ],
  [
    'payment_capture_failed',
    {},
    'new',
    'Club Nova: a closed bill’s card payment couldn’t be taken (Table 7)',
    'Club Nova: плащане с карта по приключена сметка не можа да бъде взето (Маса 7)',
  ],
  [
    'paying_unstable',
    {},
    'new',
    'Club Nova: card payments in the app are unstable',
    'Club Nova: плащането с карта в приложението е нестабилно',
  ],
  [
    'payment_hold_expired',
    {},
    'new',
    'Club Nova: a card payment’s hold ran out before anyone answered (Table 7)',
    'Club Nova: блокираната сума на плащане с карта изтече преди някой да отговори (Маса 7)',
  ],
  ['something_new', { secret: 'x' }, 'new', 'Club Nova: something_new', 'Club Nova: something_new'],
]

describe('alertMessage, in both languages, for every kind', () => {
  it.each(KINDS)('%s %j at %s', (kind, details, step, en, bg) => {
    expect(alertMessage({ kind, details }, context('en'), step).title).toBe(en)
    expect(alertMessage({ kind, details }, context('bg'), step).title).toBe(bg)
  })

  it('says where a card payment’s items should be, and what to do if they are not there', () => {
    const body = (locale: AlertLocale) =>
      alertMessage({ kind: 'payment_stranded', details: {} }, context(locale), 'new').body
    expect(body('en')).toBe('If they aren’t on the guests’ table in barsy, move them back.')
    expect(body('bg')).toBe('Ако не са на масата на гостите в barsy, върнете ги там.')
  })

  it('says why an empty bill is staff’s to close: nothing is left on it, or a payment was stopped (#1465)', () => {
    const body = (locale: AlertLocale, details: Record<string, unknown>) =>
      alertMessage({ kind: 'bill_to_close', details }, context(locale), 'new').body
    expect(body('en', {})).toBe('Nothing is left on it, but Restro can’t close it itself.')
    expect(body('bg', {})).toBe('В нея не остана нищо, но Restro не може да я приключи.')
    expect(body('en', { stopped: true })).toBe(
      'A payment was stopped and its items are back on the guests’ table. Restro can’t close this bill itself. Until it’s closed, this payment table can’t take another payment.',
    )
    expect(body('bg', { stopped: true })).toBe(
      'Плащане беше спряно и артикулите му са върнати на масата на гостите. Restro не може да приключи тази сметка. Докато е отворена, тази маса за плащане не може да приеме друго плащане.',
    )
  })

  it('words the Unconfirmed order’s items, reference and where to check', () => {
    expect(alertMessage(unconfirmed, context('en'), 'new').body).toBe(
      '2 × Gin tonic, 1 × Mojito (no mint), ref K7Q. Check the bill in barsy.',
    )
    expect(alertMessage(unconfirmed, context('bg'), 'new').body).toBe(
      '2 × Gin tonic, 1 × Mojito (no mint), номер K7Q. Проверете сметката в barsy.',
    )
  })

  it.each(['en', 'bg'] as const)(
    'never carries a note, the delivery state or unknown details (%s)',
    (locale) => {
      const known = alertMessage(unconfirmed, context(locale), 'new')
      const unknown = alertMessage(
        { kind: 'something_new', details: { secret: 'x' } },
        context(locale),
        'new',
      )
      for (const message of [known, unknown]) {
        expect(`${message.title} ${message.body}`).not.toMatch(/guest note|delivery|secret/)
      }
    },
  )

  it('says a refused release charged the card only when the provider says it captured (#112)', () => {
    const refused = (code: string, locale: 'en' | 'bg') =>
      alertMessage({ kind: 'payment_release_refused', details: { code } }, context(locale), 'new')
        .body
    expect(refused('key_reused', 'en')).toBe(
      'The card was not charged, but an amount may still be held on it. Restro keeps checking.',
    )
    expect(refused('already_captured', 'en')).toBe(
      'The card was charged. Refund the guest with the payment provider if needed.',
    )
    expect(refused('already_captured', 'bg')).toMatch(/^Картата е таксувана\./)
    expect(refused('key_reused', 'bg')).toMatch(/^Картата не е таксувана, но /)
    // A hold that ran out unanswered: nothing charged, and where to look; never an amount.
    const expired = alertMessage(
      { kind: 'payment_hold_expired', details: { amountMinor: 2200 } },
      context('en'),
      'new',
    )
    expect(expired.body).toBe(
      'Nothing was charged. The bill may be closed in barsy: if so, collect the payment. If not, move its items back from the payment table.',
    )
    expect(`${expired.title} ${expired.body}`).not.toMatch(/22/)
  })

  it('names a table that has no label as just "a table"', () => {
    const none = { ...context('en'), tableLabel: null }
    expect(alertMessage({ kind: 'order_pace', details: {} }, none, 'new').title).toBe(
      'Club Nova: A table hit the order pace limit',
    )
    expect(
      alertMessage({ kind: 'order_pace', details: {} }, { ...none, locale: 'bg' }, 'new').title,
    ).toBe('Club Nova: Маса достигна лимита за поръчки')
  })
})

describe('the paused alert’s body, by cause (#921)', () => {
  const paused = (
    cause: unknown,
    locale: AlertLocale,
    receiver?: 'push' | 'venueTelegram' | 'team',
  ) =>
    alertMessage(
      { kind: 'ordering_paused', details: cause === undefined ? {} : { scope: 'venue', cause } },
      context(locale),
      'new',
      receiver,
    )
  const BODIES: readonly [string, string, string][] = [
    [
      'pos_unreachable',
      'Restro can’t reach barsy. Ordering resumes by itself when the connection is back. You don’t need to do anything.',
      'Restro няма връзка с barsy. Поръчките ще се пуснат сами, щом връзката се върне. Не е нужно да правите нищо.',
    ],
    [
      'unconfirmed_orders',
      'Orders couldn’t be confirmed in barsy. Check those orders in the Log. Ordering resumes by itself when barsy answers again.',
      'Поръчки не можаха да се потвърдят в barsy. Проверете ги в Дневника. Поръчките се пускат сами, щом barsy отговори отново.',
    ],
    [
      'training_mode',
      'barsy is in training mode. Switch training mode off in barsy; ordering resumes by itself.',
      'barsy е в режим на обучение. Изключете режима на обучение в barsy и поръчките ще се пуснат сами.',
    ],
    [
      'fiscal_device',
      'barsy’s fiscal device isn’t working. Fix the fiscal device; ordering resumes by itself.',
      'Фискалното устройство на barsy не работи. Оправете фискалното устройство и поръчките ще се пуснат сами.',
    ],
    [
      'credentials',
      'barsy refused Restro’s login. Someone whose role includes connecting a POS should check Restro’s user in barsy and its password under Settings → Integrations; ordering resumes by itself.',
      'barsy отказа влизането на Restro. Човек, чиято роля включва свързване на POS система, трябва да провери потребителя на Restro в barsy и паролата му в Настройки → Интеграции. След това поръчките ще се пуснат сами.',
    ],
    [
      'no_rights',
      'Restro’s user in barsy lacks a right it needs. Whoever manages the users in barsy should check its rights there; ordering resumes by itself.',
      'Потребителят на Restro в barsy няма нужните права. Който управлява потребителите в barsy, трябва да провери правата му там. След това поръчките ще се пуснат сами.',
    ],
    [
      'cash_desk_missing',
      'Restro’s cash desk is missing in barsy. Whoever manages the settings of barsy should set it up again there; ordering resumes by itself.',
      'Работното място на Restro липсва в barsy. Който управлява настройките на barsy, трябва да го настрои отново там. След това поръчките ще се пуснат сами.',
    ],
    [
      'period_closed',
      'The day is closed in barsy. Open the new day in barsy; ordering resumes by itself.',
      'Денят в barsy е приключен. Отворете новия ден в barsy и поръчките ще се пуснат сами.',
    ],
    [
      'pos_answer_unreadable',
      'Restro can’t read barsy’s answers. Restro’s team has been told; ordering resumes by itself once they fix it. You don’t need to do anything.',
      'Restro не може да разчете отговорите на barsy. Екипът на Restro е уведомен. Поръчките ще се пуснат сами, щом екипът отстрани проблема. Не е нужно да правите нищо.',
    ],
  ]

  it.each(BODIES)(
    'says what %s means, to the venue’s people, in both languages',
    (cause, en, bg) => {
      expect(paused(cause, 'en').body).toBe(en)
      expect(paused(cause, 'bg').body).toBe(bg)
      expect(paused(cause, 'en', 'push').body).toBe(en)
      expect(paused(cause, 'bg', 'venueTelegram').body).toBe(bg)
    },
  )

  it('keeps Restro’s team chat on the title alone', () => {
    for (const [cause] of BODIES) expect(paused(cause, 'en', 'team').body).toBe('')
  })

  it('says "a problem" for a cause with no words, and never its code', () => {
    for (const locale of ['en', 'bg'] as const) {
      const message = paused('made_up_code', locale)
      expect(message.body).toBe(
        locale === 'en'
          ? 'There is a problem with barsy. Restro’s team has been told.'
          : 'Има проблем с barsy. Екипът на Restro е уведомен.',
      )
      expect(message.body).not.toContain('made_up_code')
    }
  })

  it('says nothing more for a staff pause, an alert with no cause, or the back step', () => {
    expect(paused('staff', 'en').body).toBe('')
    expect(paused(undefined, 'en').body).toBe('')
    expect(
      alertMessage(
        { kind: 'ordering_paused', details: { cause: 'training_mode' } },
        context('en'),
        'back',
      ).body,
    ).toBe('')
  })

  it('keeps the title as it was', () => {
    expect(paused('training_mode', 'en').title).toBe('Ordering is paused at Club Nova')
    expect(paused('training_mode', 'bg').title).toBe('Поръчките в Club Nova са спрени')
  })
})

describe('reminderMessage, digestMessage, linkedMessage', () => {
  const one = alertMessage(unconfirmed, context('en'), 'new')

  it('marks a reminder in each language', () => {
    expect(reminderMessage(one, 'en').title).toBe(
      'Reminder: Table 7: an order couldn’t be confirmed',
    )
    expect(reminderMessage(one, 'bg').title).toBe(
      'Напомняне: Table 7: an order couldn’t be confirmed',
    )
  })

  it('keeps one message as it is and joins several into one push', () => {
    expect(digestMessage([one], 'Club Nova', 'bg')).toEqual(one)
    const other = alertMessage(unconfirmed, { ...context('en'), tableLabel: 'Table 9' }, 'new')
    const en = digestMessage([one, other], 'Club Nova', 'en')
    expect(en.title).toBe('2 alerts at Club Nova')
    expect(en.body).toBe(`${one.title}\n${other.title}`)
    expect(digestMessage([one, other], 'Club Nova', 'bg').title).toBe('2 сигнала в Club Nova')
  })

  it('puts a title and a body in one text', () => {
    expect(linkedMessage({ title: 'T', body: 'B' })).toBe('T\nB')
    expect(linkedMessage({ title: 'T', body: '' })).toBe('T')
  })
})

describe('doneLine', () => {
  const at = new Date('2026-10-23T23:14:00Z')

  it('names who and when, in the venue’s time and language', () => {
    expect(doneLine('Maria', at, 'Europe/Sofia')).toBe('Done by Maria, 02:14')
    expect(doneLine('Maria', at, 'Europe/Sofia', 'en')).toBe('Done by Maria, 02:14')
    expect(doneLine('Мария', at, 'Europe/Sofia', 'bg')).toBe('Готово от Мария, 02:14')
  })
})

describe('clearedLine', () => {
  it('says the day’s close cleared it, in the venue’s language', () => {
    expect(clearedLine()).toBe('Cleared at the end of the night')
    expect(clearedLine('bg')).toBe('Изчистено в края на вечерта')
  })
})

describe('telegramAnswer', () => {
  const ANSWERS: readonly TelegramAnswer[] = [
    'not_an_alert',
    'no_venue',
    'not_linked',
    'denied',
    'cannot',
    'already',
    'done',
    'failed',
  ]

  it('has every answer in both languages, and the two differ', () => {
    for (const answer of ANSWERS) {
      const en = telegramAnswer('en', answer)
      const bg = telegramAnswer('bg', answer)
      expect(en, answer).not.toBe('')
      expect(bg, answer).not.toBe('')
      expect(bg, answer).not.toBe(en)
      expect(bg, answer).toMatch(/[А-я]/)
    }
  })

  it('words the ones the ticket names', () => {
    expect(telegramAnswer('en', 'not_linked')).toBe(
      'Your Telegram is not linked to a Restro account.',
    )
    expect(telegramAnswer('en', 'already')).toBe('Already done.')
    expect(telegramAnswer('en', 'done')).toBe('Done.')
    expect(telegramAnswer('bg', 'already')).toBe('Вече е готово.')
    expect(telegramAnswer('bg', 'done')).toBe('Готово.')
  })
})

describe('doneButtonText', () => {
  it('words the Telegram button in the venue’s language', () => {
    expect(doneButtonText('en')).toBe('Done')
    expect(doneButtonText('bg')).toBe('Готово')
  })
})

describe("a pay-first sent order's question (#113, #115)", () => {
  it('asks whether the order is on its payment table, not about a receipt', () => {
    const alert = { kind: 'payment_unconfirmed', details: { question: 'till', reference: 'K8R' } }
    expect(alertMessage(alert, context('en'), 'new').body).toBe(
      'Check in barsy whether the order is on its payment table, then answer in Restro.',
    )
    expect(alertMessage(alert, context('bg'), 'new').body).toBe(
      'Проверете в barsy дали поръчката е на масата ѝ за плащане и отговорете в Restro.',
    )
  })

  it('says that only a part was paid by card where the rest is still to be collected (#1290)', () => {
    const part = (toCollectMinor: unknown) => ({
      kind: 'payment_unconfirmed',
      details: { question: 'paid', toCollectMinor },
    })
    expect(alertMessage(part(1500), context('en'), 'new')).toEqual({
      title: 'Table 7: part paid by card, the rest is still owed',
      body: 'Take the rest if it isn’t paid yet, close the bill in barsy, then answer in Restro.',
    })
    expect(alertMessage(part(1500), context('bg'), 'new')).toEqual({
      title: 'Маса 7: част е платена с карта, остатъкът още се дължи',
      body: 'Приемете остатъка, ако още не е платен, приключете сметката в barsy и отговорете в Restro.',
    })
    // Nothing left to collect, or a question about something else: today's words.
    for (const locale of ['en', 'bg'] as const) {
      const today = alertMessage(
        { kind: 'payment_unconfirmed', details: {} },
        context(locale),
        'new',
      )
      for (const left of [0, null, undefined]) {
        expect(alertMessage(part(left), context(locale), 'new')).toEqual(today)
      }
      const till = (more: object) =>
        alertMessage(
          { kind: 'payment_unconfirmed', details: { question: 'till', ...more } },
          context(locale),
          'new',
        )
      expect(till({ toCollectMinor: 1500 })).toEqual(till({}))
    }
  })

  it('keeps the receipt question for a close', () => {
    const alert = { kind: 'payment_unconfirmed', details: {} }
    expect(alertMessage(alert, context('en'), 'new').body).toBe(
      'Check in barsy whether its receipt printed, then answer in Restro.',
    )
  })

  it('carries no amount, in the push or the group', () => {
    const alert = {
      kind: 'payment_unconfirmed',
      details: { question: 'till', amountMinor: 3800, tipMinor: 200 },
    }
    for (const locale of ['en', 'bg'] as const) {
      const message = alertMessage(alert, context(locale), 'new')
      expect(`${message.title}${message.body}`).not.toMatch(/38|2\.00|200/)
    }
  })
})

const withProvider = (locale: AlertLocale) => ({ ...context(locale), provider: 'Stripe' })

describe('a payment Restro stopped because the provider refused its access (#1290)', () => {
  // Raised only once it is recorded that the card will never be charged: that is what lets it say so.
  const refused = { kind: 'payment_check_failed', details: { reason: 'access_refused' } }

  it('says who refused, that the card was not charged, and where to take the money', () => {
    expect(alertMessage(refused, withProvider('en'), 'new')).toEqual({
      title: 'Club Nova: a card payment wasn’t taken (Table 7)',
      body: 'Restro’s access was refused by Stripe. The card was not charged. Take the payment in barsy.',
    })
    expect(alertMessage(refused, withProvider('bg'), 'new')).toEqual({
      title: 'Club Nova: плащане с карта не е взето (Маса 7)',
      body: 'Достъпът на Restro е отказан от Stripe. Картата не е таксувана. Приемете плащането в barsy.',
    })
  })

  it('words the same payment left on its payment table the same way', () => {
    const stuck = { ...refused, kind: 'payment_stranded' }
    expect(alertMessage(stuck, withProvider('en'), 'new')).toEqual(
      alertMessage(refused, withProvider('en'), 'new'),
    )
  })

  it('keeps the words of a payment stopped for anything else', () => {
    const other = { kind: 'payment_check_failed', details: { reason: 'paying_paused' } }
    expect(alertMessage(other, withProvider('en'), 'new')).toEqual(
      alertMessage({ kind: 'payment_check_failed', details: {} }, withProvider('en'), 'new'),
    )
  })
})

describe('a payment Restro stopped after a card was charged (#1516)', () => {
  const working = { accountRemoved: false, guestsCanPayAgain: true }
  const over = { accountRemoved: true, guestsCanPayAgain: false }
  const words = {
    en: {
      title: 'Table 7: a card payment was stopped before closing',
      body: 'The bill changed, its payment table was busy or a card was refused, so it stopped before it closed. At least one card was already charged. Restro sends a full refund to each charged card.',
    },
    bg: {
      title: 'Маса 7: плащане с карта е спряно преди приключване',
      body: 'Сметката се промени, масата ѝ за плащане беше заета или някоя карта беше отказана, затова плащането спря преди приключване. Поне една карта вече е таксувана. За всяка таксувана карта Restro изпраща връщане на цялата сума.',
    },
  }

  it.each([
    ['en', {}],
    ['bg', {}],
    ['en', { reason: 'paying_paused' }],
    ['bg', { reason: 'paying_paused' }],
  ] as const)('says so where the app still takes payments (%s, %o)', (locale, details) => {
    const alert = { kind: 'payment_check_failed', details, cardCharged: working }
    expect(alertMessage(alert, withProvider(locale), 'new')).toEqual(words[locale])
  })

  // Nobody can pay again in the app, so the payment is taken in the POS (#1529).
  it.each([
    ['en', 'access_refused'],
    ['bg', 'access_refused'],
    ['en', 'access_removed'],
    ['bg', 'access_removed'],
  ] as const)('sends staff to the POS where Restro lost its access (%s, %s)', (locale, reason) => {
    const body = {
      en: 'At least one card was already charged. Restro will try to refund each charged card in full. Take the payment in barsy.',
      bg: 'Поне една карта вече е таксувана. За всяка таксувана карта Restro ще опита да върне цялата сума. Приемете плащането в barsy.',
    }
    const pos = { title: words[locale].title, body: body[locale] }
    const alert = { kind: 'payment_check_failed', details: { reason } }
    const unpayable = { ...alert, cardCharged: { accountRemoved: false, guestsCanPayAgain: false } }
    expect(alertMessage(unpayable, withProvider(locale), 'new')).toEqual(pos)
    // The venue removed Restro after the alert was raised for another reason.
    const removedLater = { ...alert, details: { reason: 'paying_paused' }, cardCharged: over }
    expect(alertMessage(removedLater, withProvider(locale), 'new')).toEqual(pos)
    // Guests can pay in the app again, but at another account: Restro can refund nothing at this one.
    const elsewhere = { ...alert, cardCharged: { accountRemoved: true, guestsCanPayAgain: true } }
    expect(alertMessage(elsewhere, withProvider(locale), 'new')).toEqual(pos)
    // Guests can pay in the app again, and Restro has the card's own account.
    const again = { ...alert, cardCharged: working }
    expect(alertMessage(again, withProvider(locale), 'new')).toEqual(words[locale])
  })

  it('keeps the words of a removed account where no card was charged', () => {
    const removed = { kind: 'payment_check_failed', details: { reason: 'access_removed' } }
    expect(alertMessage(removed, withProvider('en'), 'new')).toEqual(
      alertMessage({ kind: 'payment_check_failed', details: {} }, withProvider('en'), 'new'),
    )
  })
})

describe('a payment whose provider said only after its end that the card was charged (#1529)', () => {
  const late = {
    kind: 'payment_check_failed',
    details: { reason: 'access_removed' },
    chargedLate: 'late',
  } as const

  it.each([
    [
      'en',
      'Table 7: a card payment was stopped before closing',
      'Stripe said later that the card was charged. Restro won’t refund it. Someone who may follow up payments needs to refund the whole card payment through Stripe.',
    ],
    [
      'bg',
      'Маса 7: плащане с карта е спряно преди приключване',
      'По-късно дойде отговор от Stripe, че картата е таксувана. Restro няма да върне сумата. Човек, който може да проследява плащанията, трябва да върне цялото плащане с карта през Stripe.',
    ],
  ] as const)('says who said it, and who gives the money back (%s)', (locale, title, body) => {
    expect(alertMessage(late, withProvider(locale), 'new')).toEqual({ title, body })
  })

  it.each([
    [
      'en',
      'Table 7: a card was charged after a stopped payment',
      'Stripe said later that at least one card in this shared payment was charged.',
      'The payment provider said later that at least one card in this shared payment was charged.',
    ],
    [
      'bg',
      'Маса 7: карта е таксувана след спряно плащане',
      'По-късно дойде отговор от Stripe, че поне една карта от това общо плащане е таксувана.',
      'По-късно дойде отговор от доставчика на плащания, че поне една карта от това общо плащане е таксувана.',
    ],
  ] as const)(
    'says so of a shared payment, with or without a name (%s)',
    (locale, title, named, nameless) => {
      const shared = { ...late, chargedLate: 'late_shared' } as const
      const told = alertMessage(shared, withProvider(locale), 'new')
      expect(told.title).toBe(title)
      expect(told.body.startsWith(named)).toBe(true)
      const none = alertMessage(shared, { ...withProvider(locale), provider: null }, 'new')
      expect(none.body.startsWith(nameless)).toBe(true)
      // Never that the rest alone could be taken: it asks for each charged card in full.
      expect(none.body).not.toMatch(/Stripe|null|only the rest/)
    },
  )
})

describe("a booking's prepayment charged after it had ended (#1290)", () => {
  const raised = {
    kind: 'payment_check_failed',
    details: { reservationId: 'rs_1', paymentDate: '2027-01-09', providerKind: 'stripe' },
  } as const
  const BODIES = {
    booking: {
      en: 'said later that the card was charged. Don’t take the prepayment again. Check the amount in the payment account used then, and record it on the booking with “Record money…”.',
      bg: 'че картата е таксувана. Не вземайте предплащането отново.',
    },
    booking_twice: {
      en: 'said later that the first card was charged too, so the prepayment was paid twice. Someone who may follow up payments needs to refund the first card in full, in the payment account used then. Leave the second payment as it is.',
      bg: 'че и първата карта е таксувана, така че предплащането е платено два пъти.',
    },
    booking_deleted: {
      en: 'said later that the card was charged, but the booking is deleted. Someone who may follow up payments needs to refund the card in full, in the payment account used then.',
      bg: 'че картата е таксувана, но резервацията е изтрита.',
    },
  } as const

  it.each(['booking', 'booking_twice', 'booking_deleted'] as const)(
    '%s: says what to do, with the provider’s name or without one',
    (chargedLate) => {
      const of = (locale: AlertLocale, provider: string | null) =>
        alertMessage(
          { ...raised, chargedLate },
          { ...withProvider(locale), tableLabel: null, provider },
          'new',
        )
      expect(of('en', 'Stripe').title).toMatch(
        /^Club Nova: a booking’s prepayment was charged after all \(9 Jan 2027\)$/,
      )
      expect(of('bg', 'Stripe').title).toMatch(
        /^Club Nova: предплащане по резервация все пак е таксувано \(.*9.*2027.*\)$/,
      )
      expect(of('en', 'Stripe').body).toBe(`Stripe ${BODIES[chargedLate].en}`)
      expect(of('en', null).body).toBe(`The payment provider ${BODIES[chargedLate].en}`)
      for (const [provider, name] of [
        ['Stripe', 'Stripe'],
        [null, 'доставчика на плащания'],
      ] as const) {
        expect(
          of('bg', provider).body.startsWith(
            `По-късно дойде отговор от ${name}, ${BODIES[chargedLate].bg}`,
          ),
        ).toBe(true)
      }
    },
  )

  // The Log keeps whose alert it was, and no more: still a booking's words, never a table's.
  it('keeps a booking’s words on the Log, where only whose alert it is is kept', () => {
    const logged = { kind: 'payment_check_failed', details: { booking: true } }
    for (const locale of ['en', 'bg'] as const) {
      const { title } = alertMessage(logged, { ...context(locale), tableLabel: null }, 'new')
      expect(title).toContain(locale === 'en' ? 'a booking’s prepayment' : 'предплащане по')
    }
  })
})

describe('a card payment that failed where "a closed bill" or "not charged" is not true (#1290)', () => {
  const message = (details: Record<string, unknown>, locale: AlertLocale) =>
    alertMessage({ kind: 'payment_capture_failed', details }, withProvider(locale), 'new')

  it('says nothing of a closed bill for an order that is not closed', () => {
    for (const locale of ['en', 'bg'] as const) {
      const words = message({ billClosed: false }, locale)
      expect(`${words.title} ${words.body}`).not.toMatch(/closed|приключен/)
      expect(words).not.toEqual(message({}, locale))
    }
  })

  it('says to take the payment of an order whose bill is open at the till', () => {
    expect(message({ billClosed: false }, 'en')).toEqual({
      title: 'Club Nova: an order’s card payment couldn’t be taken (Table 7)',
      body: 'The card was not charged, and the order’s bill is still open in barsy. Take the payment there.',
    })
    expect(message({ billClosed: false }, 'bg').body).toBe(
      'Картата не е таксувана, а сметката на поръчката е още отворена в barsy. Приемете плащането там.',
    )
  })

  it('says it is not known if the card was charged, and where to check', () => {
    expect(message({ outcome: 'unknown' }, 'en').body).toBe(
      'It isn’t known if the card was charged. Check it in the account at Stripe that was used then, before anyone takes the money again.',
    )
    expect(message({ outcome: 'unknown' }, 'bg').body).toBe(
      'Не е ясно дали картата е таксувана. Проверете в сметката в Stripe, използвана тогава, преди някой да приеме парите отново.',
    )
  })
})

describe("a booking's prepayment not taken or stuck (#657, #661)", () => {
  const noTable = (locale: AlertLocale) => ({ ...context(locale), tableLabel: null })
  const booking = { paymentId: 'py_1', reservationId: 'rv_1', tableId: null, amountMinor: 2000 }

  it('words a refused capture by the booking, never a table or a bill', () => {
    const failed = { kind: 'payment_capture_failed', details: booking }
    expect(alertMessage(failed, noTable('en'), 'new')).toEqual({
      title: 'Club Nova: a booking’s prepayment couldn’t be taken',
      body: 'Nothing was charged, and the card hold was released.',
    })
    expect(alertMessage(failed, noTable('bg'), 'new')).toEqual({
      title: 'Club Nova: предплащане по резервация не можа да бъде взето',
      body: 'Нищо не е таксувано, а задържането по картата е освободено.',
    })
  })

  it('words a stuck prepayment by the booking', () => {
    const stuck = { kind: 'payment_stuck', details: { ...booking, state: 'cancelling' } }
    expect(alertMessage(stuck, noTable('en'), 'new').title).toBe(
      'Club Nova: a booking’s prepayment is not moving on',
    )
    expect(alertMessage(stuck, noTable('bg'), 'new').title).toBe(
      'Club Nova: предплащане по резервация не продължава',
    )
  })

  it('ends with the last call to the provider or the POS and its answer, as their codes (#1290)', () => {
    const table = { paymentId: 'py_1', tableId: 'tb_1', state: 'cancelling' }
    const song = { paymentId: 'py_1', songRequestId: 'sr_1', state: 'held', code: 'not_released' }
    const last = { lastCall: 'release', lastAnswer: 'access_lost' }
    for (const about of [table, song, { ...booking, state: 'held' }]) {
      const bodyOf = (details: Record<string, unknown>, locale: AlertLocale) =>
        alertMessage({ kind: 'payment_stuck', details }, noTable(locale), 'new').body
      expect(bodyOf({ ...about, ...last }, 'en')).toBe('Last call: release, answer: access_lost.')
      expect(bodyOf({ ...about, ...last }, 'bg')).toBe(
        'Последна заявка: release, отговор: access_lost.',
      )
      // No call yet, or one that is not whole: nothing is said of it.
      for (const details of [about, { ...about, lastCall: 'release' }]) {
        expect(bodyOf(details, 'en')).toBe('')
        expect(bodyOf(details, 'bg')).toBe('')
      }
    }
  })

  // The title says which fault it is, chosen by the code (#1214).
  it.each([
    [
      'capture_not_due',
      'Club Nova: a song request’s payment was taken when it was not due',
      'Club Nova: плащане за музикална заявка е взето, без да е било дължимо',
    ],
    [
      'captured_above_due',
      'Club Nova: more was taken for a song request than was due',
      'Club Nova: за музикална заявка е взето повече от дължимото',
    ],
    [
      'not_released',
      'Club Nova: a card hold for a song request should be released, but may still stand',
      'Club Nova: задържане по карта за музикална заявка трябва да бъде освободено, но може още да е в сила',
    ],
    [
      'not_taken',
      'Club Nova: a song request’s payment is due, but there is no record that it was taken',
      'Club Nova: плащане за музикална заявка е дължимо, но няма запис, че е взето',
    ],
    [
      undefined,
      'Club Nova: a song request’s payment needs checking',
      'Club Nova: плащане за музикална заявка трябва да се провери',
    ],
    [
      'something_else',
      'Club Nova: a song request’s payment needs checking',
      'Club Nova: плащане за музикална заявка трябва да се провери',
    ],
    [
      'toString',
      'Club Nova: a song request’s payment needs checking',
      'Club Nova: плащане за музикална заявка трябва да се провери',
    ],
  ])('words a stuck song payment by its code: %s', (code, en, bg) => {
    const details = {
      songRequestId: 'sr_1',
      state: 'held',
      ...(code === undefined ? {} : { code }),
    }
    const stuck = { kind: 'payment_stuck', details }
    expect(alertMessage(stuck, noTable('en'), 'new')).toEqual({ title: en, body: '' })
    expect(alertMessage(stuck, noTable('bg'), 'new')).toEqual({ title: bg, body: '' })
  })

  it('keeps a table’s and a booking’s title whatever the code says', () => {
    const code = 'not_released'
    expect(
      alertMessage(
        { kind: 'payment_stuck', details: { paymentId: 'py_1', code } },
        context('en'),
        'new',
      ).title,
    ).toMatch(/^Club Nova: a card payment is not moving on \(.+\)$/)
    expect(
      alertMessage({ kind: 'payment_stuck', details: { ...booking, code } }, noTable('en'), 'new')
        .title,
    ).toBe('Club Nova: a booking’s prepayment is not moving on')
  })

  it('words one nobody knows the outcome of by the booking, never a table (D214)', () => {
    const lost = { kind: 'payment_outcome_unknown', details: booking }
    expect(alertMessage(lost, noTable('en'), 'new').title).toBe(
      'Club Nova: not known if a booking’s prepayment was charged',
    )
    expect(alertMessage(lost, noTable('bg'), 'new').title).toBe(
      'Club Nova: не е ясно дали предплащане по резервация е таксувано',
    )
  })

  it('reads the Log’s own marker the same way, which keeps no details', () => {
    const logged = { kind: 'payment_stuck', details: { booking: true } }
    expect(alertMessage(logged, noTable('en'), 'new').title).toBe(
      'Club Nova: a booking’s prepayment is not moving on',
    )
  })
})

describe('a payment that has waited 30 minutes for access (#1290)', () => {
  const waiting = (step: string, requestId?: string) => ({
    kind: 'payment_access_waiting',
    details: {
      paymentId: 'py_1',
      providerKind: 'stripe',
      step,
      ...(requestId === undefined ? {} : { requestId }),
    },
  })
  const text = (locale: AlertLocale, step: string, requestId?: string, provider?: string) =>
    alertMessage(
      waiting(step, requestId),
      { ...context(locale), provider: provider ?? null },
      'new',
    )

  it.each([
    ['hold', 'the hold', 'задържането'],
    ['capture', 'the capture', 'вземането'],
    ['release', 'the release', 'освобождаването'],
    ['refund', 'the refund', 'връщането'],
  ])('names the step: %s', (step, en, bg) => {
    expect(text('en', step).title).toBe(`Club Nova: ${en} has waited 30 minutes`)
    expect(text('bg', step).title).toBe(`Club Nova: ${bg} чака от 30 минути`)
  })

  it('names the provider, the payment and the provider’s request', () => {
    expect(text('en', 'refund', 'req_9', 'Stripe').body).toBe(
      'Restro’s access is still refused by Stripe. Payment py_1, last request req_9.',
    )
    expect(text('bg', 'refund', 'req_9', 'Stripe').body).toBe(
      'Достъпът на Restro все още е отказан от Stripe. Плащане py_1, последна заявка req_9.',
    )
  })

  it('leaves out only what is not there: the request, and the provider’s name', () => {
    expect(text('en', 'refund').body).toBe(
      'Restro’s access is still refused by the payment provider. Payment py_1.',
    )
    expect(text('bg', 'refund').body).toBe(
      'Достъпът на Restro все още е отказан от доставчика на плащания. Плащане py_1.',
    )
  })
})

describe('a refund with no answer for 30 minutes (#1290)', () => {
  const stuck = (details: Record<string, unknown>) => ({
    kind: 'payment_stuck',
    details: { paymentId: 'py_1', state: 'captured', ...details },
  })
  const text = (
    locale: AlertLocale,
    details: Record<string, unknown> = { step: 'refund', providerKind: 'stripe' },
    provider: string | null = 'Stripe',
  ) => alertMessage(stuck(details), { ...context(locale), provider }, 'new')

  it('says that the refund waits, and that it isn’t known if the money went back', () => {
    expect(text('en')).toMatchObject({
      title: 'Club Nova: the refund has waited 30 minutes',
      body: 'There is no final answer from Stripe, so it isn’t known if the money went back. Restro keeps asking. Payment py_1.',
    })
    expect(text('bg')).toMatchObject({
      title: 'Club Nova: връщането чака от 30 минути',
      body: 'Няма окончателен отговор от Stripe, затова не е ясно дали сумата е върната. Restro продължава да пита. Плащане py_1.',
    })
  })

  it('says that the refund is on record there and can’t be saved, where that is why it waits', () => {
    const details = { step: 'refund', providerKind: 'stripe', waitsFor: 'record' }
    expect(text('en', details)).toMatchObject({
      title: 'Club Nova: the refund has waited 30 minutes',
      body: 'The refund is on record at Stripe, but Restro can’t save it. Restro keeps trying. Payment py_1.',
    })
    expect(text('bg', details)).toMatchObject({
      title: 'Club Nova: връщането чака от 30 минути',
      body: 'Връщането е отбелязано при Stripe, но Restro не успява да го запише. Restro продължава да опитва. Плащане py_1.',
    })
  })

  it('keeps the words of a missing answer for every other case', () => {
    for (const locale of ['en', 'bg'] as const) {
      const details = { step: 'refund', providerKind: 'stripe', waitsFor: 'answer' }
      expect(text(locale, details)).toEqual(text(locale))
    }
  })

  it('says the same of a refund of a booking’s prepayment, and of a song request', () => {
    for (const place of [{ reservationId: 'rv_1' }, { songRequestId: 'sq_1' }]) {
      expect(
        text('en', { step: 'refund', providerKind: 'stripe', tableId: null, ...place }).title,
      ).toBe('Club Nova: the refund has waited 30 minutes')
    }
  })

  it('keeps today’s title and no body for every other payment that is not moving on', () => {
    const today = { en: text('en', {}, null), bg: text('bg', {}, null) }
    expect(today.en.title).not.toContain('refund')
    for (const locale of ['en', 'bg'] as const) {
      expect(today[locale].body).toBe('')
      // An alert stored before its details carried the step and the provider.
      expect(text(locale, { step: 'refund' }).title).toBe(today[locale].title)
      expect(text(locale, { providerKind: 'stripe' }).title).toBe(today[locale].title)
    }
  })
})

describe('a sent refund that was never read back for a day (#1290)', () => {
  const text = (
    locale: AlertLocale,
    more: Record<string, unknown> = {},
    provider: string | null = 'Stripe',
  ) =>
    alertMessage(
      {
        kind: 'payment_stuck',
        details: {
          paymentId: 'py_1',
          step: 'refundRead',
          refundId: 'rf_1',
          providerKind: 'stripe',
          // Half past midnight in Sofia: the day of the venue's own clock.
          sentAt: '2026-12-24T22:30:00.000Z',
          ...more,
        },
      },
      { ...context(locale), timeZone: 'Europe/Sofia', provider },
      'new',
    )

  it('says when the refund was sent and that its record was never read back', () => {
    expect(text('en')).toMatchObject({
      title: 'Club Nova: a refund isn’t confirmed after a day',
      body: 'Payment py_1, refund sent 25 Dec 2026, 00:30. The record of it at Stripe was never read back.',
    })
    expect(text('bg')).toMatchObject({
      title: 'Club Nova: връщане без потвърждение повече от ден',
      body: 'Плащане py_1, връщането е изпратено на 25.12.2026, 00:30. Записът за него в Stripe така и не е прочетен.',
    })
  })

  it('names the payment provider where its name isn’t known', () => {
    expect(text('en', {}, null).body).toContain(
      'The record of it at the payment provider was never read back.',
    )
    expect(text('bg', {}, null).body).toContain(
      'Записът за него в доставчика на плащания така и не е прочетен.',
    )
  })

  it('says the same of a refund of a booking’s prepayment, and of a song request', () => {
    for (const place of [{ reservationId: 'rv_1' }, { songRequestId: 'sq_1' }]) {
      expect(text('en', { tableId: null, ...place }).title).toBe(
        'Club Nova: a refund isn’t confirmed after a day',
      )
    }
  })

  it('has the same title in the Log, which keeps no times', () => {
    const logged = { kind: 'payment_stuck', details: { step: 'refundRead' } }
    expect(alertMessage(logged, context('en'), 'new').title).toBe(
      'Club Nova: a refund isn’t confirmed after a day',
    )
  })
})

describe('the refund and dispute alerts (#222)', () => {
  const refunded = {
    kind: 'payment_refunded',
    // An amount in the details never reaches the group (decision log 5.8).
    details: { refundId: 'rf_1', amountMinor: 1234, providerKind: 'sim-pay' },
  }
  const disputed = {
    kind: 'payment_disputed',
    details: { paymentDate: '2026-10-28', amountMinor: 4600 },
  }

  it('tells the group the table, the provider and the POS, with no amount', () => {
    expect(alertMessage(refunded, { ...context('en'), provider: 'Stripe' }, 'new').title).toBe(
      'Table 7: a refund was made in Stripe. Make the storno in barsy.',
    )
    expect(alertMessage(refunded, { ...context('bg'), provider: 'Stripe' }, 'new').title).toBe(
      'Маса 7: направено е връщане в Stripe. Направете сторно в barsy.',
    )
    expect(alertMessage(refunded, context('en'), 'new').title).toContain('the payment provider')
  })

  it('words a booking’s prepayment refund without a table (#584)', () => {
    const prepayment = {
      kind: 'payment_refunded',
      details: { refundId: 'rf_3', reservationId: 'rv_1', tableId: null, providerKind: 'stripe' },
    }
    const noTable = (locale: AlertLocale) => ({ ...context(locale), tableLabel: null })
    expect(alertMessage(prepayment, { ...noTable('en'), provider: 'Stripe' }, 'new').title).toBe(
      'A booking’s prepayment was refunded in Stripe. Make the storno in barsy.',
    )
    expect(alertMessage(prepayment, { ...noTable('bg'), provider: 'Stripe' }, 'new').title).toBe(
      'Предплащане по резервация е върнато в Stripe. Направете сторно в barsy.',
    )
  })

  // Restro didn't know of a receipt when the alert was raised: the storno depends on one (#1290).
  it('asks for the storno only if a receipt was printed, where Restro did not know of one (#1290)', () => {
    const say = (locale: AlertLocale, details: object, tableLabel: string | null) =>
      alertMessage(
        { ...refunded, details: { ...refunded.details, ...details } },
        { ...context(locale), tableLabel, provider: 'Stripe' },
        'new',
      ).title
    const table = { receiptNotKnown: true }
    const booking = { receiptNotKnown: true, reservationId: 'rv_1', tableId: null }
    expect(say('en', table, 'Table 7')).toBe(
      'Table 7: a refund was made in Stripe. If a receipt was printed for the payment, make the storno in barsy.',
    )
    expect(say('bg', table, 'Маса 7')).toBe(
      'Маса 7: направено е връщане в Stripe. Ако за плащането е отпечатана касова бележка, направете сторно в barsy.',
    )
    expect(say('en', booking, null)).toBe(
      'A booking’s prepayment was refunded in Stripe. If a receipt was printed for it, make the storno in barsy.',
    )
    expect(say('bg', booking, null)).toBe(
      'Предплащане по резервация е върнато в Stripe. Ако за него е отпечатана касова бележка, направете сторно в barsy.',
    )
  })

  it('words a song request’s payment refund and dispute without a table or a storno (#796)', () => {
    const details = {
      paymentId: 'py_1',
      songRequestId: 'sq_1',
      tableId: null,
      paymentDate: '2026-12-05',
      providerKind: 'stripe',
      amountMinor: 500,
    }
    const refundedSong = { kind: 'payment_refunded', details: { ...details, refundId: 'rf_9' } }
    const disputedSong = { kind: 'payment_disputed', details }
    const noTable = (locale: AlertLocale) => ({
      ...context(locale),
      tableLabel: null,
      provider: 'Stripe',
    })
    expect(alertMessage(refundedSong, noTable('en'), 'new').title).toBe(
      'A song request’s card payment was refunded in Stripe.',
    )
    expect(alertMessage(refundedSong, noTable('bg'), 'new').title).toBe(
      'Картово плащане за музикална заявка е върнато в Stripe.',
    )
    expect(alertMessage(disputedSong, noTable('en'), 'new').title).toBe(
      'Card dispute on a song request’s payment of 5 Dec 2026. Answer it in Stripe.',
    )
    expect(alertMessage(disputedSong, noTable('bg'), 'new').title).toBe(
      'Спор по картово плащане за музикална заявка от 05.12.2026. Отговорете в Stripe.',
    )
    for (const alert of [refundedSong, disputedSong]) {
      for (const locale of ['en', 'bg'] as const) {
        const message = alertMessage(alert, noTable(locale), 'new')
        expect(`${message.title}${message.body}`).not.toMatch(
          /Table|Маса|storno|сторно|reservation|резерваци|500|5\.00/i,
        )
      }
    }
  })

  it('tells the group the table and the payment’s day, with no amount', () => {
    expect(alertMessage(disputed, context('en'), 'new').title).toBe(
      'Table 7: card dispute on a payment of 28 Oct 2026. The evidence is in Restro.',
    )
    expect(alertMessage(disputed, context('bg'), 'new').title).toBe(
      'Маса 7: спор по картово плащане от 28.10.2026. Доказателствата са в Restro.',
    )
    for (const alert of [refunded, disputed]) {
      for (const locale of ['en', 'bg'] as const) {
        const message = alertMessage(alert, context(locale), 'new')
        expect(`${message.title}${message.body}`).not.toMatch(/1234|12\.34|4600|46\.00/)
      }
    }
  })

  it('words a booking’s prepayment dispute without a table, and with no amount (#656)', () => {
    const prepayment = {
      kind: 'payment_disputed',
      details: {
        paymentId: 'py_1',
        reservationId: 'rv_1',
        tableId: null,
        paymentDate: '2026-12-05',
        providerKind: 'stripe',
        amountMinor: 4600,
      },
    }
    const noTable = (locale: AlertLocale) => ({ ...context(locale), tableLabel: null })
    expect(alertMessage(prepayment, { ...noTable('en'), provider: 'Stripe' }, 'new').title).toBe(
      'Card dispute on a booking’s prepayment for 5 Dec 2026. Answer it in Stripe; the booking in Restro shows by when.',
    )
    expect(alertMessage(prepayment, { ...noTable('bg'), provider: 'Stripe' }, 'new').title).toBe(
      'Спор по картово плащане на предплащане по резервация за 05.12.2026. Отговорете в Stripe; резервацията в Restro показва до кога.',
    )
    for (const locale of ['en', 'bg'] as const) {
      const message = alertMessage(prepayment, noTable(locale), 'new')
      expect(message.title).not.toMatch(/Table|Маса|4600|46\.00/)
    }
  })
})

describe('a refund outside Restro reaches the owners (#503)', () => {
  // 02:00 in Sofia (UTC+2 in November).
  const outside = {
    kind: 'payment_refunded',
    details: {
      refundId: 'rf_1',
      providerKind: 'stripe',
      outsideRestro: true,
      amountMinor: 4000,
      currency: 'EUR',
      seenAt: '2026-11-28T00:00:00.000Z',
    },
  }
  const sofia = (locale: AlertLocale) => ({
    ...context(locale),
    provider: 'Stripe',
    timeZone: 'Europe/Sofia',
  })

  it('pushes the amount and the time, in calm words', () => {
    const push = alertMessage(outside, sofia('en'), 'new', 'push')
    expect(push.title).toBe(
      'Club Nova: a €40.00 refund was made in Stripe’s dashboard or outside Restro at 02:00',
    )
    expect(push.body).toBe('If nobody at the venue made it, tell Restro.')
    const bg = alertMessage(outside, sofia('bg'), 'new', 'push')
    expect(bg.title).toBe(
      'Club Nova: направено е връщане на 40,00 € в таблото на Stripe или извън Restro в 02:00',
    )
    expect(bg.body).toBe('Ако никой в обекта не го е направил, кажете на Restro.')
    for (const message of [push, bg]) {
      expect(`${message.title} ${message.body}`).not.toMatch(/fraud|измам/i)
    }
  })

  it('says that one the provider holds was started, and is not made yet (#1398)', () => {
    const held = { ...outside, details: { ...outside.details, held: true } }
    expect(alertMessage(held, sofia('en'), 'new', 'push')).toEqual({
      title:
        'Club Nova: a €40.00 refund was started in Stripe’s dashboard or outside Restro at 02:00, not made yet',
      body: 'If nobody at the venue started it, tell Restro.',
    })
    expect(alertMessage(held, sofia('bg'), 'new', 'push')).toEqual({
      title:
        'Club Nova: започнато е връщане на 40,00 € в таблото на Stripe или извън Restro в 02:00, още не е направено',
      body: 'Ако никой в обекта не го е започнал, кажете на Restro.',
    })
    const nightly = { ...held, details: { ...held.details, found: 'nightly' } }
    expect(alertMessage(nightly, sofia('en'), 'new', 'push')).toEqual({
      title:
        'Club Nova: a €40.00 refund was started in Stripe’s dashboard or outside Restro, not made yet',
      body: 'Restro’s nightly check found it at 02:00. If nobody at the venue started it, tell Restro.',
    })
  })

  it('says after a day that a held refund isn’t made, and what to check (#1398)', () => {
    const day = {
      kind: 'payment_refund_held',
      details: { paymentId: 'py_1', refundId: 'rf_1', providerKind: 'stripe' },
    }
    expect(alertMessage(day, sofia('en'), 'new', 'push')).toEqual({
      title: 'Club Nova: a refund still isn’t made after a day',
      body: 'It’s held by Stripe, usually because the balance in the account doesn’t cover it. Check the balance in Stripe: if it stays too low, the refund fails. Payment py_1.',
    })
    expect(alertMessage(day, sofia('bg'), 'new', 'push')).toEqual({
      title: 'Club Nova: връщане все още не е направено след един ден',
      body: 'Задържано е от Stripe, обикновено защото наличността в сметката не стига. Проверете наличността в Stripe: ако остане недостатъчна, връщането няма да мине. Плащане py_1.',
    })
  })

  it('says the same to the owners where Restro did not know of a receipt (#1290)', () => {
    const unknown = { ...outside, details: { ...outside.details, receiptNotKnown: true } }
    for (const locale of ['en', 'bg'] as const) {
      expect(alertMessage(unknown, sofia(locale), 'new', 'push')).toEqual(
        alertMessage(outside, sofia(locale), 'new', 'push'),
      )
    }
  })

  it('keeps today’s words for the venue group, with no amount', () => {
    for (const receiver of ['venueTelegram', 'team', undefined] as const) {
      const message = alertMessage(outside, sofia('en'), 'new', receiver)
      expect(message.title).toBe('Table 7: a refund was made in Stripe. Make the storno in barsy.')
      expect(`${message.title}${message.body}`).not.toMatch(/40|€/)
    }
  })

  it('says the nightly check found it, at the time it did', () => {
    const nightly = { ...outside, details: { ...outside.details, found: 'nightly' } }
    const push = alertMessage(nightly, sofia('en'), 'new', 'push')
    expect(push.title).toBe(
      'Club Nova: a €40.00 refund was made in Stripe’s dashboard or outside Restro',
    )
    expect(push.body).toBe(
      'Restro’s nightly check found it at 02:00. If nobody at the venue made it, tell Restro.',
    )
    expect(alertMessage(nightly, sofia('bg'), 'new', 'push').body).toBe(
      'Нощната проверка на Restro го откри в 02:00. Ако никой в обекта не го е направил, кажете на Restro.',
    )
  })

  it('names the provider only through the context', () => {
    expect(
      alertMessage(outside, { ...sofia('en'), provider: undefined }, 'new', 'push').title,
    ).toBe(
      'Club Nova: a €40.00 refund was made in the payment provider’s dashboard or outside Restro at 02:00',
    )
  })

  it('pushes Restro’s own refund as the group reads it: it carries no amount', () => {
    const own = {
      kind: 'payment_refunded',
      details: { refundId: 'rf_2', providerKind: 'stripe' },
    }
    expect(alertMessage(own, sofia('en'), 'new', 'push').title).toBe(
      'Table 7: a refund was made in Stripe. Make the storno in barsy.',
    )
  })
})

describe('the stray-refund stop (#503)', () => {
  const stop = {
    kind: 'payment_refund_route_off',
    details: {
      reason: 'stray',
      refundId: 'rf_1',
      amountMinor: 1250,
      currency: 'EUR',
      seenAt: '2026-11-27T22:30:00.000Z',
    },
  }
  const sofia = (locale: AlertLocale) => ({
    ...context(locale),
    provider: 'Stripe',
    timeZone: 'Europe/Sofia',
  })

  it('tells the owners Restro’s team switches refunds back on, and points to the dashboard meanwhile', () => {
    const push = alertMessage(stop, sofia('en'), 'new', 'push')
    expect(push.title).toBe('Club Nova: refunds from Restro are switched off')
    expect(push.body).toBe(
      'A €12.50 refund carrying Restro’s mark was made at 00:30 that Restro did not send. Restro’s team switches refunds from Restro back on after checking. Meanwhile, refund in Stripe’s dashboard.',
    )
    expect(alertMessage(stop, sofia('bg'), 'new', 'push').body).toBe(
      'Направено е връщане на 12,50 € с отметката на Restro в 00:30, което Restro не е изпратил. Екипът на Restro включва отново връщанията от Restro след проверка. Дотогава връщайте през таблото на Stripe.',
    )
  })

  it('never sends the owners to Settings, and names no amount to the team', () => {
    for (const locale of ['en', 'bg'] as const) {
      for (const receiver of ['push', 'team'] as const) {
        const message = alertMessage(stop, sofia(locale), 'new', receiver)
        expect(`${message.title} ${message.body}`).not.toMatch(/Settings|Настройки/)
      }
    }
    const team = alertMessage(stop, sofia('en'), 'new', 'team')
    expect(team.body).toBe(
      'A refund carrying Restro’s mark was made that Restro did not send. Restro’s team switches refunds from Restro back on after checking. Meanwhile, refund in Stripe’s dashboard.',
    )
  })
})

describe('a song report’s alert (#530)', () => {
  it('words it in both languages with no reason, name or reply, and no time', () => {
    for (const locale of ['en', 'bg'] as const) {
      const message = alertMessage(
        {
          kind: 'song_report',
          details: { reason: 'money', reply: 'secret words', guestName: 'Ana' },
        },
        context(locale),
        'new',
      )
      expect(message.title).toContain('Club Nova')
      const text = `${message.title} ${message.body}`
      for (const leak of ['money', 'secret words', 'Ana', 'song_report']) {
        expect(text).not.toContain(leak)
      }
      expect(text).not.toMatch(/\d/)
    }
  })
})

describe('a menu that changed a lot (D191)', () => {
  const at = (locale: AlertLocale) => ({ ...context(locale), tableLabel: null, source: 'test POS' })
  const alert = (hidden: unknown, added: unknown) => ({
    kind: 'menu_changed_a_lot',
    details: { hidden, added, integrationId: 'in_test' },
  })

  it('says how many items went and came, and that Restro took the new menu', () => {
    expect(alertMessage(alert(8, 2), at('en'), 'new')).toEqual({
      title: 'Club Nova: the menu from test POS changed a lot (8 items gone, 2 new)',
      body: 'Restro took the new menu and kept the venue’s own changes on the items still in it. Check it in the Studio.',
    })
    expect(alertMessage(alert(8, 2), at('bg'), 'new')).toEqual({
      title: 'Club Nova: менюто от test POS се промени много (8 артикула изчезнаха, 2 са нови)',
      body: 'Restro прие новото меню и запази промените на заведението по артикулите, които са останали в него. Проверете го в студиото.',
    })
  })

  it('words one item in the singular (an emptied menu of one, a single new item)', () => {
    expect(alertMessage(alert(1, 1), at('en'), 'new').title).toBe(
      'Club Nova: the menu from test POS changed a lot (1 item gone, 1 new)',
    )
    expect(alertMessage(alert(1, 1), at('bg'), 'new').title).toBe(
      'Club Nova: менюто от test POS се промени много (1 артикул изчезна, 1 е нов)',
    )
  })

  it('reads only the counts from its details, never a name', () => {
    const words = alertMessage(
      { kind: 'menu_changed_a_lot', details: { hidden: 6, added: 0, name: 'Gin tonic' } },
      at('en'),
      'new',
    )
    expect(`${words.title} ${words.body}`).not.toContain('Gin tonic')
    expect(alertMessage(alert('6', -1), at('en'), 'new').title).toContain('0 items gone, 0 new')
  })
})

describe('the team’s alert about an answer Restro can’t read (#919)', () => {
  it('names the venue and the POS, and nothing else of the venue', () => {
    for (const locale of ['en', 'bg'] as const) {
      const message = alertMessage(
        { kind: 'connection_unreadable', details: { pauseId: 'pa_1', secret: 'x' } },
        context(locale),
        'new',
        'team',
      )
      expect(message.body).toBe('')
      expect(message.title).toMatch(/^Club Nova: /)
      expect(message.title).toContain('barsy')
      expect(message.title).not.toMatch(/7|pa_1|secret/)
    }
  })
})

describe('the team’s alert about venues on one POS that paused together (#920)', () => {
  const grouped = (details: Record<string, unknown>, locale: AlertLocale) =>
    alertMessage({ kind: 'connections_paused_together', details }, context(locale), 'new', 'team')

  it('says the count, the POS and the window, and the shared reason in #918’s words', () => {
    expect(grouped({ count: 3, minutes: 5, reason: 'timeout', posKind: 'barsy' }, 'en')).toEqual({
      title:
        '3 connections to barsy paused ordering within 5 minutes. Shared reason: barsy did not answer in time.',
      body: '',
    })
    expect(grouped({ count: 3, minutes: 5, reason: 'timeout' }, 'bg').title).toBe(
      '3 връзки с barsy спряха поръчките в рамките на 5 минути. Обща причина: barsy не отговори навреме.',
    )
    expect(
      grouped({ count: 2, minutes: 5, reason: 'pos_answer_unreadable' }, 'en').title,
    ).toContain('Shared reason: Restro can’t read barsy’s answers.')
    expect(grouped({ count: 2, minutes: 5, reason: 'unparseable' }, 'bg').title).toContain(
      'отговорът на barsy не може да бъде разчетен.',
    )
  })

  it('falls back to a neutral reason when none is shared, or one is not a known reason', () => {
    expect(grouped({ count: 2, minutes: 5 }, 'en').title).toContain(
      'Shared reason: none, the reasons differ.',
    )
    expect(grouped({ count: 2, minutes: 5, reason: 'secret' }, 'bg').title).toContain(
      'Обща причина: няма, причините са различни.',
    )
  })

  it('names no venue and nothing else from its details', () => {
    for (const locale of ['en', 'bg'] as const) {
      const message = grouped(
        { count: 2, minutes: 5, reason: 'connect', venueId: 'vn_secret', tableId: 'tb_9' },
        locale,
      )
      expect(message.body).toBe('')
      expect(message.title).not.toMatch(/Club Nova|vn_secret|tb_9|7/)
    }
  })

  it('never words a round or a cash desk the way the glossary forbids', () => {
    for (const locale of ['en', 'bg'] as const) {
      for (const reason of [undefined, 'timeout', 'unparseable', 'credentials']) {
        const { title } = grouped({ count: 4, minutes: 5, reason }, locale)
        expect(title).not.toMatch(/round|кръг|каса/i)
      }
    }
  })
})

describe("the provider refuses Restro's access (#1290)", () => {
  const said = (
    locale: 'en' | 'bg',
    kind: string,
    details: Record<string, unknown>,
    step: 'new' | 'resolved' = 'new',
  ) => alertMessage({ kind, details }, { ...context(locale), provider: 'Payco' }, step)
  const facts = {
    controlAnswer: '200',
    controlRequestId: 'req_1',
    actingAnswer: 'no_access',
    actingRequestId: 'req_2',
  }

  it('tells the venue who refuses, that Restro looks into it, and that ordering goes on', () => {
    const en = said('en', 'payment_access_refused', { providerKind: 'payco' })
    expect(en.body).toMatch(/^Restro’s access to the venue’s account is refused by Payco\./)
    expect(en.body).toContain('Ordering goes on; take payments in')
    // No code and no request id in what the venue reads.
    expect(en.body).not.toContain('req_')
    expect(said('bg', 'payment_access_refused', {}).body).toMatch(
      /^Достъпът на Restro до сметката на заведението е отказан от Payco\./,
    )
  })

  it("gives the team both reads' answers with their request ids", () => {
    expect(said('en', 'payment_access_refused_team', facts)).toEqual({
      title: 'Club Nova: Payco refuses Restro, no removal message',
      body: 'Card payments are paused here. Restro’s own account: 200 (req_1). The venue’s account: no_access (req_2).',
    })
    expect(said('en', 'payment_access_refused_team', {}).body).toContain('no answer')
  })

  it("names the venues Restro's own key stops, and says when there are more", () => {
    const one = said('en', 'payment_key_refused', {
      venueCount: 1,
      venues: ['Club Nova'],
      requestId: 'req_1',
    })
    expect(one).toEqual({
      title: 'Restro’s key is refused by Payco',
      body: 'Card payments are paused at 1 venue: Club Nova. Request req_1.',
    })
    expect(
      said('en', 'payment_key_refused', { venueCount: 3, venues: ['A', 'B'], requestId: null })
        .body,
    ).toBe('Card payments are paused at 3 venues: A, B, ….')
  })

  it('says once that Restro’s key is accepted again, whatever became of the venue that carried it', () => {
    expect(said('en', 'payment_key_refused', {}, 'resolved')).toEqual({
      title: 'Restro’s key is accepted by Payco again',
      body: 'Card payments come back by themselves, venue by venue. A venue with a problem in its own Payco account stays paused.',
    })
    expect(said('bg', 'payment_key_refused', {}, 'resolved')).toEqual({
      title: 'Ключът на Restro отново се приема от Payco',
      body: 'Плащането с карта се пуска само, заведение по заведение. Заведение с проблем в сметката си в Payco остава спряно.',
    })
  })

  it('names the call refused three times running, with its code and request id where there are any', () => {
    const call = 'GET /v1/payment_intents/:id'
    const all = { call, code: 'account_invalid', requestId: 'req_4' }
    expect(said('en', 'payment_call_refused', all)).toEqual({
      title: 'Club Nova: the same call was refused by Payco three times in a row',
      body: 'Refused call: GET /v1/payment_intents/:id. Code account_invalid. Request req_4. No venue was paused.',
    })
    expect(said('bg', 'payment_call_refused', all)).toEqual({
      title: 'Club Nova: една и съща заявка е отказана от Payco три пъти поред',
      body: 'Отказана заявка: GET /v1/payment_intents/:id. Код account_invalid. Номер req_4. Нито едно заведение не е спряно.',
    })
    const bare = { call, code: null, requestId: null }
    expect(said('en', 'payment_call_refused', bare).body).toBe(
      'Refused call: GET /v1/payment_intents/:id. No venue was paused.',
    )
    expect(said('bg', 'payment_call_refused', bare).body).toBe(
      'Отказана заявка: GET /v1/payment_intents/:id. Нито едно заведение не е спряно.',
    )
  })

  it('says that the refund key is refused, that cards still work, and once that it is accepted', () => {
    expect(said('en', 'payment_refund_key_refused', { requestId: 'req_5' })).toEqual({
      title: 'Restro’s refund key is refused by Payco',
      body: 'Refunds from Restro wait until the key is accepted again. Card payments use another key, so this doesn’t stop them. Seen at Club Nova. Request req_5.',
    })
    expect(said('bg', 'payment_refund_key_refused', { requestId: 'req_5' })).toEqual({
      title: 'Ключът на Restro за връщания е отказан от Payco',
      body: 'Връщанията от Restro чакат, докато ключът бъде приет отново. Плащането с карта ползва друг ключ и не спира заради това. Забелязано в Club Nova. Номер req_5.',
    })
    expect(said('en', 'payment_refund_key_refused', { requestId: null }).body).toMatch(
      /Seen at Club Nova\.$/,
    )
    expect(said('bg', 'payment_refund_key_refused', { requestId: null }).body).toMatch(
      /Забелязано в Club Nova\.$/,
    )
    expect(said('en', 'payment_refund_key_refused', {}, 'resolved')).toEqual({
      title: 'Restro’s refund key is accepted by Payco again',
      body: 'Refunds that waited for it are tried again by themselves.',
    })
    expect(said('bg', 'payment_refund_key_refused', {}, 'resolved')).toEqual({
      title: 'Ключът на Restro за връщания отново се приема от Payco',
      body: 'Връщанията, които го чакаха, се опитват отново сами.',
    })
  })

  it('names the call a missing permission refused', () => {
    expect(
      said('en', 'payment_permission_missing', { call: 'GET /v1/balance', requestId: 'req_3' }),
    ).toEqual({
      title: 'Restro’s key at Payco lacks a permission',
      body: 'Refused call: GET /v1/balance, at Club Nova. Request req_3. No venue was paused.',
    })
  })

  it('says the record of an earlier account cannot be read, and that it is kept', () => {
    expect(said('en', 'payment_record_unreadable', {})).toEqual({
      title: 'Club Nova: Restro can’t read its record of an earlier payment account',
      body: 'The record is kept as it was.',
    })
    expect(said('bg', 'payment_record_unreadable', {})).toEqual({
      title: 'Club Nova: записът в Restro за предишна сметка за плащания не може да се прочете',
      body: 'Записът е запазен, както е бил.',
    })
  })

  it('says a closed account is closed, and how cards are taken again', () => {
    const body = (locale: AlertLocale) =>
      said(locale, 'payment_account_lost', { reason: 'account_closed' }).body
    expect(body('en')).toMatch(
      /^Card payments in the app are paused: the venue’s Payco account is closed\. Ordering goes on; take payments in .+\. To take cards again, open Settings, Paying, and choose Reconnect\.$/,
    )
    expect(body('bg')).toMatch(
      /^Плащането с карта в приложението е спряно: сметката на заведението в Payco е закрита\. Поръчките продължават; приемайте плащания в .+\. За да приемате отново карти, отворете Настройки, Плащане, и изберете Свържи отново\.$/,
    )
  })

  it('tells of a removal that card holds may still stand at the provider, and of nothing else', () => {
    const body = (locale: AlertLocale, reason: string) =>
      said(locale, 'payment_account_lost', { reason }).body
    expect(body('en', 'access_removed')).toBe(
      'Restro lost access to the venue’s payment account. Open Settings, Paying, and choose Reconnect. Card holds made through Restro may still stand in your account at Payco. Do not capture them there.',
    )
    expect(body('bg', 'access_removed')).toBe(
      'Restro загуби достъп до платежната сметка на обекта. Отворете Настройки, Плащане, и изберете Свържи отново. В сметката ви в Payco може още да има суми, задържани по карти през Restro. Не ги вземайте оттам.',
    )
    for (const reason of ['account_closed', 'account_restricted']) {
      expect(body('en', reason)).not.toContain('Card holds')
      expect(body('bg', reason)).not.toContain('задържани')
    }
  })

  it('tells the venue of a refusal without a word about payments in progress', () => {
    // Nothing marks them yet, and nobody was told what became of them.
    expect(said('en', 'payment_access_refused', {}).body).toMatch(
      /^Restro’s access to the venue’s account is refused by Payco\. Restro’s team is looking into it\. Ordering goes on; take payments in [^.]+\.$/,
    )
    expect(said('bg', 'payment_access_refused', {}).body).toMatch(
      /^Достъпът на Restro до сметката на заведението е отказан от Payco\. Екипът на Restro проверява\. Поръчките продължават; приемайте плащания в [^.]+\.$/,
    )
  })
})

describe('the resolved notice of an alert that closed by itself (#1060)', () => {
  const recovered = (locale: AlertLocale, details: Record<string, unknown>) =>
    alertMessage({ kind: 'payment_recovery_failing', details }, context(locale), 'resolved', 'team')

  it('words the payment recovery working again with its phase, as the failing line names it', () => {
    const details = { phase: 'song_payments', types: ['DatabaseError'], codes: ['42702'] }
    expect(recovered('en', details)).toEqual({
      title:
        'Card holds are being taken and released again for Club Nova’s organisation: paid song requests',
      body: '',
    })
    expect(recovered('bg', details)).toEqual({
      title:
        'Задържаните суми по картите отново се вземат и освобождават за организацията на Club Nova: платени заявки за песни',
      body: '',
    })
    // The failing line it closes names the same phase.
    for (const locale of ['en', 'bg'] as const) {
      const failing = alertMessage(
        { kind: 'payment_recovery_failing', details },
        context(locale),
        'new',
        'team',
      )
      const phase = failing.title.split(': ').at(-1) as string
      expect(recovered(locale, details).title.endsWith(`: ${phase}`)).toBe(true)
      expect(recovered(locale, details).title).not.toContain('42702')
    }
  })

  it('words the payment recovery working again without a phase it does not know', () => {
    for (const details of [{}, { phase: 'secret' }]) {
      expect(recovered('en', details)).toEqual({
        title: 'Card holds are being taken and released again for Club Nova’s organisation',
        body: '',
      })
      expect(recovered('bg', details)).toEqual({
        title:
          'Задържаните суми по картите отново се вземат и освобождават за организацията на Club Nova',
        body: '',
      })
    }
  })

  it('words a refused cancel that is over after all, naming the table', () => {
    const released = (locale: AlertLocale) =>
      alertMessage(
        { kind: 'payment_release_refused', details: { code: 'key_reused' } },
        context(locale),
        'resolved',
        'push',
      )
    expect(released('en')).toEqual({
      title:
        'Club Nova: the card payment cancelled in Restro is now cancelled at the payment provider too (Table 7)',
      body: '',
    })
    expect(released('bg')).toEqual({
      title:
        'Club Nova: плащането с карта, отменено в Restro, вече е отменено и при доставчика на плащания (Маса 7)',
      body: '',
    })
  })

  it('words a lost payment account that works again', () => {
    const words = (locale: AlertLocale) =>
      alertMessage(
        { kind: 'payment_account_lost', details: { reason: 'access_removed' } },
        context(locale),
        'resolved',
      )
    expect(words('en')).toEqual({ title: 'Club Nova: card payments are back on', body: '' })
    expect(words('bg')).toEqual({
      title: 'Club Nova: плащанията с карта са пуснати отново',
      body: '',
    })
  })

  // Every kind the planner may announce resolved has words of its own for it, never its alarm's
  // words again. A pause says "back". The stray-refund stop is announced when Restro's team
  // switches refunds back on (#1081).
  const resolving = Object.entries(ALERT_RULES)
    .filter(([, rule]) => rule.closesItself || rule.resolvedNotice === true)
    .map(([kind]) => kind)

  it('says refunds from Restro are back on, in both languages (#1081)', () => {
    const words = (locale: 'en' | 'bg') =>
      alertMessage(
        { kind: PAYMENT_REFUND_ROUTE_OFF_KIND, details: {} },
        context(locale),
        'resolved',
      )
    expect(words('en')).toEqual({ title: 'Club Nova: refunds from Restro are back on', body: '' })
    expect(words('bg')).toEqual({
      title: 'Club Nova: връщанията от Restro са пуснати отново',
      body: '',
    })
  })

  it('counts the kinds that may be announced resolved', () => {
    expect([...resolving].sort()).toEqual([
      'ordering_paused',
      'paying_paused',
      'payment_access_refused',
      'payment_access_refused_team',
      'payment_account_lost',
      'payment_key_refused',
      'payment_recovery_failing',
      'payment_refund_key_refused',
      'payment_refund_route_off',
      'payment_release_refused',
    ])
  })

  it.each(resolving)('%s has resolved words of its own, in both languages', (kind) => {
    for (const locale of ['en', 'bg'] as const) {
      const opened = alertMessage({ kind, details: {} }, context(locale), 'new')
      const resolved = alertMessage({ kind, details: {} }, context(locale), 'resolved')
      expect(resolved.title).not.toBe(opened.title)
      expect(resolved.title).not.toContain(kind)
      // The two keys' closing lines say what follows by itself (#1290); the others say it all above.
      const isKey = kind === 'payment_key_refused' || kind === 'payment_refund_key_refused'
      expect(resolved.body === '').toBe(!isKey)
    }
  })
})
