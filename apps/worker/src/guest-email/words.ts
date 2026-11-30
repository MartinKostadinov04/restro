// What a guest email about his reservation says (#576; D136, D101), in his one language: the
// venue's name, what happened, the date, the hour and the party. Plain and short: no image, no
// link that tracks, nothing but these words and, for an online booking, the guest's own link to it
// (#579), which opens that one booking; and never the word "receipt" (that email is the
// POS's, `../email/sender.ts`). Every kind of news is one entry of `NEWS`, in both languages
// (copy-rules.md). A new kind is its words here, its Log kind in core (`GUEST_EMAIL_LOG_KINDS`)
// and the state it leaves (`STILL_TRUE` in the job); the job and the sender keep their shape.
//
// Pure: no I/O.

import {
  CURRENCIES,
  type Currency,
  formatMoney,
  type GuestEmailKind,
  wallClock,
} from '@restro/core'

import { type EmailWords, senderName } from '../email/sender'

/** The languages a guest email is written in: Bulgarian and English (copy-rules.md, rule 9). */
export const GUEST_EMAIL_LANGUAGES = ['bg', 'en'] as const

/** One of them. */
export type GuestEmailLanguage = (typeof GUEST_EMAIL_LANGUAGES)[number]

/** What the email names about the reservation; never the guest's name, phone or address. */
export interface ReservationFacts {
  readonly venueName: string
  /** The venue's service day the reservation belongs to (D45), `YYYY-MM-DD`. */
  readonly serviceDate: string
  /** When the party is expected. */
  readonly startsAt: Date
  /** The venue's time zone, which the hour is read in. */
  readonly timeZone: string
  /** How many are coming; null for nobody (a block, which is never emailed). */
  readonly partySize: number | null
  /**
   * The names of the spots the reservation holds, as the venue's plan names them (#578). Only the
   * confirmed email names them: a cancelled or declined booking holds none. Left out: none.
   */
  readonly spotNames?: readonly string[]
  /**
   * The guest's own link to the booking (#579), the full address: every email about an online
   * booking carries it. Left out: a booking staff took, or a worker without `GUEST_LINK_KEY`.
   */
  readonly link?: string
  /**
   * The booking's prepayment (#582): the amount taken, or the amount his card no longer holds. Only
   * the prepayment emails name it. Neither is a receipt (D175): the venue's own receipt, where one
   * is due, is the venue's.
   */
  readonly prepayment?: { readonly amountMinor: number; readonly currency: string } | null
}

/** The words of each piece of news, per language: the subject, and the line that says it. */
const NEWS: Readonly<
  Record<
    GuestEmailKind,
    Readonly<Record<GuestEmailLanguage, { subject: string; headline: (venue: string) => string }>>
  >
> = {
  reservation_cancelled: {
    bg: {
      subject: 'Резервацията ви е отменена',
      headline: (venue) => `Резервацията ви в ${venue} е отменена.`,
    },
    en: {
      subject: 'Your reservation is cancelled',
      headline: (venue) => `Your reservation at ${venue} is cancelled.`,
    },
  },
  // #578: the answer to a request. Plain statements in the venue's voice, never an apology
  // template; a request the night's end declined reads the same as one a hostess declined.
  reservation_confirmed: {
    bg: {
      subject: 'Резервацията Ви е потвърдена',
      headline: (venue) => `Резервацията Ви в ${venue} е потвърдена.`,
    },
    en: {
      subject: 'Your reservation is confirmed',
      headline: (venue) => `Your reservation at ${venue} is confirmed.`,
    },
  },
  reservation_declined: {
    bg: {
      subject: 'Резервацията Ви не може да бъде приета',
      headline: (venue) => `${venue} не можа да приеме резервацията Ви.`,
    },
    en: {
      subject: 'Your reservation could not be taken',
      headline: (venue) => `${venue} could not take your reservation.`,
    },
  },
  // #579: the booking page took the request; the club answers it, and the guest hears again then.
  reservation_requested: {
    bg: {
      subject: 'Получихме заявката Ви',
      headline: (venue) =>
        `${venue} получи заявката Ви за резервация. Ще Ви пишем отново, когато отговорим.`,
    },
    en: {
      subject: 'We got your request',
      headline: (venue) =>
        `${venue} has your reservation request. We will write again once we answer.`,
    },
  },
  // #582 (D136, D175): the prepayment's news. Plain statements, never a receipt: no receipt word,
  // no fiscal word, in either language.
  prepayment_taken: {
    bg: {
      subject: 'Предплащането е взето',
      headline: (venue) => `${venue} взе предплащането за резервацията Ви.`,
    },
    en: {
      subject: 'Prepayment taken',
      headline: (venue) => `${venue} has taken the prepayment for your reservation.`,
    },
  },
  prepayment_released: {
    bg: {
      subject: 'Сумата вече не е задържана по картата Ви',
      headline: (venue) =>
        `${venue} освободи сумата, задържана по картата Ви за резервацията. Нищо не е взето.`,
    },
    en: {
      subject: 'The hold on your card is released',
      headline: (venue) =>
        `${venue} has released the amount held on your card for your reservation. Nothing was taken.`,
    },
  },
  // #583: staff sent the link to pay the prepayment; the guest pays it through his own link below.
  prepayment_link: {
    bg: {
      subject: 'Платете предплащането за резервацията си',
      headline: (venue) =>
        `${venue} иска предплащане за резервацията Ви. Платете го през връзката по-долу.`,
    },
    en: {
      subject: 'Pay the prepayment for your reservation',
      headline: (venue) =>
        `${venue} asks for a prepayment for your reservation. Pay it through the link below.`,
    },
  },
}

/** The prepayment emails (#582, #583): they name the amount. */
const PREPAYMENT_NEWS: readonly GuestEmailKind[] = [
  'prepayment_taken',
  'prepayment_released',
  'prepayment_link',
]

/** The money module's locale for each language (rule 8: amounts only through `money`). */
const MONEY_LOCALE = { bg: 'bg_BG', en: 'en_US' } as const

/** The amount as the guest reads it, or null for a currency Restro does not know. */
function amountWords(
  prepayment: { readonly amountMinor: number; readonly currency: string },
  language: GuestEmailLanguage,
): string | null {
  const currency = prepayment.currency as Currency
  if (!CURRENCIES.includes(currency)) return null
  return formatMoney(prepayment.amountMinor, currency, MONEY_LOCALE[language])
}

/** The labels of the reservation's lines. */
const LABELS: Readonly<
  Record<
    GuestEmailLanguage,
    { date: string; hour: string; party: string; spots: string; link: string; amount: string }
  >
> = {
  bg: {
    date: 'Дата',
    hour: 'Час',
    party: 'Гости',
    spots: 'Места',
    link: 'Вижте резервацията си тук',
    amount: 'Сума',
  },
  en: {
    date: 'Date',
    hour: 'Time',
    party: 'Guests',
    spots: 'Spots',
    link: 'See your reservation here',
    amount: 'Amount',
  },
}

const WEEKDAYS: Readonly<Record<GuestEmailLanguage, readonly string[]>> = {
  // Sunday first, as `getUTCDay` counts.
  bg: ['неделя', 'понеделник', 'вторник', 'сряда', 'четвъртък', 'петък', 'събота'],
  en: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
}

const MONTHS: Readonly<Record<GuestEmailLanguage, readonly string[]>> = {
  bg: [
    'януари',
    'февруари',
    'март',
    'април',
    'май',
    'юни',
    'юли',
    'август',
    'септември',
    'октомври',
    'ноември',
    'декември',
  ],
  en: [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December',
  ],
}

/**
 * The date as a guest reads it: "събота, 28 ноември" / "Saturday 28 November". It is the service
 * day's own date (D45), so a party at 01:00 shows the evening the night began, as the club counts
 * it (#592).
 */
export function nightWords(serviceDate: string, language: GuestEmailLanguage): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(serviceDate)
  if (match === null) throw new RangeError('expected a service day as YYYY-MM-DD')
  const [, year, month, day] = match.map(Number) as [number, number, number, number]
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const weekdayName = WEEKDAYS[language][weekday]
  const monthName = MONTHS[language][month - 1]
  if (weekdayName === undefined || monthName === undefined) {
    throw new RangeError('expected a real date')
  }
  return language === 'bg'
    ? `${weekdayName}, ${day} ${monthName}`
    : `${weekdayName} ${day} ${monthName}`
}

/** The hour on the venue's clock, 24-hour, in both languages: "22:00". */
export function hourWords(at: Date, timeZone: string): string {
  const { hour, minute } = wallClock(at, timeZone)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

/** The subject and the plain text of one piece of news about a reservation, in one language. */
export function guestEmailWords(
  kind: GuestEmailKind,
  language: GuestEmailLanguage,
  facts: ReservationFacts,
): EmailWords {
  const news = NEWS[kind][language]
  const labels = LABELS[language]
  const venue = senderName(facts.venueName)
  const amount =
    PREPAYMENT_NEWS.includes(kind) && facts.prepayment !== undefined && facts.prepayment !== null
      ? amountWords(facts.prepayment, language)
      : null
  const lines = [
    news.headline(venue),
    '',
    `${labels.date}: ${nightWords(facts.serviceDate, language)}`,
    `${labels.hour}: ${hourWords(facts.startsAt, facts.timeZone)}`,
    ...(facts.partySize === null ? [] : [`${labels.party}: ${facts.partySize}`]),
    ...(kind === 'reservation_confirmed' &&
    facts.spotNames !== undefined &&
    facts.spotNames.length > 0
      ? [`${labels.spots}: ${facts.spotNames.join(', ')}`]
      : []),
    ...(amount === null ? [] : [`${labels.amount}: ${amount}`]),
    ...(facts.link === undefined ? [] : ['', `${labels.link}: ${facts.link}`]),
  ]
  return { subject: news.subject, text: lines.join('\n') }
}
