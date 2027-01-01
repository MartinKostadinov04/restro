// The words of a payment (#115; paying plan `docs/deliverables/2026-10-29-tonight-paying-plan.md`):
// its state for the Log (`lg_pay_state`) and the reasons a payment was released for the end of the
// night, as message keys of the `tonight` namespace (`ps_*`, `pr_*`). A state or reason code with no
// word is never drawn raw: the Log words the step without a state (`lg_pay_plain`), and a test fails
// on a code core writes that has no word.
import type { TonightView } from '@/server/tonight/view'

import type { Say } from './log-sentence'
import { untrueOnceCharged } from './payment-why'

/** Why card payments are stopped, as the screens are told it. */
type PayingProblem = Exclude<NonNullable<TonightView['paying']>['state'], 'setup'>

/**
 * Whether connecting again lets card payments back: not while the provider does not answer, nor
 * when it refuses Restro (#1290: Restro's team looks into it). A closed account never opens again,
 * but connecting after it makes a new one.
 */
export function reconnectHelps(problem: PayingProblem): boolean {
  return problem === 'lost' || problem === 'restricted' || problem === 'closed'
}

/** Each payment state's word (`ps_*`), by the state code the Log keeps. */
export const PAYMENT_STATE_WORDS: Readonly<Record<string, string>> = {
  requested: 'ps_requested',
  priced: 'ps_priced',
  awaiting_guest: 'ps_awaiting_guest',
  held: 'ps_held',
  queued: 'ps_queued',
  isolated: 'ps_isolated',
  // No state of its own: `isolated` with nothing moved (D221, `shownPaymentStep`).
  own_table: 'ps_own_table',
  entered: 'ps_entered',
  checked: 'ps_checked',
  closed: 'ps_closed',
  cancelling: 'ps_cancelling',
  captured: 'ps_captured',
  released: 'ps_released',
  unconfirmed: 'ps_unconfirmed',
  stranded: 'ps_stranded',
  capture_failed: 'ps_capture_failed',
  not_charged: 'ps_not_charged',
  outcome_unknown: 'ps_outcome_unknown',
}

/** Why a payment was released (end of night, section 3), by the reason code: `pr_*`. */
export const PAYMENT_RELEASE_REASONS: Readonly<Record<string, string>> = {
  cancelled: 'pr_cancelled',
  busy: 'pr_busy',
  paying_paused: 'pr_paying_paused',
  paying_not_offered: 'pr_paying_not_offered',
  check_failed: 'pr_check_failed',
  no_receipt: 'pr_no_receipt',
  not_on_till: 'pr_not_on_till',
  expired: 'pr_expired',
  hold_refused: 'pr_hold_refused',
  capture_refused: 'pw_capture_refused',
  // The provider refused Restro, not the card (#1290).
  access_refused: 'pr_access_refused',
  below_minimum: 'pr_below_minimum',
  // The lead's words, awaiting Martin 10-30 (paying plan, "Release reasons").
  bill_changed: 'pr_bill_changed',
  ask_waiter_to_split: 'pr_ask_waiter_to_split',
  item_unavailable: 'pr_item_unavailable',
  enter_refused: 'pr_enter_refused',
  isolate_refused: 'pr_isolate_refused',
}

/** The word of where a payment stands now; one with no payment table has moved nothing (D221). */
export function paymentStateKey(row: {
  readonly state: string
  readonly payTable: string | null
}): string | undefined {
  const own = row.state === 'isolated' && row.payTable === null
  return PAYMENT_STATE_WORDS[own ? 'own_table' : row.state]
}

/** The state words of one language, for the Log's sentence context. */
export function paymentStateWords(say: Say): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(PAYMENT_STATE_WORDS).map(([code, key]) => [code, say(key)]),
  )
}

/**
 * The word of why a payment, or one step of it, ended; null for a code with none (reported by the
 * loader, never shown raw) or one that could be untrue in its state (`untrueOnceCharged`).
 * `source` is the till's name, as every sentence names it. A cancelled payment says who cancelled
 * it, the guest or the venue, and has no word where that is not known (#1290).
 */
export function releaseReasonWord(
  say: Say,
  {
    state,
    reason,
    cancelledBy,
  }: {
    readonly state: string | null
    readonly reason: string | null
    readonly cancelledBy?: 'guest' | 'staff' | null | undefined
  },
  source: string,
): string | null {
  if (reason === null || untrueOnceCharged(state, reason)) return null
  if (reason === 'cancelled') {
    if (cancelledBy === 'staff') return say('pr_cancelled_venue')
    if (cancelledBy !== 'guest') return null
  }
  const key = PAYMENT_RELEASE_REASONS[reason]
  return key === undefined ? null : say(key, { source })
}

/**
 * The answers a manager gave, by code: their words as a record (`m_ok`, `m_no`, `m_till_*`), read
 * after the fact by someone else, so never a first-person button label: `close_on_till`'s button
 * is `m_paid_till` ("I'll close it in …"), its record the neutral Log words.
 */
export const PAYMENT_ANSWER_WORDS: Readonly<Record<string, string>> = {
  receipt_printed: 'm_ok',
  no_receipt: 'm_no',
  on_till: 'm_till_ok',
  not_on_till: 'm_till_no',
  close_on_till: 'lg_pay_close_on_till',
  paid_twice: 'lg_pay_paid_twice',
  expired: 'pr_expired',
}
