// Why a card payment ended (#1290): the line "Why (who): reason" under its ending in the Log, in a
// booking's history and in End of night. The reason is always the payment's own stored one; a code
// with no word gives no line and is never drawn raw. A payment a stop ended has its linked
// line instead (`lg_why_*`), never both.
//
// The maps are typed by core's own lists, so a reason core starts to store cannot compile without a
// word here, or an explicit `null` with why it has none. Only the result of `paymentWhy` goes to a
// browser.
import type { PaymentRefusalCode } from '@restro/core'
import type {
  NOT_ENDED_CODES,
  PaymentEndReason,
  PrepaymentEndReason,
  SongMoneyReason,
} from '@restro/core/service'

import { type PayWhy, untrueOnceCharged, type WhyNamed, type WhyWord } from '@/service/payment-why'

import type { WhoView } from './who'

/** What the payment was for; `card` is one guest's part of a group payment. */
export type PayWhyOf = 'table' | 'card' | 'song' | 'greeting' | 'booking'

export interface PayWhyInput {
  readonly of: PayWhyOf
  /** The state the payment or the card ended in. */
  readonly state: string | null
  readonly reason: string | null
  readonly provider: string | null
  /** The entry says the payment is not moving on: its last state is no ending, but has a reason. */
  readonly stuck?: boolean
  /** Which stop let it go, where the entry says; absent is unknown and is never guessed. */
  readonly pausedBy?: 'paying' | 'ordering' | null
  /** Who cancelled a table's payment, where the Log proves it; absent is unknown, never guessed. */
  readonly cancelledBy?: 'guest' | 'staff' | null
  /** Who paused ordering, who recorded the cash, or who of the staff cancelled the payment. */
  readonly by?: WhoView | null
}

const word = (key: string, who: WhyNamed | null = null): WhyWord => ({ key, who })

/** The reasons every kind of payment shares: Restro's access at the provider. */
const ACCESS_WORDS: Readonly<Record<string, WhyWord>> = {
  access_removed: word('pw_access_removed', 'provider'),
  access_removed_on_till: word('pw_access_removed', 'provider'),
  access_refused: word('pw_access_refused', 'provider'),
  access_lost: word('pw_access_refused', 'provider'),
  account_restricted: word('pw_restricted', 'provider'),
}

/** A stop of paying whose cause the entry does not say. */
const PAUSED = word('pr_paying_paused')
const EXPIRED = word('pr_expired')
const HOLD_REFUSED = word('pr_hold_refused')
const CAPTURE_REFUSED = word('pw_capture_refused')

/** A cancelled table's payment, by who cancelled it: only a group payment can be the staff's. */
const CANCELLED = {
  guest: word('pr_cancelled', 'guest'),
  staff: word('pr_cancelled_venue', 'person'),
} as const satisfies Record<'guest' | 'staff', WhyWord>

/** A table's payment and one guest's part of it. */
export const TABLE_WHY = {
  /** Only where a guest cancelled: `paymentWhy` asks who. */
  cancelled: CANCELLED.guest,
  expired: EXPIRED,
  withdrawn: word('pw_withdrawn', 'guest'),
  below_minimum: word('pr_below_minimum'),
  paying_not_offered: word('pr_paying_not_offered'),
  paying_paused: PAUSED,
  hold_refused: HOLD_REFUSED,
  capture_refused: CAPTURE_REFUSED,
  access_refused: ACCESS_WORDS.access_refused as WhyWord,
  access_removed: ACCESS_WORDS.access_removed as WhyWord,
  access_removed_on_till: ACCESS_WORDS.access_removed_on_till as WhyWord,
  check_failed: word('pr_check_failed'),
  bill_changed: word('pr_bill_changed'),
  ask_waiter_to_split: word('pr_ask_waiter_to_split'),
  busy: word('pr_busy'),
  isolate_refused: word('pr_isolate_refused', 'source'),
  item_unavailable: word('pr_item_unavailable'),
  /** A price changed before the order went in (#1482, #1479). */
  price_changed: word('pr_price_changed'),
  enter_refused: word('pr_enter_refused', 'source'),
  enter_unknown: word('pw_enter_unknown', 'source'),
  entered_check_failed: word('pw_entered_check_failed', 'source'),
  close_unknown: word('pw_close_unknown', 'source'),
  close_refused: word('pw_close_refused', 'source'),
  lines_not_back: word('pw_lines_not_back', 'source'),
  stranded: word('pw_stranded', 'source'),
  no_receipt: word('pr_no_receipt'),
  not_on_till: word('pr_not_on_till'),
  share_refunded: word('pw_share_refunded'),
  share_short: word('pw_share_short'),
  /** A manager's answer (D221): the same words as in the Log. */
  paid_twice: word('lg_pay_paid_twice'),
} as const satisfies Record<PaymentEndReason, WhyWord | null>

/**
 * A song's and a greeting's. A greeting has no song to have been played or to be missing, and the
 * DJ's buttons never offer those two for one, so their words, which name the song, are not said.
 */
const songWords = (greeting: boolean) =>
  ({
    not_my_set: word('pw_not_my_set'),
    played_recently: greeting ? null : word('pw_song_played_recently'),
    not_for_tonight: word('pw_not_for_tonight'),
    not_in_library: greeting ? null : word('pw_song_not_in_library'),
    greeting_refused: word('pw_greeting_refused'),
    guest_withdrew: word(greeting ? 'pw_greet_withdrew' : 'pw_song_withdrew', 'guest'),
    not_played_in_time: word(greeting ? 'pw_greet_not_read' : 'pw_song_not_played'),
    night_ended: word('pw_night_ended'),
    hold_refused: HOLD_REFUSED,
    hold_expired: EXPIRED,
    hold_unknown: HOLD_REFUSED,
    card_not_completed: word('pw_card_not_completed', 'guest'),
    paying_unavailable: PAUSED,
    capture_refused: CAPTURE_REFUSED,
    same_card: word('pw_same_card'),
  }) as const satisfies Record<SongMoneyReason, WhyWord | null>

export const SONG_WHY = songWords(false)
export const GREETING_WHY = songWords(true)

/** A booking's prepayment. How the booking ended names nobody: the night's end sets some by itself. */
export const BOOKING_WHY = {
  below_minimum: word('pr_below_minimum'),
  paying_not_offered: word('pr_paying_not_offered'),
  paying_paused: PAUSED,
  prepayments_closed: word('pw_prepayments_closed', 'restro'),
  hold_refused: HOLD_REFUSED,
  expired: EXPIRED,
  hold_expired: EXPIRED,
  capture_refused: CAPTURE_REFUSED,
  access_removed: ACCESS_WORDS.access_removed as WhyWord,
  paid_cash: word('pw_paid_cash', 'person'),
  paid_card: word('pw_paid_card'),
  paid_bank_transfer: word('pw_paid_bank_transfer'),
  // Its own Log line says so (`lg_rv_prepay_charged_before`).
  charged_before: null,
  changed: word('pw_prepayment_changed'),
  cancelled: word('pw_booking_cancelled'),
  declined: word('pw_booking_declined'),
  no_show: word('pw_no_show'),
  not_seated: word('pw_not_seated'),
  finished: word('pw_booking_finished'),
  deleted: word('pw_booking_deleted'),
} as const satisfies Record<PrepaymentEndReason, WhyWord | null>

const WHY: Readonly<Record<PayWhyOf, Readonly<Record<string, WhyWord | null>>>> = {
  table: TABLE_WHY,
  card: TABLE_WHY,
  song: SONG_WHY,
  greeting: GREETING_WHY,
  booking: BOOKING_WHY,
}

/** The connector contract's refusal codes: the only codes a person is ever shown (`pw_code`). */
const PROVIDER_CODES = {
  amount_too_small: true,
  amount_above_hold: true,
  partial_not_supported: true,
  not_held: true,
  already_captured: true,
  hold_expired: true,
  capture_refused: true,
  key_reused: true,
  not_found: true,
  access_lost: true,
  account_restricted: true,
  not_supported: true,
  request_invalid: true,
  amount_above_remaining: true,
  not_eligible: true,
} as const satisfies Record<PaymentRefusalCode, true>

/** The states an ending has a "Why" under. Never one a payment passes, nor one that went well. */
const ENDINGS: Readonly<Record<PayWhyOf, readonly string[]>> = {
  table: [
    'released',
    'capture_failed',
    'stranded',
    'unconfirmed',
    'not_charged',
    'outcome_unknown',
  ],
  // A card taken after it was let go says why it was let go, where the taking leaves that true
  // (`untrueOnceCharged`).
  card: ['released', 'capture_failed', 'not_charged', 'outcome_unknown', 'captured'],
  song: ['released', 'capture_failed', 'not_charged', 'outcome_unknown'],
  greeting: ['released', 'capture_failed', 'not_charged', 'outcome_unknown'],
  booking: ['not_held', 'not_taken', 'released', 'not_charged', 'outcome_unknown'],
}

/** A booking's endings that say why only for a stop or a lost access. */
const STOP_ONLY = ['not_charged', 'outcome_unknown']

/**
 * The booking's own reasons a held card is let go for, each sure to be true. Core stores `expired`
 * and `hold_expired` for any hold that ended, also one the venue cancelled at the provider, so
 * their words say only that the payment wasn't completed.
 */
const LET_GO: readonly string[] = [
  'declined',
  'cancelled',
  'deleted',
  'paid_cash',
  'paid_card',
  'paid_bank_transfer',
  'expired',
  'hold_expired',
  'capture_refused',
] satisfies PrepaymentEndReason[]

/**
 * Reasons that say what an open payment waits for now. An entry stays in the Log for ever, and one
 * written while a payment waited, or just after its time ran out, is read when that wait is over.
 */
const STILL_WAITING = ['share_short']

/** Where the provider's own code is what the entry stores. */
const saysCode = ({ of, state }: PayWhyInput): boolean =>
  (of === 'table' && state === 'capture_failed') ||
  (of === 'booking' && state === 'not_taken') ||
  of === 'card'

const isEnding = ({ of, state, stuck }: PayWhyInput): boolean =>
  stuck === true || (state !== null && ENDINGS[of].includes(state))

type NotEndedCode = (typeof NOT_ENDED_CODES)[number]

/** Why Restro could not end a payment by itself after its access was removed (`payment.not_ended`). */
export const NOT_ENDED_WORDS = {
  account_unrecorded: 'pn_account_unrecorded',
  payment_captured: 'pn_payment_captured',
  account_not_removed: 'pn_account_not_removed',
  close_attempted: 'pn_close_attempted',
  lines_moving: 'pn_lines_moving',
  capture_unanswered: 'pn_capture_unanswered',
  request_not_played: 'pn_song_not_played',
} as const satisfies Record<NotEndedCode, string>

/** Only a table's payment has a bill to close and items to move. */
const TILL_CODES: readonly string[] = ['close_attempted', 'lines_moving'] satisfies NotEndedCode[]

/** The message key of that reason, or null for a code that is not one of this kind of payment's. */
export function notEndedWord(code: string | null, of: PayWhyOf): string | null {
  if (code === null || !Object.hasOwn(NOT_ENDED_WORDS, code)) return null
  if (of !== 'table' && TILL_CODES.includes(code)) return null
  if (code === 'request_not_played' && of === 'greeting') return 'pn_greet_not_read'
  return NOT_ENDED_WORDS[code as NotEndedCode]
}

/** Why the payment ended, or null: not an ending, no reason stored, or none with a true word. */
export function paymentWhy(input: PayWhyInput): PayWhy | null {
  const { of, state, reason, provider, by } = input
  if (reason === null || !isEnding(input) || untrueOnceCharged(state, reason)) return null
  const said = (found: WhyWord): PayWhy => ({
    ...found,
    provider,
    ...(found.who === 'person' && by !== null && by !== undefined ? { by } : {}),
  })
  const access = Object.hasOwn(ACCESS_WORDS, reason) ? ACCESS_WORDS[reason] : undefined
  if (access !== undefined) return said(access)
  if (reason === 'paying_paused' || reason === 'paying_unavailable') {
    if (input.pausedBy === 'paying') return said(word('pw_restro_paused', 'restro'))
    if (input.pausedBy === 'ordering') return said(word('pw_ordering_paused', 'person'))
    return said(PAUSED)
  }
  if (of === 'booking' && state !== null && STOP_ONLY.includes(state)) return null
  if (of === 'booking' && state === 'released' && !LET_GO.includes(reason)) return null
  if (STILL_WAITING.includes(reason)) return null
  if (reason === 'cancelled' && (of === 'table' || of === 'card')) {
    return input.cancelledBy ? said(CANCELLED[input.cancelledBy]) : null
  }
  const found = Object.hasOwn(WHY[of], reason) ? WHY[of][reason] : undefined
  if (found !== undefined) return found === null ? null : said(found)
  if (saysCode(input) && Object.hasOwn(PROVIDER_CODES, reason)) {
    return { ...said(word('pw_code', 'provider')), code: reason }
  }
  return null
}
