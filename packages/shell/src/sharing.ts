// Sharing the bill by amount (D160 §3, #544): a group payment, where the guests of a table settle
// one bill together and each phone's card takes a part of it. "Split the amount" is the button's
// wording only — the thing is a group payment (GLOSSARY).
//
// Everything here is pure, so every face has the same rules and the same words:
//
// - `offersShare` says whether the bill screen shows "Split the amount" at all;
// - `sharePart` checks what the guest typed, or "The rest", against core's own limits (rule 8);
// - `shareBlock` says why Pay on "Your part" is greyed, and `shareScreen` which one screen this
//   phone draws for the share the host sent;
// - `shareStartCommand` and `shareHoldCommand` build the two commands a face sends.
//
// The face shows no success of its own (D72): "Paid" is this phone's hold `captured`, and the
// table's bill is paid only once the share itself says so.

import { type Currency, type Locale, type SharePartProblem, sharePartProblem } from '@restro/core'

import { parseMinor } from './money'
import { NO_TIP, type PayTotals, payMoney, payTotalsOf, type TipChoice } from './paying'
import {
  type GuestCommand,
  type PayingView,
  type ServiceState,
  SHARE_ENDS,
  SHARE_HOLD_STATES,
  type ShareEnd,
  type ShareHoldState,
  type ShareView,
} from './services'
import type { PayingStrings } from './strings'

export { SHARE_ENDS, SHARE_HOLD_STATES, type ShareEnd, type ShareHoldState }

/**
 * Whether the bill screen offers "Split the amount" beside Pay: paying is on here, the venue's POS
 * closes one bill with several card payments and guests here do not pay before they order
 * (`ordering.sharing`, D160 2.8), and neither this phone nor its table is in one already. Where it
 * is false the face draws Pay alone — never a button the server would refuse (`share_not_offered`).
 */
export function offersShare(state: ServiceState): boolean {
  return (
    state.ordering?.sharing === true &&
    state.paying != null &&
    state.paying.state === 'on' &&
    state.tableBill != null &&
    state.payment == null &&
    state.share == null
  )
}

/**
 * Whether a group payment is still taking parts: a phone may take one, or give its own back. Before
 * `awaiting_guest` the share is still being priced from the POS's own amounts, and nothing of it
 * can be claimed yet.
 */
export function shareGathering(share: Pick<ShareView, 'state'>): boolean {
  return share.state === 'awaiting_guest'
}

/**
 * The minutes a group payment still has (D160 2.4: it runs out 10 minutes after the first part),
 * rounded up and never below 1 while any time is left; null once it has run out or has no deadline.
 * `now` is the phone's own clock in milliseconds.
 */
export function shareMinutesLeft(endsAt: string | null, now: number): number | null {
  if (endsAt === null) return null
  const left = Date.parse(endsAt) - now
  if (Number.isNaN(left) || left <= 0) return null
  return Math.max(1, Math.ceil(left / 60_000))
}

/** How long a group payment still has, as a phone says it. */
export type ShareTimeLeft =
  /** Minutes left, rounded up: never below 1 while any time is left. */
  | { readonly kind: 'minutes'; readonly minutes: number }
  /**
   * The deadline has passed and the share still gathers: the worker has not let the holds go yet.
   * It reads as ending, never as "1 min" (#987 item 7), and never as ended before the server says so.
   */
  | { readonly kind: 'ending' }

/**
 * The time line of a group payment: the minutes left, "ending" once the deadline passed while the
 * share still gathers, or null where there is no deadline yet (no part taken) or the share no longer
 * gathers (covered, or let go: its own screen says so).
 */
export function shareTimeLeft(
  share: Pick<ShareView, 'endsAt' | 'state'>,
  now: number,
): ShareTimeLeft | null {
  if (share.endsAt === null) return null
  const minutes = shareMinutesLeft(share.endsAt, now)
  if (minutes !== null) return { kind: 'minutes', minutes }
  if (Number.isNaN(Date.parse(share.endsAt)) || !shareGathering(share)) return null
  return { kind: 'ending' }
}

/** What the guest chose as their part: an amount they typed, or "The rest" as one tap. */
export type SharePartChoice =
  | { readonly kind: 'rest' }
  | { readonly kind: 'amount'; readonly typed: string }

/** "The rest": what is left of the shared amount. */
export const SHARE_REST: SharePartChoice = { kind: 'rest' }

/** The part the guest chose, or why it cannot be taken. */
export type SharePart =
  /** `minor` is the part without the tip, ready for `share.hold`. */
  | { readonly kind: 'ok'; readonly minor: number }
  /** Nothing is typed yet: Pay is greyed with no words. */
  | { readonly kind: 'empty' }
  /** What is typed is not an amount: Pay is greyed with no words. */
  | { readonly kind: 'bad' }
  /** The amount is an amount, but the limits refuse it; the words are `strings.pay.share`. */
  | { readonly kind: 'problem'; readonly problem: SharePartProblem }

/**
 * Checks the part the guest chose against core's own limits (rule 8, D160 2.11 and 2.12): never
 * above what is left of the shared amount, never below the smallest card payment, and never
 * leaving the others a rest nobody could pay. "The rest" is what is left, which is refused only
 * where it is below the smallest card payment — nobody can pay it, so the waiter finishes the bill.
 */
export function sharePart(choice: SharePartChoice, share: ShareView): SharePart {
  if (choice.kind === 'amount' && choice.typed.trim() === '') return { kind: 'empty' }
  const minor =
    choice.kind === 'rest' ? share.leftMinor : parseMinor(choice.typed.replace(/\s/g, ''))
  if (minor === null || minor <= 0) return { kind: 'bad' }
  const problem = sharePartProblem({
    sharedMinor: share.sharedMinor,
    claimedMinor: share.claimedMinor,
    partMinor: minor,
    minimumMinor: share.minimumMinor,
  })
  return problem === null ? { kind: 'ok', minor } : { kind: 'problem', problem }
}

/** The words under the amount field for a part the limits refuse (D160 2.12). */
export function sharePartText(
  words: PayingStrings,
  problem: SharePartProblem,
  share: ShareView,
  locale: Locale,
): string {
  const amount = (minor: number) => payMoney(minor, share.currency, locale)
  switch (problem) {
    case 'above_share':
      return words.share.aboveShare(amount(share.leftMinor))
    case 'below_minimum':
      return words.share.smallestCard(amount(share.minimumMinor))
    case 'rest_below_minimum':
      return words.share.restBelowMinimum(amount(share.minimumMinor))
  }
}

/** Why Pay on "Your part" is greyed; the words are in `strings.pay` and `strings.pay.share`. */
export type ShareBlock =
  /** The phone has not reached Restro for about 10 s (D121): Pay is blocked, never queued. */
  | 'offline'
  | 'cards_paused'
  /** The share is no longer taking parts: covered, or let go. */
  | 'share_over'
  /** Nothing usable is typed yet (no words: the field says). */
  | 'no_amount'
  /** The amount is above what is left, below the smallest card payment, or leaves a bad rest. */
  | SharePartProblem
  | 'tip_too_big'

/**
 * Why Pay on "Your part" is greyed now, or null. The part is checked against the share as the host
 * last sent it: the server checks it again against the holds of the moment, and a part the others
 * overtook meanwhile is refused `above_share` with the fresh amount.
 */
export function shareBlock(
  share: ShareView,
  choice: SharePartChoice,
  paying: PayingView,
  tip: TipChoice,
  tipsOffered: boolean,
  /** `state.offline`: the phone is offline, so Pay is greyed whatever else holds (D121). */
  offline = false,
): ShareBlock | null {
  if (offline) return 'offline'
  if (paying.state === 'paused') return 'cards_paused'
  if (!shareGathering(share)) return 'share_over'
  const part = sharePart(choice, share)
  if (part.kind === 'empty' || part.kind === 'bad') return 'no_amount'
  if (part.kind === 'problem') return part.problem
  if (!payTotalsOf(part.minor, tip, tipsOffered).tipValid) return 'tip_too_big'
  return null
}

/** What this phone's part comes to with its tip: the hold the provider is asked for (D160 2.6). */
export function shareTotals(
  choice: SharePartChoice,
  share: ShareView,
  tip: TipChoice,
  tipsOffered: boolean,
): PayTotals {
  const part = sharePart(choice, share)
  return payTotalsOf(part.kind === 'ok' ? part.minor : 0, tip, tipsOffered)
}

/**
 * The `share.start` for the ticked lines, each line as the phone saw it (D111). It is the same pick
 * a Pay sends: the server prices the shared amount from the POS's own amounts, and this phone's own
 * part is a `share.hold` afterwards, with its own tip.
 */
export function shareStartCommand(
  actionId: string,
  start: Extract<GuestCommand, { kind: 'pay.start' }>,
): Extract<GuestCommand, { kind: 'share.start' }> {
  return { kind: 'share.start', actionId, pick: start.pick, seen: start.seen }
}

/** The `share.hold` for this phone's own part and its tip, or null while the part is refused. */
export function shareHoldCommand(
  actionId: string,
  share: ShareView,
  choice: SharePartChoice,
  chosen: TipChoice,
  tipsOffered: boolean,
): Extract<GuestCommand, { kind: 'share.hold' }> | null {
  const part = sharePart(choice, share)
  if (part.kind !== 'ok') return null
  const tip = tipsOffered ? chosen : NO_TIP
  const totals = payTotalsOf(part.minor, tip, tipsOffered)
  return {
    kind: 'share.hold',
    actionId,
    paymentId: share.id,
    // "The rest" goes as "the rest", so the server takes what is left at the moment it reads the
    // holds and a part claimed in between never makes this one refused (D160 2.11).
    part: choice.kind === 'rest' ? { kind: 'rest' } : { kind: 'amount', minor: part.minor },
    tipPercent: tip.kind === 'percent' ? tip.percent : null,
    tipMinor: tip.kind === 'other' && totals.tipMinor > 0 ? totals.tipMinor : null,
  }
}

/* ---------------------------------------------------------------------------------------------
 * The share's screens
 * ------------------------------------------------------------------------------------------- */

/** The one screen a group payment shows on this phone. */
export type ShareScreen =
  /** The share is taking parts and this phone has none: what is held, what is left, and Pay. */
  | { readonly kind: 'open' }
  /** This phone's part is being prepared. */
  | { readonly kind: 'preparing' }
  /** This phone's card form, with its part, its tip and "Pay X". */
  | { readonly kind: 'card' }
  /** This phone's part is held and the others' are still to come. */
  | { readonly kind: 'waiting' }
  /** This phone is giving its own part back. */
  | { readonly kind: 'releasing' }
  /** The shared amount is covered and the bill is being paid. */
  | { readonly kind: 'closing' }
  /** This phone's part was taken: paid. */
  | { readonly kind: 'paid' }
  /** This phone's part paid the bill and is refunded in full since (#1388): one sentence. */
  | { readonly kind: 'refunded' }
  /** The table paid, on a phone that took no part of its own. */
  | { readonly kind: 'settled' }
  /**
   * "The venue is checking the payment": a capture that did not go through, or nobody knows whether
   * the card was charged (D213). `stopped` while card payments are stopped and this guest's own
   * card is what is open (#1290): `checkingText` words both.
   */
  | { readonly kind: 'checking'; readonly stopped?: true }
  /**
   * Card payments stopped after this phone's card was charged and before the bill was paid (#1290):
   * the amount, to show the waiter (`shareChargedText`).
   */
  | { readonly kind: 'charged'; readonly amountMinor: number }
  /**
   * Ended before the bill was paid: with nothing charged, or (`refunded`) with each card taken
   * being refunded in full; `again` offers "Start again". `held` as for a payment (`pendingText`).
   */
  | {
      readonly kind: 'ended'
      readonly end: ShareEnd
      readonly again: boolean
      readonly held?: true
    }

/** The end reasons the ticket words, and the one that offers "Start again". */
const ENDS: Readonly<Record<string, { end: ShareEnd; again: boolean }>> = {
  expired: { end: 'expired', again: false },
  cancelled: { end: 'cancelled', again: false },
  withdrawn: { end: 'withdrawn', again: false },
  // The bill moved under the share, so nothing was charged and the picking starts over (2.13).
  bill_changed: { end: 'bill_changed', again: true },
  // Some cards were taken before one guest's was refused, and the share ran out or was cancelled
  // before that guest paid again: each card taken is being refunded in full (D202, #1068).
  share_refunded: { end: 'refunded', again: false },
}

/** The share's reason once it ended after some cards were taken (core's `SHARE_REFUNDED`). */
const SHARE_REFUNDED = 'share_refunded'
/** This phone's own reason while its card is charged and could not be refunded (#1290). */
const REFUND_FAILED = 'refund_failed'
/** This phone's own reason while its card was charged and nobody knows if it was refunded (#1290). */
const REFUND_UNKNOWN = 'refund_unknown'
/** The share's reason while it waits for one guest's new card (core's `SHARE_SHORT`). */
const SHARE_SHORT = 'share_short'

/**
 * Whether a share takes parts again because one card did not go through after the lines moved
 * (D202, #1068): the open screen says so above what is left.
 */
export function shareShortOfCard(share: Pick<ShareView, 'state' | 'reason'>): boolean {
  return shareGathering(share) && share.reason === SHARE_SHORT
}

/**
 * The card was never charged and Restro lost access to the venue's account (D213). No "Start
 * again": the bill's items are not back on the guests' table yet.
 */
const NOT_CHARGED: ShareScreen = { kind: 'ended', end: 'not_charged', again: false }

function endedScreen(reason: string | null): ShareScreen {
  const known = reason === null ? undefined : ENDS[reason]
  return { kind: 'ended', end: known?.end ?? 'other', again: known?.again ?? false }
}

/** What the share itself shows on a phone that has no part of its own. */
function shareOnly(share: ShareView): ShareScreen {
  switch (share.state) {
    // The shared amount is still being priced: nothing to claim and nothing to show of it yet.
    case 'requested':
    case 'priced':
      return { kind: 'preparing' }
    case 'awaiting_guest':
      return { kind: 'open' }
    case 'held':
    case 'queued':
    case 'isolated':
    case 'entered':
    case 'checked':
    case 'closed':
      // Ended after some cards were taken: they are being refunded, never "covered" (D72).
      if (share.reason === SHARE_REFUNDED) return endedScreen(share.reason)
      return { kind: 'closing' }
    // Every hold is being let go (the time ran out, staff cancelled, the last part was taken back or
    // the bill changed): ending with nothing charged, worded by the share's own reason, never
    // "covered" (D72, #987 item 3). Nothing of it was ever taken: a hold is not a charge.
    case 'cancelling':
      return endedScreen(share.reason)
    case 'captured':
      return { kind: 'settled' }
    case 'unconfirmed':
    case 'stranded':
    case 'capture_failed':
    case 'outcome_unknown':
      return { kind: 'checking' }
    case 'not_charged':
      return NOT_CHARGED
    case 'released':
      return endedScreen(share.reason)
  }
}

/** The states of a part that no longer, or not yet, speak for this phone's card. */
const NO_CARD_OF_ITS_OWN: readonly (ShareHoldState | undefined)[] = [undefined, 'released']

/**
 * The screen of a group payment that card payments stopped under (#1290), or null where the stop
 * says nothing to this phone. Each guest reads what happened to their own card; a phone with no
 * card in it reads the table's, in words that name no payment of its own.
 */
function stoppedShareScreen(share: ShareView): ShareScreen | null {
  const mine = share.mine
  switch (mine?.stopped) {
    case 'checking':
      return { kind: 'checking', stopped: true }
    case 'charged':
      return mine?.chargedMinor === undefined
        ? { kind: 'checking', stopped: true }
        : { kind: 'charged', amountMinor: mine.chargedMinor }
    case 'uncharged_held':
      return { kind: 'ended', end: 'paying_paused', again: false, held: true }
    case 'uncharged':
      return { kind: 'ended', end: 'paying_paused', again: false }
    case undefined:
      break
  }
  if (share.stopped === undefined || !NO_CARD_OF_ITS_OWN.includes(mine?.state)) return null
  return share.stopped === 'checking'
    ? { kind: 'checking' }
    : { kind: 'ended', end: 'paying_paused', again: false }
}

/**
 * The one screen this phone draws for a group payment. A phone with no part of its own follows the
 * share; a phone with one follows its own hold, because that is what its card did. Only `captured`
 * is ever drawn as paid (D72), and never once the whole payment ended with the bill unpaid
 * (refunded, or D213's two endings). A part that was let go (the guest took it back, or the card never
 * held) no longer speaks for this phone: it follows the share like a phone with no part, so the
 * guest sees the share still gathering, the bill paid by the others, or the share's own ending,
 * "The bill changed" with "Start again" included (#987 item 6). A part whose card was charged and
 * could not be refunded says so before anything else, wherever the share stands (#1290), and then
 * comes what is true while card payments are stopped (`stoppedShareScreen`).
 */
export function shareScreen(share: ShareView): ShareScreen {
  const mine = share.mine
  if (mine?.state === 'releasing' || mine?.state === 'captured') {
    if (mine.reason === REFUND_FAILED || mine.reason === REFUND_UNKNOWN) {
      return { kind: 'ended', end: mine.reason, again: false }
    }
  }
  const stopped = stoppedShareScreen(share)
  if (stopped !== null) return stopped
  if (mine === null) return shareOnly(share)
  switch (mine.state) {
    case 'requested':
      return { kind: 'preparing' }
    case 'awaiting_guest':
      return mine.form === null ? { kind: 'preparing' } : { kind: 'card' }
    case 'held':
      // The part is safe; what shows is whether the table is still gathering or already paying.
      return shareGathering(share) ? { kind: 'waiting' } : { kind: 'closing' }
    case 'releasing':
      return { kind: 'releasing' }
    case 'captured':
      // This card was taken, but the share ended before the bill was paid: it is being refunded
      // in full (D202, #1068), so "Paid" would be untrue (D72).
      if (share.reason === SHARE_REFUNDED) return endedScreen(share.reason)
      // Restro lost access to the venue's account before the bill was paid (D213): this card's
      // money paid nothing, and whether it goes back is not Restro's to say any more.
      if (share.state === 'not_charged' || share.state === 'outcome_unknown') {
        return { kind: 'checking' }
      }
      return mine.refundedInFull === true ? { kind: 'refunded' } : { kind: 'paid' }
    case 'capture_failed':
      return { kind: 'checking' }
    // This guest's own card, whatever the others' cards and the whole payment ended as (D213): "Nothing was
    // charged" must never reach a guest whose own card may have been.
    case 'outcome_unknown':
      return { kind: 'checking' }
    case 'not_charged':
      return NOT_CHARGED
    case 'released':
      // Nothing of this phone's card is held any more: the share itself says what is true now.
      return shareOnly(share)
  }
}

/** Whether this phone may still give its own part back (D160 2.5: until the amount is covered). */
export function offersTakeBack(share: ShareView): boolean {
  const mine = share.mine
  return (
    mine !== null &&
    // Stopped, there is nothing to take back: Restro lets the holds go by itself (#1290).
    mine.stopped === undefined &&
    shareGathering(share) &&
    (mine.state === 'awaiting_guest' || mine.state === 'held')
  )
}

/** The words of a group payment that ended before the bill was paid. */
export function shareEndText(words: PayingStrings, end: ShareEnd): string {
  if (end === 'bill_changed') return words.share.billChanged
  if (end === 'expired') return words.share.expired
  if (end === 'refunded') return words.share.refunded
  if (end === REFUND_FAILED) return words.share.refundFailed
  if (end === REFUND_UNKNOWN) return words.share.refundUnknown
  // One line for a bill and for a group payment (D213).
  if (end === 'not_charged') return words.ended.no_receipt
  if (end === 'paying_paused') return words.ended.paying_paused
  return words.share.nothingCharged
}

/** What a guest reads whose card was charged before card payments stopped (#1290). */
export function shareChargedText(
  words: PayingStrings,
  screen: Extract<ShareScreen, { kind: 'charged' }>,
  share: Pick<ShareView, 'currency'>,
  locale: Locale,
): string {
  return words.stopped.charged(payMoney(screen.amountMinor, share.currency, locale))
}

/**
 * "27,50 EUR of 109,00 EUR covered · 81,50 EUR left": what the table has covered so far. The parts
 * are held, not charged, so the line never says "paid" (D72, #1186).
 */
export function shareProgressText(
  words: PayingStrings,
  share: ShareView,
  locale: Locale,
  currency: Currency = share.currency,
): string {
  const amount = (minor: number) => payMoney(minor, currency, locale)
  return words.share.progress(
    amount(share.heldMinor),
    amount(share.sharedMinor),
    amount(share.leftMinor),
  )
}
