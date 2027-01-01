// Paying from the bill (#114, D127 "The guest's bill screen"): what a face needs to draw choosing,
// the tip, the pay button and the screens a payment passes through, as pure functions with no
// React, so every face has the same rules.
//
// - `choosePay` adds up the lines the guest ticked and the tip (5, 10, 15 % or an amount, rounded
//   half-up through core's money module, rule 8). It is the screen's preview: the hold is priced by
//   the server from the POS's own amounts, and the face shows no success of its own (D72).
// - `payBlock` says why Pay is greyed.
// - `payStartCommand` builds the `pay.start` the face sends, each ticked line as the phone saw it.
// - `reconcilePicks` keeps the ticks across a fresh bill and clears only those of lines that changed
//   or went (a friend's new sent order never clears one, D127).
// - `payScreen` turns the paying phone's payment into the one screen to draw.

import {
  addMinor,
  type Currency,
  type Locale,
  type LocalizedText,
  localeToBcp47,
  percentOfMinor,
  subtractMinor,
  sumSignedMinor,
} from '@restro/core'

import { viewMinor, viewSignedMinor } from './money'
import { PAY_ENDS, type PayEnd, type PriceStopCard } from './service-vocabulary'
import { ANSWER_LOST_CODE, OFFLINE_CODE } from './services'
import type { PayingStrings, ServiceStrings, Strings } from './strings'
import { fallbackChain, pickText } from './text'

export { PAY_ENDS, type PayEnd }

import {
  type GroupBillView,
  type GroupTableView,
  type GuestCommand,
  type PayingView,
  type PaymentView,
  type PaySeenLine,
  ReceiptEmailSchema,
  type ServiceState,
  type TableBillLineView,
  type TableBillView,
} from './services'

/** The tip presets in whole percent of the chosen lines (D127). */
export const TIP_PERCENTS = [5, 10, 15] as const

/** One tip preset. */
export type TipPercent = (typeof TIP_PERCENTS)[number]

/** What the guest chose for the tip: nothing to start with; presets are never preselected. */
export type TipChoice =
  | { readonly kind: 'none' }
  | { readonly kind: 'percent'; readonly percent: TipPercent }
  | { readonly kind: 'other'; readonly minor: number }

/** No tip. */
export const NO_TIP: TipChoice = { kind: 'none' }

/** What was ticked: each line as the phone saw it when ticking, by line id. */
export type Picks = ReadonlyMap<string, PaySeenLine>

/** Every line of the bill a guest may tick: not in a payment that isn't final. */
export function freeLines(bill: TableBillView): readonly TableBillLineView[] {
  return bill.parts.flatMap((part) =>
    part.beingPaid ? [] : part.lines.filter((line) => !line.beingPaid),
  )
}

/** The line as the phone saw it. */
function seenOf(line: TableBillLineView): PaySeenLine {
  return { lineId: line.id, quantity: line.quantity, amountMinor: line.amountMinor }
}

/**
 * Whether the bill has lines and every one of them is in a payment that is not final (another
 * phone's, or a group's): the guest has nothing to tick because the bill is being paid right now.
 */
export function onlyBeingPaid(bill: TableBillView): boolean {
  return (
    freeLines(bill).length === 0 &&
    bill.parts.some((part) => part.beingPaid || part.lines.some((line) => line.beingPaid))
  )
}

/** Ticks `lineId`, or clears it when it is ticked. A line being paid is never ticked. */
export function togglePick(picks: Picks, bill: TableBillView, lineId: string): Picks {
  const next = new Map(picks)
  if (next.delete(lineId)) return next
  const line = freeLines(bill).find((candidate) => candidate.id === lineId)
  if (line !== undefined) next.set(lineId, seenOf(line))
  return next
}

/** "The whole bill": ticks every line free to pay, or clears all when they are all ticked. */
export function pickWhole(picks: Picks, bill: TableBillView): Picks {
  const free = freeLines(bill)
  if (free.length > 0 && free.every((line) => picks.has(line.id))) return new Map()
  return new Map(free.map((line) => [line.id, seenOf(line)]))
}

/**
 * The linked group whose bill one payment may cover (#542): the table's group where the venue's POS
 * moves lines to a payment table (`paysAcross`), else null (no group, or each table pays its own).
 */
export function payAcross(state: Pick<ServiceState, 'tableGroup'>): GroupBillView | null {
  const group = state.tableGroup ?? null
  return group !== null && group.paysAcross === true ? group : null
}

/**
 * The bill Pay reads: this table's own, or, where one payment covers several tables of its linked
 * group (`payAcross`), the lines of every member table whose bill read well, with the group's
 * totals over those tables and every member's paid lines (#542). A member table that is updating
 * adds no lines and no amount, so nothing of it can be ticked or reads in Pay (log 1.8), and the
 * bill is complete only when every member read. Null while this table has no bill of its own: the
 * server prices a payment from this table's reading too.
 */
export function payableBill(
  state: Pick<ServiceState, 'tableBill' | 'tableGroup'>,
): TableBillView | null {
  const own = state.tableBill ?? null
  const group = payAcross(state)
  if (own === null || group === null) return own
  const read = group.tables.filter((table) => table.complete)
  // Signed, through the money module (rule 8): a table's total may be negative (a discount, #293).
  const sum = (amount: (table: GroupTableView) => number) => sumSignedMinor(read.map(amount))
  return {
    ...own,
    complete: read.length === group.tables.length,
    totalMinor: sum((table) => table.totalMinor),
    paidMinor: sum((table) => table.paidMinor),
    owedMinor: sum((table) => table.owedMinor),
    parts: read.flatMap((table) => table.parts),
    paidLines: group.tables.flatMap((table) => table.paidLines),
  }
}

/** The lines of `table` free to pay on `bill`: none of a member table that is updating. */
function tableFreeLines(bill: TableBillView, table: GroupTableView): readonly TableBillLineView[] {
  const free = new Set(freeLines(bill).map((line) => line.id))
  return table.parts.flatMap((part) => part.lines.filter((line) => free.has(line.id)))
}

/** Whether every line of `table` free to pay is ticked: its "Whole table" reads pressed. */
export function tablePicked(picks: Picks, bill: TableBillView, table: GroupTableView): boolean {
  const lines = tableFreeLines(bill, table)
  return lines.length > 0 && lines.every((line) => picks.has(line.id))
}

/**
 * "Whole table" (#542): ticks every free line of one member table and leaves the other tables'
 * ticks as they are, or clears that table's when they are all ticked.
 */
export function pickTable(picks: Picks, bill: TableBillView, table: GroupTableView): Picks {
  const lines = tableFreeLines(bill, table)
  const next = new Map(picks)
  if (tablePicked(picks, bill, table)) {
    for (const line of lines) next.delete(line.id)
  } else {
    for (const line of lines) next.set(line.id, seenOf(line))
  }
  return next
}

/**
 * Keeps the ticks across a fresh bill (a face does not call it while this phone has a payment: the
 * server marks that payment's own lines `beingPaid`, which would empty the ticks "Pay again" keeps) and clears those of lines that changed (another quantity or
 * amount than the guest ticked), went, or are now in a payment. A friend's new sent order changes none.
 */
export function reconcilePicks(picks: Picks, bill: TableBillView): Picks {
  const free = new Map(freeLines(bill).map((line) => [line.id, line]))
  const kept = new Map<string, PaySeenLine>()
  for (const [id, seen] of picks) {
    const line = free.get(id)
    if (
      line !== undefined &&
      line.quantity === seen.quantity &&
      line.amountMinor === seen.amountMinor
    ) {
      kept.set(id, seen)
    }
  }
  return kept.size === picks.size ? picks : kept
}

/** What the screen adds up for the ticked lines and the tip. */
export interface PayTotals {
  /** The ticked lines' amounts. */
  readonly itemsMinor: number
  /**
   * "Prepaid at booking": the party's prepayment taken off these lines (D181), 0 for none. The tip
   * is still of the lines; the total is the lines less it, plus the tip.
   */
  readonly prepaidMinor: number
  /** The tip, 0 for none. */
  readonly tipMinor: number
  readonly totalMinor: number
  /** Each preset's amount on the ticked lines, for the buttons. */
  readonly presets: readonly { readonly percent: TipPercent; readonly tipMinor: number }[]
  /** False when the tip is more than the lines (the server refuses it). */
  readonly tipValid: boolean
}

/** What of the bill says whether the party's prepayment comes off (D181): the host's flag. */
export type PrepaidOnBill = Pick<TableBillView, 'prepaidMinor' | 'prepaidOffBill'>

/**
 * The party's prepayment taken off lines worth `itemsMinor` (D181), minor units: all of it where
 * the host says it comes off this bill and the lines are worth at least it, else 0 (the server
 * decides the same way at `pay.start`, and refuses `bill_changed` where the phone showed otherwise).
 */
export function prepaidOffOf(bill: PrepaidOnBill | null | undefined, itemsMinor: number): number {
  const prepaid = bill?.prepaidMinor ?? 0
  return bill?.prepaidOffBill === true && prepaid > 0 && itemsMinor >= prepaid ? prepaid : 0
}

/**
 * Adds up the ticked lines and the tip. The tip is of the ticked lines only (D127). Where no tip is
 * offered (`tipsOffered` false: the POS cannot record one), the tip is none, whatever was chosen
 * before the flag changed. Where the party's prepayment comes off the bill (`bill`, D181), it is
 * taken off the lines before the tip is added.
 */
export function choosePay(
  picks: Picks,
  chosen: TipChoice,
  tipsOffered: boolean,
  bill?: PrepaidOnBill | null,
): PayTotals {
  const itemsMinor = sumSignedMinor([...picks.values()].map((line) => line.amountMinor))
  return payTotalsOf(itemsMinor, chosen, tipsOffered, prepaidOffOf(bill, itemsMinor))
}

/**
 * The same sum for lines already added up (`itemsMinor`): the tip presets of those lines and the
 * total. `choosePay` and the pay-first Send (#258) share it, so a tip is worked out in one place.
 */
export function payTotalsOf(
  itemsMinor: number,
  chosen: TipChoice,
  tipsOffered: boolean,
  /** The prepayment taken off the lines (`prepaidOffOf`), 0 for none; never above them. */
  prepaidMinor = 0,
): PayTotals {
  const tip = tipsOffered ? chosen : NO_TIP
  const base = Math.max(itemsMinor, 0)
  const presets = TIP_PERCENTS.map((percent) => ({
    percent,
    tipMinor: percentOfMinor(base, percent),
  }))
  const tipMinor =
    tip.kind === 'none'
      ? 0
      : tip.kind === 'other'
        ? tip.minor
        : (presets.find((preset) => preset.percent === tip.percent)?.tipMinor ?? 0)
  return {
    itemsMinor,
    prepaidMinor,
    tipMinor,
    totalMinor: addMinor(subtractMinor(base, Math.min(prepaidMinor, base)), tipMinor),
    presets,
    tipValid: tipMinor <= base,
  }
}

/**
 * The address typed in the receipt field, as the command carries it: trimmed, and null for none.
 * Anything typed that is not one valid address is `invalid` (the field is never silently dropped:
 * the guest asked for a receipt there, and Pay stays greyed until it is fixed or emptied).
 */
export function receiptEmailOf(
  typed: string,
  offered: boolean,
):
  | { readonly kind: 'none' }
  | { readonly kind: 'valid'; readonly email: string }
  | { readonly kind: 'invalid' } {
  const text = typed.trim()
  if (!offered || text === '') return { kind: 'none' }
  return ReceiptEmailSchema.safeParse(text).success
    ? { kind: 'valid', email: text }
    : { kind: 'invalid' }
}

/** Whether the pay screen offers the receipt email field: the table's POS can issue the receipt. */
export function offersReceiptEmail(paying: PayingView | null | undefined): boolean {
  return paying?.electronicReceipt === true
}

/** Why Pay is greyed; the guest's words are in `strings.pay`. */
export type PayBlock =
  /** The phone has not reached Restro for about 10 s (D121): Pay is blocked, never queued. */
  | 'offline'
  /**
   * Ordering is paused (D120: a venue pause or a table pause): Pay is greyed whatever else holds, and
   * the guest reads the pause's own line, "Ordering is paused right now, please order from a waiter".
   */
  | 'ordering_paused'
  | 'cards_paused'
  | 'not_up_to_date'
  | 'nothing_picked'
  /** Every line is in another phone's payment that is not final: nothing is left to tick (#562). */
  | 'being_paid'
  /**
   * What was ticked comes to nothing or less: the POS's discount is as big as the lines (#293,
   * DA-8). A card payment of zero or a negative amount does not exist, so the guest is told to ask
   * the waiter instead of being offered a Pay that the server would refuse.
   */
  | 'nothing_owed'
  | 'below_minimum'
  | 'tip_too_big'
  /** An address was typed in the receipt field and is not a valid one (no words: the field says). */
  | 'bad_email'

/**
 * Why Pay is greyed now, or null. Paying off at the venue shows no Pay button at all
 * (`paying.state` `off`: "Ask your waiter to pay."), so it is not a block.
 */
export function payBlock(
  paying: PayingView,
  bill: TableBillView,
  picks: Picks,
  tip: TipChoice,
  tipsOffered: boolean,
  receiptEmail = '',
  /** `state.offline`: the phone is offline, so Pay is greyed whatever else holds (D121). */
  offline = false,
  /** `state.ordering.state` is `paused` (D120): Pay is greyed with the pause, never queued. */
  orderingPaused = false,
): PayBlock | null {
  if (offline) return 'offline'
  if (orderingPaused) return 'ordering_paused'
  if (paying.state === 'paused') return 'cards_paused'
  if (!bill.complete) return 'not_up_to_date'
  if (picks.size === 0) return onlyBeingPaid(bill) ? 'being_paid' : 'nothing_picked'
  const totals = choosePay(picks, tip, tipsOffered, bill)
  // A ticked set the POS's own discount brings to zero or below: there is nothing to charge a card.
  if (totals.itemsMinor <= 0) return 'nothing_owed'
  if (!totals.tipValid) return 'tip_too_big'
  // The smallest card payment is measured on what is held: the lines less the prepayment taken off
  // (D181), plus the tip (D127). Lines the prepayment covers whole leave nothing for a card.
  if (totals.totalMinor < paying.minCardMinor) return 'below_minimum'
  if (totals.prepaidMinor > 0 && totals.prepaidMinor >= totals.itemsMinor) return 'below_minimum'
  if (receiptEmailOf(receiptEmail, offersReceiptEmail(paying)).kind === 'invalid') {
    return 'bad_email'
  }
  return null
}

/** The `pay.start` for the ticked lines and the tip, each line as the phone saw it. */
export function payStartCommand(
  actionId: string,
  picks: Picks,
  chosen: TipChoice,
  tipsOffered: boolean,
  /** What was typed in the receipt field; sent only where it is a valid address (#186). */
  receiptEmail: string | null = null,
  receiptEmailOffered = false,
): Extract<GuestCommand, { kind: 'pay.start' }> {
  const tip = tipsOffered ? chosen : NO_TIP
  const typed = receiptEmailOf(receiptEmail ?? '', receiptEmailOffered)
  const totals = choosePay(picks, tip, tipsOffered)
  const seen = [...picks.values()]
  return {
    kind: 'pay.start',
    actionId,
    pick: {
      kind: 'lines',
      lines: seen.map((line) => ({ lineId: line.lineId, quantity: line.quantity })),
    },
    seen,
    // A preset goes as its percent (the server prices it), an amount as the amount.
    tipPercent: tip.kind === 'percent' ? tip.percent : null,
    tipMinor: tip.kind === 'other' && totals.tipMinor > 0 ? totals.tipMinor : null,
    ...(typed.kind === 'valid' ? { receiptEmail: typed.email } : {}),
  }
}

/**
 * The Paid screen's second line (#186, D127): where the guest's electronic receipt went out, it
 * says to whom ("was sent" where Restro sent the POS's file, "was requested" where the POS sends it
 * itself); otherwise the waiter brings paper. A bill that was paid twice has no receipt for this
 * card (D221).
 */
export function paidReceiptText(payment: PaymentView, words: PayingStrings): string {
  if (payment.paidTwice === true) return words.paidTwice
  const email = payment.receiptEmail
  if (payment.receiptEmailed === null || email === null || email === '') return words.paidReceipt
  return payment.receiptEmailed === 'sent'
    ? words.paidReceiptEmailed(email)
    : words.paidReceiptRequested(email)
}

/** What the venue bar and the bill sheet say the table owes (#586). */
export type BillTotal =
  /** The host's number, as text for the guest's language. */
  | { readonly kind: 'text'; readonly text: string }
  /** This phone's payment was confirmed and no complete reading since says what is left. */
  | { readonly kind: 'settling' }
  /** Nothing is owed, or there is no bill. */
  | { readonly kind: 'none' }

/**
 * The table's total as the header and the bill sheet both say it, so they agree by construction.
 * It is the host's own number (its record of the orders, else what the POS says is left to pay),
 * except right after this phone's payment was captured: the sitting ends only when a later
 * complete reading comes back empty (rule 6), so until a complete reading newer than the payment
 * is in, the old total would contradict the Paid screen. Then it is `settling`, never a total and
 * never "the table is closed": only the reading knows that (D72). It writes nothing.
 */
export function billTotal(
  state: Pick<ServiceState, 'bill' | 'tableBill' | 'payment' | 'paying'>,
  locale: Locale,
): BillTotal {
  const table = state.tableBill ?? null
  const payment = state.payment ?? null
  // The confirmed whole-bill payment: this phone's screen, or, once the receipt is dismissed, the
  // time the phone kept of it (`paying.recent`), so the header does not go back to the old total.
  const paidAt =
    payment !== null
      ? payment.mode === 'bill' && payment.state === 'captured' && payment.paidAt !== null
        ? Date.parse(payment.paidAt)
        : Number.NaN
      : (state.paying?.recent?.billPaidAt ?? Number.NaN)
  const showsPayment = payment !== null && payment.mode === 'bill' && payment.state === 'captured'
  if (table !== null && (showsPayment || (payment === null && !Number.isNaN(paidAt)))) {
    // Both times are the server's, so a phone's clock being ahead or behind changes nothing. Without
    // the reading's server time (an older server) no reading can be called newer: it keeps
    // settling, the cautious way.
    const readAt = table.complete ? table.serverReadAt : undefined
    if (!(readAt !== undefined && readAt > paidAt)) return { kind: 'settling' }
  }
  if (state.bill !== null && state.bill.sentOrders.length > 0) {
    return { kind: 'text', text: state.bill.total.text }
  }
  if (table !== null && table.owedMinor > 0) {
    return { kind: 'text', text: payMoney(table.owedMinor, table.currency, locale) }
  }
  return { kind: 'none' }
}

/** Whether the bill screen offers Pay: a bill, paying on or paused, and no payment of this phone's. */
export function offersPay(state: ServiceState): boolean {
  const paying = state.paying
  return (
    paying != null && paying.state !== 'off' && state.tableBill != null && state.payment == null
  )
}

/**
 * Whether paying is off at the venue (`paying.state` `off`: no payment account, readiness off) and
 * this phone has no payment to show. Then the guest page draws no Pay button anywhere and says
 * "Ask your waiter to pay." where the button would be (D127, D125, #346). The venue's Pay switch
 * (R15) says the owner wants paying; this says the server cannot take it. A phone that already has
 * a payment keeps its screen, so a payment in progress is never cut off. Not said yet: not off.
 */
export function payingOffHere(state: ServiceState): boolean {
  return state.paying?.state === 'off' && state.payment == null
}

/* ---------------------------------------------------------------------------------------------
 * The payment's screens
 * ------------------------------------------------------------------------------------------- */

/** The one screen a payment shows. */
export type PayScreen =
  /** "Preparing your bill…" with Pay later. */
  | { readonly kind: 'preparing' }
  /** The lines, tip, total, the card form and "Pay X" with Pay later. */
  | { readonly kind: 'card' }
  /** "Processing your payment…": everything between the hold and the capture. */
  | { readonly kind: 'waiting' }
  /** "Paid", the payment number, the lines. */
  | { readonly kind: 'paid' }
  /** All of what was taken is refunded since (#1388): one sentence, in place of all "Paid" shows. */
  | { readonly kind: 'refunded' }
  /**
   * "The venue is checking the payment": unconfirmed, stranded, capture failed, or no answer whether
   * the card was charged before Restro lost access to the venue's account (D213). `stopped` while
   * card payments are stopped and the payment is still open (#1290): `checkingText` words both.
   */
  | { readonly kind: 'checking'; readonly stopped?: true }
  /**
   * Ended with nothing charged; `again` offers "Pay again". `cancelled` is the guest's own. `held`
   * where a hold was made, which the bank may still show (#1290): `endHintText` says so.
   */
  | {
      readonly kind: 'ended'
      readonly end: PayEnd
      readonly again: boolean
      readonly held?: true
    }

/** The release reasons the guide words, and the ones that offer "Pay again". */
const ENDS: Readonly<Record<string, { end: PayEnd; again: boolean }>> = {
  busy: { end: 'busy', again: true },
  paying_paused: { end: 'paying_paused', again: false },
  paying_not_offered: { end: 'paying_off', again: false },
  below_minimum: { end: 'below_minimum', again: false },
  enter_refused: { end: 'enter_refused', again: false },
  item_unavailable: { end: 'item_unavailable', again: false },
  price_changed: { end: 'price_changed', again: false },
  bill_changed: { end: 'check_failed', again: true },
  check_failed: { end: 'check_failed', again: true },
  // D202: the card was refused before the close; the bill did not change. Another card may pay.
  capture_refused: { end: 'no_receipt', again: true },
  // The provider refused Restro's access and not the card (#1290): another card would be refused too.
  access_refused: { end: 'paying_paused', again: false },
  isolate_refused: { end: 'isolate_refused', again: false },
  // The sent order is certainly not on the till, its lines back in the bag (D116): it can go again.
  not_on_till: { end: 'no_receipt', again: true },
  no_receipt: { end: 'no_receipt', again: false },
  expired: { end: 'expired', again: true },
  cancelled: { end: 'cancelled', again: false },
}

/**
 * The screen of a payment card payments stopped under (#1290), or null where the stop says nothing
 * of it. The server says how the money stands: it reads "being checked" until Restro will never
 * charge it, and from then on that nothing was charged, without waiting for the hold's release.
 */
function stoppedPayScreen(payment: PaymentView): PayScreen | null {
  if (payment.stopped === undefined || payment.taken) return null
  if (payment.stopped === 'checking') {
    return paymentIsFinal(payment) ? null : { kind: 'checking', stopped: true }
  }
  const held = payment.stopped === 'uncharged_held' ? { held: true as const } : {}
  // The sent order is on the till, ordered and unpaid: its own words, stopped or not.
  if (payment.mode === 'pay_first' && payment.reason === 'no_receipt') {
    return { kind: 'ended', end: 'pay_first_unpaid', again: false, ...held }
  }
  if (payment.state !== 'released') {
    return paymentIsFinal(payment)
      ? null
      : { kind: 'ended', end: 'paying_paused', again: false, ...held }
  }
  // Let go: the reason it ended with says why, as it always did.
  const known = payment.reason === null ? undefined : ENDS[payment.reason]
  return known?.end === 'paying_paused' ? { kind: 'ended', ...known, ...held } : null
}

/** The screen of money the venue took: paid, until all of it is refunded (#1388). */
function takenScreen(payment: PaymentView): PayScreen {
  return payment.refundedInFull === true ? { kind: 'refunded' } : { kind: 'paid' }
}

/**
 * The screen for this phone's payment. Everything between the hold and the capture is one waiting
 * state with no step of the till named; only money taken is ever drawn as paid: `captured`, or
 * `unconfirmed` with the money taken before a close the POS did not confirm (D202), whose Paid
 * screen says the waiter brings the receipt. A release reason the
 * guide has no words for is `other` (worded calmly with "Nothing was charged"). A payment that card
 * payments stopped under reads that first (`stoppedPayScreen`).
 */
export function payScreen(payment: PaymentView): PayScreen {
  const stopped = stoppedPayScreen(payment)
  if (stopped !== null) return stopped
  switch (payment.state) {
    case 'requested':
    case 'priced':
      return { kind: 'preparing' }
    case 'awaiting_guest':
      return payment.form === null ? { kind: 'preparing' } : { kind: 'card' }
    case 'held':
    case 'queued':
    case 'isolated':
    case 'entered':
    case 'checked':
    case 'closed':
    case 'cancelling':
      return { kind: 'waiting' }
    case 'captured':
      return takenScreen(payment)
    case 'unconfirmed':
      return payment.taken ? takenScreen(payment) : { kind: 'checking' }
    case 'stranded':
    case 'capture_failed':
    case 'outcome_unknown':
      return { kind: 'checking' }
    // Restro lost access to the venue's payment account before any money was taken (D213). Not "Pay
    // again": the bill's items are not back on the guests' table yet. A pay-first sent order that
    // reached the till is ordered and unpaid, with its own words.
    case 'not_charged':
      return {
        kind: 'ended',
        end:
          payment.mode === 'pay_first' && payment.reason === 'access_removed_on_till'
            ? 'pay_first_access_lost'
            : 'no_receipt',
        again: false,
      }
    case 'released': {
      // A pay-first sent order that reached the till and was ended "No receipt" is ordered and unpaid:
      // its own words, never "The payment wasn't completed" (Martin 10-29).
      if (payment.mode === 'pay_first' && payment.reason === 'no_receipt') {
        return { kind: 'ended', end: 'pay_first_unpaid', again: false }
      }
      const known = payment.reason === null ? undefined : ENDS[payment.reason]
      return {
        kind: 'ended',
        end: known?.end ?? 'other',
        again: known?.again ?? false,
        ...(payment.priceChanged?.card === 'held' ? { held: true as const } : {}),
      }
    }
  }
}

/**
 * True once the payment cannot change: the page stops polling it. `unconfirmed` is not final: a
 * manager's answer moves it to captured or released (D127 3.5), so the page keeps reading it.
 */
export function paymentIsFinal(payment: PaymentView): boolean {
  return (
    payment.state === 'captured' ||
    payment.state === 'released' ||
    payment.state === 'stranded' ||
    payment.state === 'capture_failed' ||
    payment.state === 'not_charged' ||
    payment.state === 'outcome_unknown'
  )
}

/** The same amount within this many minutes asks "Pay again?" first (D127). */
export const SAME_AMOUNT_MINUTES = 15

/** The minutes ago to name in the check, or null when the amounts differ or it was long ago. */
export function sameAmountAgo(
  recent: { readonly amountMinor: number; readonly agoSeconds: number } | null | undefined,
  totalMinor: number,
): number | null {
  if (recent == null || recent.amountMinor !== totalMinor) return null
  if (recent.agoSeconds >= SAME_AMOUNT_MINUTES * 60) return null
  return Math.max(1, Math.round(recent.agoSeconds / 60))
}

/**
 * A paid or paying line's name for the guest's language: its text per language, else "Other item"
 * (worded by the shell, D75).
 */
export function lineNameText(
  name: LocalizedText | null,
  locale: Locale,
  otherItem: string,
): string {
  const picked = name === null ? null : pickText(name, fallbackChain(locale, locale, []))
  return picked?.text ?? otherItem
}

/** An amount of the paying screens as text for the guest's language ("27,50 EUR" / "27.50 EUR"). */
export function payMoney(minor: number, currency: Currency, locale: Locale): string {
  return viewMinor(minor, currency, locale).text
}

/**
 * The same for an amount that comes from the POS signed, so a waiter's discount line reads
 * "-4,00 €" (#293, DA-8): the bill's and a payment's lines, their sums and what is left to pay. A
 * face uses `payMoney` for its own estimates, which are never negative (rule 8).
 */
export function paySignedMoney(minor: number, currency: Currency, locale: Locale): string {
  return viewSignedMinor(minor, currency, locale).text
}

/** The language code a card form is shown in ("bg", "en"): the shell's locale without its region. */
export function payFormLocale(locale: Locale): string {
  return localeToBcp47(locale).split('-')[0] ?? 'en'
}

/**
 * The words for a refusal. The one place a face turns a code into words: `below_minimum` carries
 * the venue's own smallest card payment (`minCard`, the amount as text), and `rate_limited` on a
 * pay command is the guide's "Too many tries" rather than the order's "Too many changes". A code
 * the guide has no words for is `refusedOther`.
 */
export function refusalText(
  words: ServiceStrings,
  code: string | null | undefined,
  context: {
    readonly command?: string
    readonly minCard?: string | null
    /** What a group payment still has to claim, for `above_share` (the amount as text). */
    readonly left?: string | null
  } = {},
): string {
  if (code === null || code === undefined) return words.refusedOther
  if (code === 'below_minimum') {
    return context.minCard == null ? words.refusedOther : words.paying.belowMinimum(context.minCard)
  }
  // A part of a group payment the others' parts have overtaken, or one that would leave a rest
  // nobody could pay (D160 2.12): both carry an amount, so neither is in the refusals map.
  if (code === 'above_share') {
    return context.left == null ? words.refusedOther : words.paying.share.aboveShare(context.left)
  }
  if (code === 'rest_below_minimum') {
    return context.minCard == null
      ? words.refusedOther
      : words.paying.share.restBelowMinimum(context.minCard)
  }
  // The client's own answers (no server code): a Send or Pay it did not make while offline, and a
  // Send whose answer was lost (D120, D121).
  if (code === OFFLINE_CODE) return words.offline
  // A call (Call a waiter, Pay cash) has its own lost-answer line: "if your order isn't on your
  // bill" makes no sense for it.
  if (code === ANSWER_LOST_CODE)
    return context.command === 'service.request' ? words.callLost : words.sendLost
  if (code === 'rate_limited' && context.command?.startsWith('pay.'))
    return words.paying.rateLimited
  // A call on a table not open for phones speaks of the table, not of orders (lane 3 S19).
  if (code === 'table_not_open' && context.command === 'service.request')
    return words.callTableNotOpen
  return Object.hasOwn(words.refusals, code)
    ? words.refusals[code as keyof typeof words.refusals]
    : words.refusedOther
}

/**
 * What a face says while the table's ordering is `closed`: the table isn't taking orders, or its
 * code is no longer in use (D121), which no wait will end.
 */
export function orderingClosedText(
  ordering: { readonly retired?: true } | null | undefined,
  words: ServiceStrings,
): string {
  return ordering?.retired === true ? words.refusals.code_retired : words.orderingClosed
}

/**
 * The words of a "being checked" screen, a payment's or a group payment's: "Do not pay again" while
 * card payments are stopped and this guest's money is open (#1290), else that the venue checks it.
 */
export function checkingText(
  words: PayingStrings,
  screen: { readonly stopped?: true },
): { readonly title: string; readonly body: string } {
  return screen.stopped === true
    ? { title: words.stopped.checkingTitle, body: words.stopped.checkingBody }
    : { title: words.checkingTitle, body: words.checkingBody }
}

/**
 * The line under a stopped payment that ended with nothing charged, where a hold was made for this
 * guest: the bank may show the amount as pending. Null everywhere else (#1290).
 */
export function pendingText(words: PayingStrings, screen: { readonly held?: true }): string | null {
  return screen.held === true ? words.stopped.pending : null
}

/**
 * The line under this phone's own ended payment, or null for none: `pendingText`, and for one a new
 * price stopped after the card held the amount (#1479), that the bank lets it go.
 */
export function endHintText(
  strings: Strings,
  screen: { readonly end: PayEnd; readonly held?: true },
): string | null {
  if (screen.end !== 'price_changed') return pendingText(strings.services.paying, screen)
  return screen.held === true ? strings.songs.mine.moneyNote.bankReleases : null
}

/**
 * What the price popup says of the card (#1479), or null where no card form had been open: nothing
 * was taken, and where the card held the amount, that the bank lets it go.
 */
export function priceStopCardText(strings: Strings, card: PriceStopCard | null): string | null {
  if (card === null || card === 'unopened') return null
  const { released } = strings.booking.prepayment
  return card === 'held' ? `${released} ${strings.songs.mine.moneyNote.bankReleases}` : released
}

/**
 * The words of a payment that ended with nothing charged. `below_minimum` carries the venue's own
 * smallest card payment (`minCard`, the amount as text); without it the general line shows.
 */
export function endText(words: PayingStrings, end: PayEnd, minCard: string | null): string {
  if (end === 'below_minimum') {
    return minCard === null ? words.ended.other : words.endedBelowMinimum(minCard)
  }
  return words.ended[end]
}
