// The payment route after the hold (#111; D122 §8, D124 §1, D127 §The route, D202; design §5.1
// steps 5–9, §5.3, §6): the worker's compare-and-sets from `held` to captured, released,
// unconfirmed, stranded or capture failed, and the staff's answer to an unconfirmed close.
//
// One card (D202: the money is taken before the POS closes the bill):
//
//   held ─claim_table─▶ queued ─isolated─▶ isolated ─checked─▶ checked ─captured─▶ checked (taken) ─closed─▶ closed ─captured─▶ captured
//    │                    │                    │                   └ refused: capture_refused ┐                └─▶ unconfirmed (paid, not closed)
//    └── busy / paused ───┴─▶ cancelling ◀─ undone ◀──────────────────────────────────────────┘                     └─answer─▶ captured
//                                  └──▶ released (or stranded)
//
// A group payment (#543) takes the money first too (D202, #1068): after the last check every
// guest's hold is captured (`share.hold_captured`), the payment records what was taken, and the one
// close follows, then `captured`; a close not proven asks "Paid by card, not closed" as for one
// card. One card short after the lines moved waits for that guest's new card (`share_short`); a
// share that ends then refunds every captured card whole before its lines go back
// (`share_refunded`, `group-payment.ts`). A payment closed before its capture under D127 (in flight
// at the change), one card or a group, is captured the old way.
//
// - The queue (D124 §1): a held payment joins its bar's queue, or the venue's where its table has
//   no bar (then the payment tables with no bar serve it). First come, first served: it takes the
//   n-th free payment table, n being the payments ahead of it. A table counts as free only when the
//   worker just read it empty and no payment holds it. After 60 seconds of waiting the payment is
//   cancelled `busy` (or `paying_paused` while ordering or paying is paused). A POS that is busy is
//   asked again inside the same wait (#1521), and a payment that uses it up there ends the same way
//   (`busyEnding`).
// - The payment owns its payment table from `queued` until it is final and a read shows the table
//   empty (`payment.table_freed`): the lock has no deadline, nothing takes it over.
// - The worker moves the lines (`isolateLines`) and puts them back (`undoIsolate`) only while it
//   holds the real table's write turn (`payment.turn`, the table's `order_slot`), so no send adds a
//   sent order to the bill meanwhile.
// - The last check (`payment.checked`): the isolated bill shows exactly the confirmed lines and
//   amounts, still open; anything else stops the payment (`check_failed`), which the worker undoes.
//   A lower amount only when a fresh read of the real table shows the missing line was voided.
// - The capture (D202): right after the last check, before any close. Captured, the payment stays
//   `checked` with what was taken (`captured_minor`). Refused for good, nothing was charged: an
//   on-bill payment's lines go back (`capture_refused`: the guest told nothing was charged); a
//   pay-first sent order, already on the till, is `capture_failed` for the owners.
// - A payment Restro recorded it will never charge (`payment.stop_capture`, #1290) is never
//   captured: every capture's attempt reads the record under the payment's lock, and the payment
//   ends by letting its hold go (`payment.end_stopped`, `capture-stopped.ts`).
// - Once the money is taken it is never released, undone or refunded on its own: only a manager's
//   refund (D148) gives it back. The close is sent once and read back; proven, the payment is
//   `closed`, then `captured`. Unknown or refused, it is `unconfirmed` and a manager is asked
//   "Paid by card, not closed" (the alert's `question: 'paid'`): "Receipt printed" or "I'll close
//   it in the POS" (`close_on_till`) both end it `captured` with a paper receipt to bring. It stays
//   on the end-of-night list until answered or refunded in full. "Paid twice" (D221) is for a
//   payment that stayed on the guests' own table alone (`paid-twice.ts`): it stays `unconfirmed`,
//   with no receipt to bring, until its card is refunded in full.
// - A close attempted before the capture (D127's order: groups, payments in flight at the change)
//   is never undone either: an unknown or refused close is `unconfirmed` until a manager or owner
//   answers "Receipt printed" (capture) or "No receipt" (put the lines back, release). A close may
//   still land after the read-back window (C52): after "No receipt" the hold is released only once
//   the lines are proven back on the real table. Otherwise the payment is `unconfirmed` again
//   (`lines_not_back`) and a manager answers once more: "Receipt printed" captures, "No receipt"
//   releases and settles it `stranded`, with no move back tried (#153).
// - Money alerts go through #83's alert kinds (`alert-rules.ts`); every step is a `payment.state`
//   Log entry, kept as a record.
//
// Paying pauses only stop a payment from joining the queue: once its lines moved, the route runs
// to its end, whatever the sitting does (staff may end a sitting at any time).

import {
  alerts,
  logEntries,
  paymentAccounts,
  paymentHolds,
  paymentLines,
  paymentRefunds,
  paymentSteps,
  payments,
  sentOrders,
  venueTables,
} from '@restro/db'
import { and, count, desc, eq, exists, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm'
import { z } from 'zod'

import { isAccountRefusal } from '../account-refusals'
import { idSchema, newId } from '../ids'
import { addMinor, subtractMinor, sumSignedMinor } from '../money'
import { DecimalQuantitySchema } from '../quantity'
import { SERVICE_TIMINGS, type ServiceTimings } from '../timings'
import { accountRemoved } from './account-removed'
import { closeAlertRows, openAlertsOf } from './alert-rows'
import {
  cardFormOverdue,
  PAYMENT_CAPTURE_FAILED_KIND,
  PAYMENT_CHECK_FAILED_KIND,
  PAYMENT_HOLD_EXPIRED_KIND,
  PAYMENT_LINES_NOT_BACK_KIND,
  PAYMENT_REFUNDED_KIND,
  PAYMENT_RELEASE_REFUSED_KIND,
  PAYMENT_STRANDED_KIND,
  PAYMENT_STUCK_KIND,
  PAYMENT_UNCONFIRMED_KIND,
  PREPAYMENT_DEDUCTION_UNPROVEN_KIND,
  ruleOf,
} from './alert-rules'
import { anyCaptureUnanswered, captureStopped, stepsNamed } from './capture-state'
import { ACCESS_REFUSED_REASON, PAUSED_REASON, stoppedEnding } from './capture-stop-rule'
import { defineCommand, type ServiceTx } from './definition'
import { BUSY_ANSWER } from './emptied-bill'
import {
  type IsolateRefusalReason,
  type PaymentEndReason,
  type ProviderRefusalReason,
  UNDONE_REASONS,
} from './end-reasons'
import { lockPaymentTables, paymentTablesOf, touchPaymentTables } from './group-pay'
import { tableIsNotGone } from './guest-tables'
import {
  freePaymentTable,
  holdsLease,
  type LeaseKey,
  leaseLedgerKey,
  lockLeases,
  readLease,
  releaseLease,
  renewLease,
  takeLease,
  takePaymentTable,
} from './leases'
import { ALERT_SAID, recordRetainUntil } from './log'
import { openOrders } from './open-orders'
import { givesPaymentTableBack, PAID_TWICE, PAID_TWICE_DETAIL, paidTwice } from './paid-twice'
import { orderingPauseId } from './pause-scope'
import {
  billClosedUntaken,
  captureAttempted,
  chargedAfterLetGo,
  closeAttempted,
  closePaymentAlert,
  endPayFirstBeforePos,
  enterAttempted,
  isFinalHold,
  isFinalPaymentState,
  lockSentOrder,
  logPayment,
  PAYMENT_QUEUE_MS,
  type PaymentRow,
  quantityKey,
  recordPayFinished,
  SHARE_GATHERING_MS,
  signedSumMinor,
} from './pay'
import { settlePayFirstSentOrder } from './pay-first-sent-order'
import { payingPaused } from './paying-pause'
import { isTablePaymentKind, tablePaymentOf, tablePaymentOnly } from './payment-kind'
import { lastCallOf, logTeamTold } from './payment-trace'
import type { Permission } from './permissions'
import { refundedInFull, refundResultColumns } from './refund-result'
import { toldStuck } from './refund-steps'
import { accepted, type ResultDetails, refused, type ServiceResult } from './results'
import { BUDGET_WAIT_MS, LEASE_MARGIN_MS } from './send-timings'
import { shareRefundsEnded } from './share-refund-state'
import {
  decideWholeBill,
  LEFT_OWN_TABLE_DETAIL,
  OWN_TABLE_DETAIL,
  WHOLE_BILL_STEP,
  wholeBillNow,
} from './whole-bill'
import {
  onOwnTable,
  recordWholeBill,
  WHOLE_BILL_CHANGED,
  WHOLE_BILL_SHORT,
  wholeBillRoute,
} from './whole-bill-route'

/** The pause before each POS write of the route, inside the POS's calls per second (5 for the pilot). */
export const PAYMENT_WRITE_PAUSE_MS = 1_000

/**
 * How long one hold of the real table's write turn lasts, in whole seconds, for these timings: one
 * move with its reads (the payment table and the real table before it, one read back after it),
 * the pause and the write. One undo (a read, the write, a read back, the real table's read that
 * proves the lines back) fits too. Derived from the
 * timings as the send's slot leases are (`slotLeaseSeconds`), so the turn never passes mid-move.
 */
export function paymentTurnSeconds(timings: ServiceTimings = SERVICE_TIMINGS): number {
  const read = BUDGET_WAIT_MS + timings.readTimeoutMs
  const write = BUDGET_WAIT_MS + timings.writeTimeoutMs
  // The step's own turn on the POS first (one chain of calls at a time per POS instance).
  return Math.ceil(
    (BUDGET_WAIT_MS + 3 * read + PAYMENT_WRITE_PAUSE_MS + write + LEASE_MARGIN_MS) / 1_000,
  )
}

/** The real table's write turn for the default timings. */
export const PAYMENT_TURN_SECONDS = paymentTurnSeconds()

/** A wait for a payment table longer than this is counted (#111). */
export const PAYMENT_LONG_WAIT_MS = 10_000

/**
 * The staff's answers to an unconfirmed payment. To a close (#111): "Receipt printed" or "No
 * receipt". To a pay-first sent order whose entry is not known or whose check failed (#113), where no
 * close was attempted: the sent order is on the till (`on_till`: checked again, then closed and
 * captured as usual) or it is not (`not_on_till`: the hold is released). Staff words come with the
 * Tonight screen (#115).
 */
export const PAYMENT_ANSWERS = [
  'receipt_printed',
  'no_receipt',
  'on_till',
  'not_on_till',
  // D202: the money was taken and the till did not close the bill; the manager closes it there.
  'close_on_till',
  // D221: the bill on the guests' own table was paid another way too; the card is refunded.
  PAID_TWICE,
] as const
/** The answers a manager gives about a pay-first sent order, before any close (#113). */
const ENTRY_ANSWERS: readonly string[] = ['on_till', 'not_on_till']
/** The unconfirmed reasons of a pay-first sent order before any close (#113). */
const ENTRY_REASONS: readonly (string | null)[] = ['enter_unknown', 'entered_check_failed']
/** The questions a manager answers: the close, then whether the items are back (#153). */
export const PAYMENT_QUESTIONS = ['close', 'lines_not_back'] as const

/**
 * The close question's `question` detail when the money was taken before it (D202): "Paid by card,
 * not closed on the till". Its answers are "Receipt printed" and "I'll close it on the till"
 * (`CLOSE_ANSWERS_TAKEN`); "No receipt" releases nothing, since no hold is left.
 */
export const PAID_NOT_CLOSED = 'paid'
/** The answers to a close question whose money was taken (D202). */
const CLOSE_ANSWERS_TAKEN: readonly string[] = ['receipt_printed', 'close_on_till']

/**
 * Why a close is unconfirmed, waiting for an answer: the POS didn't answer, or refused after the
 * close was attempted; or, after "No receipt", the lines were not proven back on the table (#153).
 * A pay-first sent order (#113): its entry's outcome is not known, or its bill failed the check.
 */
export const PAYMENT_UNCONFIRMED_REASONS = [
  'close_unknown',
  'close_refused',
  'lines_not_back',
  'enter_unknown',
  'entered_check_failed',
] as const satisfies readonly PaymentEndReason[]
const UNCONFIRMED_REASONS = PAYMENT_UNCONFIRMED_REASONS

const paymentId = idSchema('py')
const tableId = idSchema('tb')
export const CodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
export const MinorSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER)
export const PosRefSchema = z.string().min(1).max(200)

// ---------------------------------------------------------------------------------------------
// Locks

// The helpers below are shared with the pay-first route (`pay-first.ts`, #113).

export interface Locked {
  readonly payment: PaymentRow
  readonly leases: Map<string, { readonly holder: string | null; readonly fence: number }>
  /** The open alert of each kind claimed, by kind. */
  readonly alerts: Map<string, { readonly id: string; readonly doneAt: Date | null }>
}

/**
 * Locks the venue's payment account, before any payment: a stop of paying locks the account and
 * then the venue's live payments (`stopLivePayments`, #1290), so a step that wrote the account
 * under a payment's lock could wait for the stop while the stop waits for it.
 */
export async function lockAccountRow(stx: ServiceTx): Promise<void> {
  stx.rows.claim('payment', [`account:${stx.venueId}`])
  await stx.tx
    .select({ venueId: paymentAccounts.venueId })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
    .for('update')
}

/**
 * Locks a payment and what its step may touch, in the fixed order: the table's order (sitting
 * share), a pay-first payment's sent order, the leases, the alerts it may raise or close, the
 * venue's payment account where the step may write it, then the payment.
 */
export async function lockRoute(
  stx: ServiceTx,
  id: string,
  touches: {
    readonly leases?: (found: {
      readonly tableId: string
      readonly paymentTableId: string | null
    }) => readonly LeaseKey[]
    readonly alertKinds?: readonly string[]
    /**
     * Other payments whose alerts of these kinds are locked with this payment's, in one sorted
     * claim before either payment row (#704): the refund of a line that may close the alert of
     * the bill or of the prepayment, whichever of the two is locked.
     */
    readonly alertsAlsoOf?: readonly string[]
    /** The step may write the venue's payment account (`lockAccountRow`). */
    readonly account?: boolean
  } = {},
): Promise<Locked | ServiceResult> {
  // The table never changes on a payment; the payment table only under the payment's lock, so a
  // step that finds it changed meanwhile refuses and the worker runs it again.
  const [row] = await stx.tx
    .select({
      kind: payments.kind,
      tableId: payments.tableId,
      sittingId: payments.sittingId,
      paymentTableId: payments.paymentTableId,
      sentOrderId: payments.sentOrderId,
    })
    .from(payments)
    .where(and(eq(payments.id, id), eq(payments.venueId, stx.venueId)))
  // A prepayment never takes the bill's route (#582): it has no table to lock or close.
  const found = row === undefined ? null : tablePaymentOf(row)
  if (found === null) return refused(null, 'payment_missing')
  // Every table the payment covers (#542: a linked group's), in table-id order.
  await lockPaymentTables(stx, { id, tableId: found.tableId })
  if (found.sentOrderId !== null) await lockSentOrder(stx, found.sentOrderId)
  const leases = await lockLeases(stx, touches.leases?.(found) ?? [])
  const kinds = touches.alertKinds ?? []
  const open = new Map<string, { readonly id: string; readonly doneAt: Date | null }>()
  if (kinds.length > 0) {
    const subjects = [...new Set([id, ...(touches.alertsAlsoOf ?? [])])]
    stx.rows.claim(
      'alert',
      subjects.flatMap((subject) => kinds.map((kind) => `${kind}:${subject}`)),
    )
    const rows = await stx.tx
      .select({
        id: alerts.id,
        kind: alerts.kind,
        doneAt: alerts.doneAt,
        subjectId: alerts.subjectId,
      })
      .from(alerts)
      .where(and(inArray(alerts.kind, [...kinds]), inArray(alerts.subjectId, subjects)))
      .orderBy(alerts.kind, alerts.subjectId)
      .for('update')
    for (const row of rows) {
      if (row.subjectId !== id) continue
      if (!open.has(row.kind) || row.doneAt === null) open.set(row.kind, row)
    }
  }
  if (touches.account === true) await lockAccountRow(stx)
  stx.rows.claim('payment', [id])
  const [payment] = await stx.tx.select().from(payments).where(eq(payments.id, id)).for('update')
  if (payment === undefined) return refused(null, 'payment_missing')
  if (payment.paymentTableId !== found.paymentTableId) return refused(null, 'payment_changed')
  return { payment: tablePaymentOnly(payment), leases, alerts: open }
}

/** The payment table's lease. */
const paymentTableLease = (key: string): LeaseKey => ({ scope: 'payment_table', key })
/** The real table's write turn: its `order_slot` lease (D115). */
const turnLease = (key: string): LeaseKey => ({ scope: 'order_slot', key })

// ---------------------------------------------------------------------------------------------
// Writes

/**
 * What went back so far to the cards a group payment's bill took: the same cards its captured amount
 * counts, never one let go and charged all the same (`chargedAfterLetGo`). A venue can refund a card
 * at its provider before Restro has recorded the whole charge; each such refund waits on its card
 * (`payment.observe`), and the payment's total takes them in with its captured amount (#1290).
 */
async function refundedOfTaken(stx: ServiceTx, paymentId: string): Promise<number> {
  const holds = await stx.tx
    .select()
    .from(paymentHolds)
    .where(eq(paymentHolds.paymentId, paymentId))
  return holds
    .filter((hold) => hold.state === 'captured' && !chargedAfterLetGo(hold))
    .reduce((total, hold) => addMinor(total, hold.refundedMinor), 0)
}

/**
 * The columns a move writes. Its reason is one of the lists the screens have words for
 * (`end-reasons.ts`), the provider's own code, a manager's answer, or none.
 */
type MoveSet = Omit<Partial<typeof payments.$inferInsert>, 'reason'> & {
  readonly reason?:
    | PaymentEndReason
    | ProviderRefusalReason
    | (typeof PAYMENT_ANSWERS)[number]
    | null
}

/** The provider's code as the worker reports it: one of the connector contract's. */
const providerCode = (code: string) => code as ProviderRefusalReason

/**
 * Moves the payment to `state` (with more columns), logs it, and touches the table. A group
 * payment's captured amount is written here only, and its refunded total with it
 * (`refundedOfTaken`).
 */
export async function move(
  stx: ServiceTx,
  locked: Locked,
  state: string,
  set: MoveSet = {},
  details?: Readonly<Record<string, string | number | boolean | null>>,
  /** True only where a stop, and not the POS, leaves the bill `unconfirmed` (`logPayment`). */
  byStop = false,
): Promise<void> {
  const { payment } = locked
  const final = isFinalPaymentState(state)
  const settles = final && payment.settledAt === null
  const refundedMinor =
    typeof set.capturedMinor === 'number' && payment.sharedMinor !== null
      ? await refundedOfTaken(stx, payment.id)
      : undefined
  await stx.tx
    .update(payments)
    .set({
      state,
      ...(refundedMinor === undefined ? {} : { refundedMinor }),
      ...(settles
        ? { settledAt: sql`now()`, retainUntil: recordRetainUntil(await stx.dbNow()) }
        : {}),
      ...(final ? {} : { settledAt: null, retainUntil: null }),
      ...set,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, payment.id))
  // It shows on every table it covers, its own among them (#542).
  await touchPaymentTables(stx, payment)
  // Nothing moved while the bill is on the guests' own table: the Log and the bank's evidence say so
  // (D221), but not of the write by which it leaves that table, nor of the one that claims another.
  const ownTable =
    state === 'isolated' &&
    (set.paymentTableId ?? null) === null &&
    details?.[LEFT_OWN_TABLE_DETAIL] !== true &&
    (await onOwnTable(stx, payment))
  await logPayment(
    stx,
    payment,
    state,
    set.reason ?? payment.reason ?? null,
    ownTable ? { ...details, [OWN_TABLE_DETAIL]: true } : details,
    byStop,
  )
  // Paying ended (D142), recorded by the write that settles the payment and no other.
  if (settles) {
    await recordPayFinished(
      stx,
      { ...payment, capturedMinor: set.capturedMinor ?? payment.capturedMinor },
      state,
    )
  }
}

/**
 * Records what the POS closed, line by line (#197), keyed by the line's place in the payment (from
 * 1): the quantity and amount it closed. A line not in `closed` was dropped or voided by the POS
 * and reads as not paid. Run again (a re-check) it replaces what an earlier check recorded.
 */
export async function markClosed(
  stx: ServiceTx,
  paymentId: string,
  closed: ReadonlyMap<number, { readonly quantity: string; readonly amountMinor: number }>,
): Promise<void> {
  await stx.tx
    .update(paymentLines)
    .set({ closedMinor: null, closedQuantity: null })
    .where(eq(paymentLines.paymentId, paymentId))
  for (const [position, line] of closed) {
    await stx.tx
      .update(paymentLines)
      .set({ closedMinor: line.amountMinor, closedQuantity: line.quantity })
      .where(and(eq(paymentLines.paymentId, paymentId), eq(paymentLines.position, position)))
  }
}

/**
 * Raises one alert of `kind` about the payment, once (its key is claimed by `lockRoute`). `again`
 * raises a new one where the earlier is done: the same question asked a second time (#113).
 */
export async function raise(
  stx: ServiceTx,
  locked: Locked,
  kind: string,
  permission: Permission,
  more: Readonly<Record<string, string | number | boolean>> = {},
  again = false,
): Promise<void> {
  const earlier = locked.alerts.get(kind)
  if (earlier !== undefined && (!again || earlier.doneAt === null)) return
  const { payment } = locked
  // A pay-first sent order's order, as staff know it by its short reference (Tonight's meta line).
  const reference = await referenceOf(stx, payment.sentOrderId)
  await stx.tx.insert(alerts).values({
    id: newId('al'),
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind,
    audience: 'venue',
    subjectId: payment.id,
    permission,
    // What staff need at the till: the table and the amounts. Never a POS id or a guest's data.
    // Until when the hold may be captured: a question is reminded again as it runs out (#112).
    details: {
      paymentId: payment.id,
      tableId: payment.tableId,
      amountMinor: payment.amountMinor,
      tipMinor: payment.tipMinor,
      currency: payment.currency,
      captureBefore: payment.captureBefore?.toISOString() ?? null,
      ...(reference === null ? {} : { reference }),
      ...more,
    },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  await stx.log({
    kind: 'alert.raised',
    tableId: payment.tableId,
    sittingId: payment.sittingId,
    reason: kind,
    details: saidOf(more),
  })
}

/** What changes an alert's words, kept on the Log's line so that its title says the same (#1290). */
function saidOf(
  more: Readonly<Record<string, string | number | boolean>>,
): Record<string, string | number | boolean> {
  return Object.fromEntries(
    Object.entries(more).filter(([key]) => (ALERT_SAID as readonly string[]).includes(key)),
  )
}

/**
 * Raises the alert in place of one of its kind that is still open, which is closed: what the open one
 * says about the payment, its amounts or its words, is no longer so (#1290). Nothing is over by it, so
 * a kind whose end is told (`resolvedNotice`) closes quietly here.
 */
export async function raiseInstead(
  stx: ServiceTx,
  locked: Locked,
  kind: string,
  permission: Permission,
  more: Readonly<Record<string, string | number | boolean>> = {},
): Promise<void> {
  const earlier = locked.alerts.get(kind)
  if (earlier !== undefined && earlier.doneAt === null) {
    await closePaymentAlert(stx, earlier.id, ruleOf(kind, 'venue').resolvedNotice === true)
  }
  const others = new Map([...locked.alerts].filter(([other]) => other !== kind))
  await raise(stx, { ...locked, alerts: others }, kind, permission, more)
}

/** The reference of a payment's sent order (a pay-first sent order), or null. */
async function referenceOf(stx: ServiceTx, sentOrderId: string | null): Promise<string | null> {
  if (sentOrderId === null) return null
  const [order] = await stx.tx
    .select({ reference: sentOrders.reference })
    .from(sentOrders)
    .where(eq(sentOrders.id, sentOrderId))
  return order?.reference ?? null
}

/** An accepted answer naming the payment and where it stands. */
export function at(
  payment: { readonly id: string },
  state: string,
  changed: boolean,
  more: ResultDetails = {},
): ServiceResult {
  return accepted(null, { details: { paymentId: payment.id, state, changed, ...more } })
}

/** True when `lockRoute` (or `lockRefundRoute`) refused instead of locking. */
export const refusedLock = <T extends { readonly payment: unknown }>(
  locked: T | ServiceResult,
): locked is ServiceResult => 'status' in locked

// ---------------------------------------------------------------------------------------------
// The queue

type LogDetails = Readonly<Record<string, string | number | boolean | null>>

/** Why a payment ends, and what the Log's line of it says. */
interface QueueEnding {
  readonly reason: 'busy' | 'paying_paused' | 'paying_not_offered' | 'access_refused'
  readonly details?: LogDetails
}

/** Why a payment ends at an account that takes no payments now; null while it takes them. */
async function accountEnds(stx: ServiceTx): Promise<QueueEnding | null> {
  const [account] = await stx.tx
    .select({ state: paymentAccounts.state })
    .from(paymentAccounts)
    .where(eq(paymentAccounts.venueId, stx.venueId))
  if (account?.state === 'connected') return null
  return { reason: account?.state === 'lost_access' ? 'paying_paused' : 'paying_not_offered' }
}

/** How long a wait was, for the Log and the worker's count. */
const waitOf = (waitedMs: number) => ({ waitedMs, longWait: waitedMs > PAYMENT_LONG_WAIT_MS })

/**
 * The payment's one wait, for its payment table and then for a POS that is busy (#1521): since when
 * it waits, whether a pause holds it, and how it ends once the wait is used up.
 */
async function queueWait(stx: ServiceTx, payment: PaymentRow) {
  const now = (await stx.dbNow()).getTime()
  const endsAt = payment.queueEndsAt ?? new Date(now + PAYMENT_QUEUE_MS)
  const restroPaused = await payingPaused(stx)
  const orderingPause = await orderingPauseId(stx, payment.tableId, payment.barId)
  const paused = restroPaused || orderingPause !== null
  const waited = waitOf(Math.max(0, now - (endsAt.getTime() - PAYMENT_QUEUE_MS)))
  const ended: QueueEnding = {
    reason: paused ? 'paying_paused' : 'busy',
    details: {
      ...waited,
      // Which pause it was (`PAUSED_BY`); left out again where the ending points at its entry.
      ...(restroPaused
        ? { pausedBy: 'paying' }
        : orderingPause !== null
          ? { pausedBy: 'ordering', pauseId: orderingPause }
          : {}),
    },
  }
  return { now, endsAt, paused, waited, ended }
}

/**
 * Why a payment whose POS stayed busy ends (#1521): as its stop says where Restro will never charge
 * it, as its account says where that takes no payments, and otherwise as a wait that is used up,
 * with how long the POS was busy (`busyWait`).
 */
export async function busyEnding(
  stx: ServiceTx,
  payment: PaymentRow,
  step: PosWrite,
): Promise<QueueEnding> {
  const stopped = await stoppedEnding(stx, payment)
  if (stopped !== null) return { reason: stopped.why, details: stopped.logged }
  const account = await accountEnds(stx)
  if (account !== null) return account
  const { ended } = await queueWait(stx, payment)
  return { ...ended, details: { ...ended.details, ...(await busyWait(stx, payment, step)) } }
}

/** The step that puts a payment's items on its payment table: a move, or a pay-first entry. */
type PosWrite = 'isolateLines' | 'addLines'

/**
 * How long a payment waited for a busy POS, for the Log and the worker's count (#1521): since the
 * POS first answered its `step` "busy", never the wait for its payment table before that, which
 * `payment.claim_table` tells. Nothing for one the POS never answered "busy".
 */
export async function busyWait(
  stx: ServiceTx,
  payment: PaymentRow,
  step: PosWrite,
): Promise<ReturnType<typeof waitOf> | undefined> {
  const calls = await stepsNamed(stx, payment.id, step)
  const first = calls.find((call) => call.answer === BUSY_ANSWER)
  if (first === undefined) return undefined
  return waitOf(Math.max(0, (await stx.dbNow()).getTime() - first.at.getTime()))
}

/**
 * `payment.claim_table`: a held (or waiting) payment asks for a payment table. `freeTables` are the
 * payment tables the worker read empty just now; only one no payment holds is taken.
 */
export function paymentClaimTable() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.claim_table'),
      paymentId,
      freeTables: z.array(tableId).max(100),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        leases: () => command.freeTables.map(paymentTableLease),
        alertKinds: [PAYMENT_UNCONFIRMED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (payment.paymentTableId === null && (payment.state === 'checked' || onItsWay(payment))) {
        const { route } = await wholeBillRoute(stx, payment.id)
        if (route === 'left') return await claimAfterMoney(stx, locked, command.freeTables)
      }
      if (!isQueuing(payment)) {
        return at(payment, payment.state, false, { paymentTableId: payment.paymentTableId })
      }
      const noAccount = await accountEnds(stx)
      if (noAccount !== null) {
        await move(stx, locked, 'cancelling', { reason: noAccount.reason })
        return at(payment, 'cancelling', true)
      }

      const { now, endsAt, paused, waited, ended } = await queueWait(stx, payment)
      // The payments ahead in the same queue: waiting longer, with no table yet.
      const sameQueue =
        payment.barId === null ? isNull(payments.barId) : eq(payments.barId, payment.barId)
      const ahead = await stx.tx
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.venueId, stx.venueId),
            inArray(payments.state, ['held', 'queued']),
            isNull(payments.paymentTableId),
            // A held prepayment (#582) has no payment table either, and queues for none.
            isTablePaymentKind(),
            sameQueue,
            // A payment whose wait already ran out is cancelled at its own turn, never ahead (P8).
            gt(payments.queueEndsAt, new Date(now)),
            or(
              lt(payments.queueEndsAt, endsAt),
              and(eq(payments.queueEndsAt, endsAt), lt(payments.id, payment.id)),
            ),
          ),
        )
      const free = await freePaymentTables(stx, locked, command.freeTables)
      // A payment whose money is taken goes before every one that is not charged yet (D221).
      const paid = await leftWaiting(stx, payment, now)
      const choice = paused ? undefined : free[paid.length + ahead.length]
      if (choice !== undefined) {
        const taken = await takePaymentTable(stx, { key: choice.id, holder: payment.id })
        if (taken.taken) {
          await move(
            stx,
            locked,
            'queued',
            { paymentTableId: choice.id, queueEndsAt: endsAt },
            { paymentTableId: choice.id, ...waited },
          )
          return at(payment, 'queued', true, {
            paymentTableId: choice.id,
            waitedMs: waited.waitedMs,
          })
        }
      }
      if (now >= endsAt.getTime()) {
        await move(stx, locked, 'cancelling', { reason: ended.reason }, ended.details)
        return at(payment, 'cancelling', true, { waitedMs: waited.waitedMs })
      }
      if (payment.state === 'held') {
        await move(stx, locked, 'queued', { queueEndsAt: endsAt })
        return at(payment, 'queued', true, { paymentTableId: null, waiting: true })
      }
      return at(payment, 'queued', false, { paymentTableId: null, waiting: true })
    },
  })
}

/** The payment tables of `read` that this payment may take: its own bar's, and no payment's. */
async function freePaymentTables(
  stx: ServiceTx,
  locked: Locked,
  read: readonly string[],
): Promise<{ readonly id: string }[]> {
  if (read.length === 0) return []
  const { barId } = locked.payment
  const candidates = await stx.tx
    .select({ id: venueTables.id })
    .from(venueTables)
    .where(
      and(
        inArray(venueTables.id, [...read]),
        eq(venueTables.isPaymentTable, true),
        isNull(venueTables.archivedAt),
        // Gone from the POS's floor since the worker read it (D195, #960): not taken.
        tableIsNotGone,
        barId === null ? isNull(venueTables.barId) : eq(venueTables.barId, barId),
      ),
    )
    .orderBy(venueTables.id)
  return candidates.filter(
    (table) =>
      (locked.leases.get(leaseLedgerKey(paymentTableLease(table.id)))?.holder ?? null) === null,
  )
}

/**
 * The payments that left the guests' own table with the money taken and still wait for a payment
 * table in this payment's queue (D221). One whose wait ran out is never ahead, as for the others.
 */
async function leftWaiting(
  stx: ServiceTx,
  payment: PaymentRow,
  now: number,
): Promise<{ readonly id: string; readonly endsAt: Date }[]> {
  const rows = await stx.tx
    .select({ id: payments.id, endsAt: payments.queueEndsAt })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        inArray(payments.state, ['checked', 'isolated']),
        // One that ended waits for its refunds, not for a table.
        or(isNull(payments.reason), eq(payments.reason, WHOLE_BILL_SHORT)),
        isNull(payments.paymentTableId),
        ne(payments.id, payment.id),
        payment.barId === null ? isNull(payments.barId) : eq(payments.barId, payment.barId),
        gt(payments.queueEndsAt, new Date(now)),
        exists(
          stx.tx
            .select({ seq: paymentSteps.seq })
            .from(paymentSteps)
            .where(
              and(
                eq(paymentSteps.paymentId, payments.id),
                eq(paymentSteps.step, WHOLE_BILL_STEP),
                eq(paymentSteps.outcome, 'refused'),
              ),
            ),
        ),
      ),
    )
  return rows.flatMap(({ id, endsAt }) => (endsAt === null ? [] : [{ id, endsAt }]))
}

/**
 * A payment whose bill changed between the money and the close asks for a payment table (D221). It
 * goes before every payment that is not charged yet, and neither a pause nor the venue's payment
 * account stops it: the money is taken. With none free for `PAYMENT_QUEUE_MS` the bill stays with
 * the guests and staff are asked, as after any close without proof; its lines stay taken, so nobody
 * pays them again.
 *
 * One whose cards do not cover the bill yet waits for as long as a share gathers instead, its lines
 * taken: then it ends, every card charged is refunded whole, and the lines can be paid again. A share
 * short of a card ends by its own clock (`share.expire`).
 */
async function claimAfterMoney(
  stx: ServiceTx,
  locked: Locked,
  read: readonly string[],
): Promise<ServiceResult> {
  const { payment } = locked
  const now = (await stx.dbNow()).getTime()
  const { state } = payment
  const waits = uncovered(payment) ? SHARE_GATHERING_MS : PAYMENT_QUEUE_MS
  const endsAt = payment.queueEndsAt ?? new Date(now + waits)
  const ahead = (await leftWaiting(stx, payment, now)).filter(
    (other) =>
      other.endsAt.getTime() < endsAt.getTime() ||
      (other.endsAt.getTime() === endsAt.getTime() && other.id < payment.id),
  )
  const choice = (await freePaymentTables(stx, locked, read))[ahead.length]
  const waitedMs = Math.max(0, now - (endsAt.getTime() - waits))
  if (choice !== undefined) {
    const taken = await takePaymentTable(stx, { key: choice.id, holder: payment.id })
    if (taken.taken) {
      await move(
        stx,
        locked,
        state,
        { paymentTableId: choice.id },
        { paymentTableId: choice.id, waitedMs, longWait: waitedMs > PAYMENT_LONG_WAIT_MS },
      )
      return at(payment, state, true, { paymentTableId: choice.id, waitedMs })
    }
  }
  if (now >= endsAt.getTime() && uncovered(payment)) {
    if (payment.reason === null) {
      await move(stx, locked, state, { reason: 'check_failed' }, { why: 'no_payment_table' })
      return at(payment, state, true, { reason: 'check_failed', waitedMs })
    }
  } else if (now >= endsAt.getTime()) {
    await unproven(stx, locked, 'close_refused', { code: 'no_payment_table', waitedMs })
    return at(payment, 'unconfirmed', true, { waitedMs })
  }
  return at(payment, state, false, { paymentTableId: null, waiting: true })
}

/**
 * `payment.table_freed`: the worker read the payment table empty after its payment became final.
 * The table is free for the next payment (`givesPaymentTableBack`).
 */
export function paymentTableFreed() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.table_freed'), paymentId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        leases: (found) =>
          found.paymentTableId === null ? [] : [paymentTableLease(found.paymentTableId)],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (payment.paymentTableId === null) return at(payment, payment.state, false)
      if (!givesPaymentTableBack(payment)) {
        return refused(null, 'payment_not_final', { state: payment.state })
      }
      await freePaymentTable(stx, { key: payment.paymentTableId, holder: payment.id })
      await stx.tx
        .update(payments)
        .set({ paymentTableId: null, ...stx.provenance, updatedAt: sql`now()` })
        .where(eq(payments.id, payment.id))
      await logPayment(stx, payment, payment.state, 'table_freed', {
        paymentTableId: payment.paymentTableId,
      })
      return at(payment, payment.state, true, { freed: payment.paymentTableId })
    },
  })
}

/** The guests' own table's open bills as the worker read them, for the whole bill's route (D221). */
const WholeBillReadingsSchema = z
  .array(
    z.strictObject({
      pos: PosRefSchema,
      totalMinor: z.int(),
      paidMinor: MinorSchema,
      paymentInFlight: z.boolean(),
      lines: z
        .array(
          z.strictObject({
            pos: PosRefSchema,
            quantity: DecimalQuantitySchema,
            amountMinor: z.int(),
          }),
        )
        .max(500),
    }),
  )
  .max(100)

/**
 * `payment.whole_bill`: a held (or waiting) payment asks whether it takes the guests' whole bill and
 * closes it on their own table (D221), before it asks for a payment table. The worker holds the
 * table's turn (`fence`) and read the table in it. Taken, the payment is `isolated` with no payment
 * table: no lines have to move. Else `because` says why, nothing changes, and it goes over a payment
 * table as before. Paying paused or no longer offered is the queue's own to answer.
 */
export function paymentWholeBill() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.whole_bill'),
      paymentId,
      /** The turn the table was read in. */
      fence: z.int().nonnegative(),
      /** The POS refuses to close a bill that is not as it was read. */
      supported: z.boolean(),
      /** The POS takes several payments in one close, one per card of a group payment. */
      severalPayments: z.boolean().default(false),
      /** Null for a reading that is not complete (rule 6). */
      bills: WholeBillReadingsSchema.nullable(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        leases: (found) => [turnLease(found.tableId)],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (!isQueuing(payment)) return at(payment, payment.state, false)
      const waits = (because: string) => at(payment, payment.state, false, { own: false, because })
      const turn = { ...turnLease(payment.tableId), holder: payment.id, fence: command.fence }
      if (!(await holdsLease(stx, turn))) return waits('no_turn')
      const [account] = await stx.tx
        .select({ state: paymentAccounts.state })
        .from(paymentAccounts)
        .where(eq(paymentAccounts.venueId, stx.venueId))
      if (
        account?.state !== 'connected' ||
        (await payingPaused(stx)) ||
        (await orderingPauseId(stx, payment.tableId, payment.barId)) !== null
      ) {
        return waits('paying_stopped')
      }
      const lines = await stx.tx
        .select({
          tableId: paymentLines.tableId,
          pos: paymentLines.posLineRef,
          quantity: paymentLines.quantity,
          amountMinor: paymentLines.posAmountMinor,
        })
        .from(paymentLines)
        .where(eq(paymentLines.paymentId, payment.id))
        .orderBy(paymentLines.position)
      const [others] = await stx.tx
        .select({ held: count() })
        .from(paymentLines)
        .where(
          and(
            eq(paymentLines.tableId, payment.tableId),
            eq(paymentLines.open, true),
            ne(paymentLines.paymentId, payment.id),
          ),
        )
      const decided = decideWholeBill({
        supported: command.supported,
        onBill: payment.kind === 'on_bill',
        severalCards: payment.sharedMinor !== null,
        severalPayments: command.severalPayments,
        oneTable:
          lines.every((line) => line.tableId === payment.tableId) &&
          (await paymentTablesOf(stx.tx, payment)).length === 1,
        bills: command.bills,
        lines: lines.map(({ pos, quantity, amountMinor }) => ({ pos, quantity, amountMinor })),
        heldByOthers: (others?.held ?? 0) > 0,
        ...(await openOrders(stx, payment.tableId, payment.sittingId)),
      })
      if (!decided.own) return waits(decided.because)
      await recordWholeBill(stx, payment.id, { outcome: 'done', answer: decided.bill })
      await move(stx, locked, 'isolated')
      return at(payment, 'isolated', true, { own: true })
    },
  })
}

// ---------------------------------------------------------------------------------------------
// The real table's write turn

export { UNDONE_REASONS }

/**
 * True once every captured card of a group payment has a whole refund that ended (`share_ended`,
 * D202, #1068): sent to the provider, or failed on its last try, which Tonight lists for a manager.
 * Only then do its lines go back. True where no card was captured. The refund rows are the
 * worker's job (`payment-refunds.ts`); the rule is `shareRefundsEnded`.
 */
export async function shareRefundsSent(stx: ServiceTx, id: string): Promise<boolean> {
  const cards = await stx.tx
    .select({
      id: paymentHolds.id,
      state: paymentHolds.state,
      capturedMinor: paymentHolds.capturedMinor,
      refundedMinor: paymentHolds.refundedMinor,
    })
    .from(paymentHolds)
    .where(eq(paymentHolds.paymentId, id))
  const tries = await stx.tx
    .select({
      holdId: paymentRefunds.holdId,
      ...refundResultColumns,
    })
    .from(paymentRefunds)
    .where(and(eq(paymentRefunds.paymentId, id), eq(paymentRefunds.origin, 'share_ended')))
  return shareRefundsEnded(cards, tries)
}

/** True while a payment waits for its route: no payment table yet, and no lines moved. */
const isQueuing = (payment: PaymentRow): boolean =>
  (payment.state === 'held' || payment.state === 'queued') && payment.paymentTableId === null

/** True while a payment's lines stand, or are to stand, on a payment table: nothing ended it. */
const onItsWay = (payment: PaymentRow): boolean =>
  payment.state === 'isolated' && !UNDONE_REASONS.includes(payment.reason ?? '')

/** True for a group payment that has a card still to charge: it cannot be closed for its amount. */
const uncovered = (payment: PaymentRow): boolean =>
  payment.sharedMinor !== null && payment.capturedMinor === null

/** True when any card of the group payment was captured (D202: its money was taken). */
export async function anyCardTaken(stx: ServiceTx, id: string): Promise<boolean> {
  const [card] = await stx.tx
    .select({ id: paymentHolds.id })
    .from(paymentHolds)
    .where(
      and(
        eq(paymentHolds.paymentId, id),
        eq(paymentHolds.state, 'captured'),
        gt(paymentHolds.capturedMinor, 0),
      ),
    )
    .limit(1)
  return card !== undefined
}

/** True when the payment's next POS write is moving lines back (an undo). */
function undoDue(payment: PaymentRow): boolean {
  return (
    (payment.state === 'isolated' && UNDONE_REASONS.includes(payment.reason ?? '')) ||
    (payment.state === 'unconfirmed' && payment.reason === 'no_receipt')
  )
}

/**
 * `payment.turn`: the worker takes the real table's write turn before it moves the payment's
 * lines (or moves them back), and releases it after. A send in flight holds it: `busy`. A whole
 * bill closed on the guests' own table (D221) is decided, checked, paid and closed in one turn,
 * renewed before each of these. A run that died leaves a turn that runs out, as any other.
 */
export function paymentTurn() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.turn'),
      paymentId,
      /** Null to take the turn; the fence of the take to release it. */
      release: z.int().nonnegative().nullable(),
      /**
       * The fence of a turn this run still holds, to hold it longer: a whole bill is checked, paid
       * and closed on the guests' own table in one turn (D221). Answers `renewed` or `lost`.
       */
      renew: z.int().nonnegative().nullable().default(null),
      /**
       * The table whose turn it is: one of the tables the payment's lines are on (#542: each table
       * of a linked group moves its own lines, under its own turn). Left out, the payment's table.
       */
      tableId: tableId.optional(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        leases: (found) => [turnLease(command.tableId ?? found.tableId)],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const turnTable = command.tableId ?? payment.tableId
      if (!(await paymentTablesOf(stx.tx, payment)).includes(turnTable)) {
        return refused(null, 'invalid_command')
      }
      const lease = turnLease(turnTable)
      if (command.release !== null) {
        const released = await releaseLease(stx, {
          ...lease,
          holder: payment.id,
          fence: command.release,
        })
        return at(payment, payment.state, released.released, { turn: 'released' })
      }
      if (command.renew !== null) {
        const renewed = await renewLease(stx, {
          ...lease,
          holder: payment.id,
          fence: command.renew,
          seconds: PAYMENT_TURN_SECONDS,
        })
        return at(payment, payment.state, false, { turn: renewed.renewed ? 'renewed' : 'lost' })
      }
      const { route } = await wholeBillRoute(stx, payment.id)
      const moving =
        (payment.state === 'queued' && payment.paymentTableId !== null) ||
        // Asking whether it may take the guests' own bill: nothing else may write meanwhile (D221).
        isQueuing(payment) ||
        // On the guests' own table the turn covers the check, the money and the close.
        (route === 'own' && (payment.state === 'isolated' || payment.state === 'checked')) ||
        // It left the guests' own table with money taken: its lines go to a payment table.
        (route === 'left' &&
          payment.paymentTableId !== null &&
          (payment.state === 'checked' || onItsWay(payment))) ||
        undoDue(payment)
      if (!moving) return refused(null, 'payment_moved_on', { state: payment.state })
      const held = locked.leases.get(leaseLedgerKey(lease))?.holder ?? null
      if (held === payment.id) {
        // The payment's own turn. Passed: a run that died holding it, and this run takes it again
        // with a new fence. Not passed: another run of this payment is still moving its lines (a
        // job retried while its first run went on), and this one waits.
        const state = await readLease(stx.tx, lease)
        if (state?.expired !== true) return at(payment, payment.state, false, { turn: 'busy' })
        await releaseLease(stx, { ...lease, holder: payment.id, fence: state.fence })
      } else if (held !== null) {
        // A send in flight, or one whose worker died: the sweep settles it first.
        return at(payment, payment.state, false, { turn: 'busy' })
      }
      const taken = await takeLease(stx, {
        ...lease,
        holder: payment.id,
        seconds: PAYMENT_TURN_SECONDS,
      })
      if (!taken.taken) return at(payment, payment.state, false, { turn: 'busy' })
      return at(payment, payment.state, false, { turn: 'taken', fence: taken.fence })
    },
  })
}

// ---------------------------------------------------------------------------------------------
// The move, the last check, the close, the capture, the undo

/** What a refusal of the move means for the guest (the template words each). */
function isolateRefusalReason(code: string | null): IsolateRefusalReason {
  if (code === 'line_refused' || code === 'bill_closed' || code === 'item_unavailable') {
    return 'bill_changed'
  }
  if (code === 'not_supported') return 'ask_waiter_to_split'
  // The payment table or the bill is another payment's: the queue's own answer.
  if (code === BUSY_ANSWER) return 'busy'
  return 'isolate_refused'
}

/**
 * `payment.isolated`: the POS moved the payment's lines onto its payment table (`moved`), or nothing
 * moved (`refused`: the payment is cancelled and its hold released). `refused` needs the POS's plain
 * no to every move sent, or a reading of every line on the guests' tables; any other stop is
 * `partly` (#1429): some tables' lines moved (#542), or nothing shows where the lines are. The undo
 * then takes back what is on the payment table, as after a failed check, before the hold is released.
 *
 * A POS that stayed busy (`busy`, #1521) ends the payment with what ended its wait (`busyEnding`).
 */
export function paymentIsolated() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.isolated'),
      paymentId,
      outcome: z.enum(['moved', 'refused', 'partly']),
      code: CodeSchema.nullable(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_CHECK_FAILED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (payment.state !== 'queued' || payment.paymentTableId === null) {
        return at(payment, payment.state, false)
      }
      if (command.outcome === 'moved') {
        const waited = await busyWait(stx, payment, 'isolateLines')
        await move(stx, locked, 'isolated', {}, waited)
        return at(payment, 'isolated', true, waited)
      }
      const busy =
        command.code === BUSY_ANSWER ? await busyEnding(stx, payment, 'isolateLines') : null
      if (command.outcome === 'partly') {
        // Never charged, or its account gone: the command that ends such a payment takes it back.
        if (busy !== null && (await neverCharged(stx, payment))) {
          await move(stx, locked, 'isolated')
          return at(payment, 'isolated', true)
        }
        if (busy?.reason === PAUSED_REASON) {
          await move(stx, locked, 'isolated', { reason: busy.reason }, busy.details)
          return at(payment, 'isolated', true, { ...busy.details, reason: busy.reason })
        }
        const why = command.code ?? 'isolate_refused'
        await move(stx, locked, 'isolated', { reason: 'check_failed' }, { ...busy?.details, why })
        if (command.code === 'payment_table_busy') {
          await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer')
        }
        return at(payment, 'isolated', true, { ...busy?.details, reason: 'check_failed', why })
      }
      await move(
        stx,
        locked,
        'cancelling',
        { reason: busy?.reason ?? isolateRefusalReason(command.code) },
        busy?.details,
      )
      // A waiter's bill took the payment table under a move: a manager is told what stopped.
      if (command.code === 'payment_table_busy') {
        await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer')
      }
      return at(payment, 'cancelling', true, busy?.details)
    },
  })
}

/** True where a stop or the venue's removal of Restro (D213) ends the payment by its own command. */
async function neverCharged(stx: ServiceTx, payment: PaymentRow): Promise<boolean> {
  if (await captureStopped(stx, payment.id)) return true
  const { providerKind, providerAccountRef: accountRef } = payment
  return accountRef !== null && (await accountRemoved(stx, { providerKind, accountRef }))
}

/** One line as a reading gives it. */
const ReadLineSchema = z.strictObject({ quantity: DecimalQuantitySchema, amountMinor: z.int() })

/** The key a line is matched by in the last check: its quantity and the POS's amount. */
const lineKey = (line: { readonly quantity: string; readonly amountMinor: number }) =>
  `${quantityKey(line.quantity)}:${line.amountMinor}`

/** The outcome of the last check: the lines found, or why it failed. */
export type LastCheck =
  | {
      readonly ok: true
      readonly foundMinor: number
      readonly voided: number
      /** Indexes into `confirmed` of the lines the isolated bill holds: those the POS closes. */
      readonly found: readonly number[]
    }
  | { readonly ok: false; readonly why: string }

/**
 * The last check (design §5.1 step 6), pure: the isolated bill must hold exactly the confirmed
 * lines with the POS's amounts, still open, unpaid, its total its lines. A confirmed line missing
 * from it counts as voided only when the fresh read of the real table holds neither that line nor
 * one like it, and only where the provider captures less than the hold.
 */
export function lastCheck(input: {
  readonly confirmed: readonly {
    readonly pos: string | null
    readonly quantity: string
    readonly amountMinor: number
  }[]
  readonly isolated: {
    /** The open bills on the payment table: one, the payment's own. */
    readonly bills: number
    readonly totalMinor: number
    readonly paidMinor: number
    readonly lines: readonly { readonly quantity: string; readonly amountMinor: number }[]
  } | null
  readonly real: readonly {
    readonly pos: string
    readonly quantity: string
    readonly amountMinor: number
  }[]
  readonly partialCapture: boolean
}): LastCheck {
  const bill = input.isolated
  if (bill === null || bill.lines.length === 0) return { ok: false, why: 'no_bill' }
  // Another bill on the payment table too (a waiter's): the close could not tell them apart.
  if (bill.bills > 1) return { ok: false, why: 'several_bills' }
  if (bill.paidMinor > 0) return { ok: false, why: 'part_paid' }
  if (signedSumMinor(bill.lines.map((line) => line.amountMinor)) !== bill.totalMinor) {
    return { ok: false, why: 'total_changed' }
  }
  const wanted = new Map<string, number>()
  for (const line of bill.lines) wanted.set(lineKey(line), (wanted.get(lineKey(line)) ?? 0) + 1)
  const missing: (typeof input.confirmed)[number][] = []
  const found: number[] = []
  for (const [index, line] of input.confirmed.entries()) {
    const key = lineKey(line)
    const left = wanted.get(key) ?? 0
    if (left > 0) {
      wanted.set(key, left - 1)
      found.push(index)
    } else {
      missing.push(line)
    }
  }
  // A line on the isolated bill that the guest didn't confirm (a sent order slipped in, a change).
  if ([...wanted.values()].some((left) => left > 0)) return { ok: false, why: 'extra_line' }
  // Signed, as at `pay.start`: a discount line is negative (rule 8).
  const foundMinor = sumSignedMinor(found.map((index) => input.confirmed[index]?.amountMinor ?? 0))
  // Nothing to capture: all that is left is a discount.
  if (foundMinor <= 0) return { ok: false, why: 'no_lines' }
  if (missing.length === 0) return { ok: true, foundMinor, voided: 0, found }
  const realRefs = new Set(input.real.map((line) => line.pos))
  const realKeys = new Set(input.real.map(lineKey))
  const voided = missing.every(
    (line) => line.pos !== null && !realRefs.has(line.pos) && !realKeys.has(lineKey(line)),
  )
  if (!voided) return { ok: false, why: 'line_missing' }
  if (!input.partialCapture) return { ok: false, why: 'partial_not_supported' }
  return { ok: true, foundMinor, voided: missing.length, found }
}

/** The check's outcome where the whole bill is exactly the payment's lines (`wholeBillNow`). */
function wholeCheck(confirmed: readonly { readonly amountMinor: number }[]): LastCheck {
  return {
    ok: true,
    foundMinor: sumSignedMinor(confirmed.map((line) => line.amountMinor)),
    voided: 0,
    found: confirmed.map((_, index) => index),
  }
}

/**
 * How often the last check asks for a hold the provider won't show before it gives up (RR-18): a
 * job's own tries (its first and `retryLimit` 5), about a minute. A provider that is only slow has
 * its answer by then, and the guest is not left waiting on one that has stopped answering.
 */
export const HOLD_READ_TRIES = 6

/** The check's failure for a hold that could not be read. */
export const HOLD_UNREADABLE = 'hold_unreadable'

/**
 * `payment.hold_unread`: the provider did not show a payment's hold at the last check (D125: lost
 * access; a read that says nothing about the hold). Logged under its own kind, which only Restro's
 * team sees, and answers how many times so far: the count is what bounds the tries. At
 * `HOLD_READ_TRIES` the worker sends the check with no hold (`failed`, a manager told). A read that
 * says nothing never settles a hold: `cancel` reads it again before any release.
 */
export function paymentHoldUnread() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.hold_unread'), paymentId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId)
      if (refusedLock(locked)) return locked
      const { payment } = locked
      await stx.log({
        kind: 'payment.hold_unread',
        paymentId: payment.id,
        tableId: payment.tableId,
        sittingId: payment.sittingId,
      })
      const [row] = await stx.tx
        .select({ tries: count() })
        .from(logEntries)
        .where(
          and(
            eq(logEntries.venueId, stx.venueId),
            eq(logEntries.paymentId, payment.id),
            eq(logEntries.kind, 'payment.hold_unread'),
          ),
        )
      return at(payment, payment.state, true, { tries: row?.tries ?? 0 })
    },
  })
}

/**
 * `payment.checked`: the worker's reading of the isolated bill and a fresh one of the real table.
 * `isolated` → `checked` (the amount lowered for voided lines), or stopped `check_failed` with a
 * staff alert, for the worker to move the lines back and release the hold.
 */
export function paymentChecked() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.checked'),
      paymentId,
      isolated: z
        .strictObject({
          bills: z.int().positive().max(100),
          totalMinor: z.int(),
          paidMinor: MinorSchema,
          lines: z.array(ReadLineSchema).max(500),
        })
        .nullable(),
      real: z.array(z.strictObject({ pos: PosRefSchema, ...ReadLineSchema.shape })).max(2000),
      /**
       * The guests' own table's open bills, read complete in the payment's turn: what a payment that
       * closes the whole bill there is checked against (D221). Null on a payment table.
       */
      wholeBill: WholeBillReadingsSchema.nullable().default(null),
      /** The provider captures less than the hold (`capabilities.partialCapture`). */
      partialCapture: z.boolean(),
      /**
       * What the provider holds now, read right before the close: zero for a hold that is no
       * longer `held` (cancelled or run out at the provider), null for one it would not show
       * `HOLD_READ_TRIES` times over. Below the amount, nothing closes.
       */
      heldMinor: MinorSchema.nullable(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_CHECK_FAILED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      // Again from `checked` while neither a capture nor a close was attempted: a run that died
      // between the check and the capture checks once more before it takes the money (D202).
      const again =
        payment.state === 'checked' &&
        payment.capturedMinor === null &&
        !(await captureAttempted(stx, payment.id)) &&
        !(await closeAttempted(stx, payment.id))
      if (!again && (payment.state !== 'isolated' || payment.reason !== null)) {
        return at(payment, payment.state, false)
      }
      const confirmed = await stx.tx
        .select({
          position: paymentLines.position,
          pos: paymentLines.posLineRef,
          quantity: paymentLines.quantity,
          amountMinor: paymentLines.posAmountMinor,
        })
        .from(paymentLines)
        .where(eq(paymentLines.paymentId, payment.id))
        .orderBy(paymentLines.position)
      const taken = await wholeBillRoute(stx, payment.id)
      // A check of one kind never settles the other: an older worker's, or a run that read too early.
      if ((taken.route === 'own') !== (command.wholeBill !== null)) {
        return refused(null, 'payment_changed')
      }
      if (taken.route === 'own' && command.wholeBill !== null) {
        const now = wholeBillNow(command.wholeBill, taken.bill, confirmed)
        if (now !== 'same' && (await anyCardTaken(stx, payment.id))) {
          // A card of several is charged already: the payment leaves with what it paid (D221).
          await leaveWholeBill(stx, locked)
          return at(payment, 'isolated', true, { left: true })
        }
        if (now !== 'same') {
          // Nothing moved and nothing was charged: the hold is let go and the guests see the bill
          // as it is now (D221). Nothing for staff to sort out.
          await move(stx, locked, 'cancelling', { reason: 'bill_changed' }, { bill: now })
          return at(payment, 'cancelling', true, { reason: 'bill_changed' })
        }
      }
      const check: LastCheck =
        taken.route === 'own'
          ? wholeCheck(confirmed)
          : lastCheck({
              confirmed,
              isolated: command.isolated,
              real: command.real,
              partialCapture: command.partialCapture,
            })
      const failed = async (why: string) => {
        await move(stx, locked, 'isolated', { reason: 'check_failed' }, { why })
        await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer')
        return at(payment, 'isolated', true, { reason: 'check_failed', why })
      }
      if (!check.ok) return failed(check.why)
      // The advance comes off the lines the POS closes (D181): lines voided below it leave the
      // discount nothing to come off, and the close would not match the receipt.
      if (check.foundMinor < payment.advanceMinor) return failed('advance_not_covered')
      const amountMinor = addMinor(
        subtractMinor(check.foundMinor, payment.advanceMinor),
        payment.tipMinor,
      )
      // A hold nobody can read: the bill must not close, and nothing here says what became of it.
      if (command.heldMinor === null) return failed(HOLD_UNREADABLE)
      // A hold that no longer covers the amount: the bill must not close (no receipt, no capture).
      if (command.heldMinor < amountMinor) return failed('hold_lost')
      // What the POS will close, line by line (#197): a voided line is not paid, so it is never
      // shown as paid; the lines closed plus the tip are what is captured.
      await markClosed(
        stx,
        payment.id,
        new Map(
          check.found.flatMap((index) => {
            const line = confirmed[index]
            return line === undefined
              ? []
              : [
                  [
                    line.position,
                    { quantity: line.quantity, amountMinor: line.amountMinor },
                  ] as const,
                ]
          }),
        ),
      )
      const lowered = amountMinor !== payment.amountMinor
      // A group payment's holds sum to its amount, each guest's part fixed (#543): a lower bill
      // has no one's part to lower, so it does not close; the holds are let go with the route.
      if (lowered && payment.sharedMinor !== null) return failed('bill_changed')
      if (again && !lowered) return at(payment, 'checked', false, { amountMinor })
      await move(
        stx,
        locked,
        'checked',
        lowered ? { amountMinor } : {},
        lowered ? { heldMinor: payment.amountMinor, amountMinor, voided: check.voided } : undefined,
      )
      return at(payment, 'checked', true, { amountMinor })
    },
  })
}

/**
 * The payment leaves the guests' own table: money is taken, and the bill is not the one that was
 * paid, or one card of several is short (`short`: why), so nothing closed (D221). The one place this
 * is decided. Its lines go to a payment table and are closed there alone; what changed stays with the
 * guests.
 * - All the money taken: the state stays, only a close is left to do.
 * - A card of several still to charge: it is `isolated` again, as any group payment whose lines are on
 *   a payment table, where the last check, the cards left and the close follow. It waits for that
 *   table for as long as a share gathers (`claimAfterMoney`), and a short one takes the guest's new
 *   card meanwhile.
 * Returns the payment's state.
 */
export async function leaveWholeBill(
  stx: ServiceTx,
  locked: Locked,
  short: string | null = null,
): Promise<'checked' | 'isolated'> {
  const { payment } = locked
  const answer = short === null ? WHOLE_BILL_CHANGED : WHOLE_BILL_SHORT
  await recordWholeBill(stx, payment.id, { outcome: 'refused', answer })
  const now = (await stx.dbNow()).getTime()
  if (!uncovered(payment)) {
    const queueEndsAt = new Date(now + PAYMENT_QUEUE_MS)
    await move(stx, locked, 'checked', { queueEndsAt }, { [LEFT_OWN_TABLE_DETAIL]: true })
    return 'checked'
  }
  const endsAt = new Date(now + SHARE_GATHERING_MS)
  await move(
    stx,
    locked,
    'isolated',
    {
      reason: short === null ? null : WHOLE_BILL_SHORT,
      queueEndsAt: endsAt,
      // One already short keeps its clock.
      ...(short === null || payment.reason === WHOLE_BILL_SHORT ? {} : { gatheringEndsAt: endsAt }),
    },
    { [LEFT_OWN_TABLE_DETAIL]: true, why: short ?? WHOLE_BILL_CHANGED },
  )
  return 'isolated'
}

/** A close nothing proves: nothing is undone or charged again, and a manager is asked. */
async function unproven(
  stx: ServiceTx,
  locked: Locked,
  reason: 'close_unknown' | 'close_refused',
  details: Readonly<Record<string, string | number | null>>,
): Promise<void> {
  await move(stx, locked, 'unconfirmed', { reason }, details)
  // Asked again where an earlier question was answered: a pay-first sent order's entry (#113).
  // The money taken before the close (D202): the question is "Paid by card, not closed on the
  // till", and it is never refunded on its own.
  await raise(
    stx,
    locked,
    PAYMENT_UNCONFIRMED_KIND,
    'money.follow_up',
    {
      ...(locked.payment.capturedMinor === null ? {} : { question: PAID_NOT_CLOSED }),
      // Where the bill to close is: the guests' own table, or a payment table (D221, #1510).
      ...((await onOwnTable(stx, locked.payment)) ? { [OWN_TABLE_DETAIL]: true } : {}),
    },
    true,
  )
}

/**
 * `payment.closed`: the close's outcome. Proof of the close (`done`, or the POS's "already done")
 * → `closed`, with the receipt's numbers. Anything else, once the close was attempted, is
 * `unconfirmed`: never undone or released until a manager or owner answers.
 *
 * The POS's answer to the close (`step`) is recorded with it, in the same transaction (#112): a
 * worker that dies after the answer never leaves a proven close without its state, nor its
 * receipt number behind. The answer is kept whatever the payment's state.
 */
export function paymentClosed() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.closed'),
      paymentId,
      outcome: z.enum(['done', 'refused', 'unknown']),
      code: CodeSchema.nullable(),
      receiptNumber: z.string().min(1).max(64).nullable(),
      fiscalMemoryNumber: z.string().min(1).max(64).nullable(),
      step: z
        .strictObject({
          outcome: z.enum(['done', 'refused']),
          answer: CodeSchema.nullable(),
          idempotencyKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/),
        })
        .nullable()
        .default(null),
      /**
       * The prepayment discount the closed bill shows, read back after a proven close (D181,
       * `ClosedBill.advanceMinor`): 0 for none, null where it could not be read. Where the payment
       * took an advance off and this is not exactly it, the owners are told.
       */
      advanceMinor: MinorSchema.nullable().default(null),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_UNCONFIRMED_KIND, PREPAYMENT_DEDUCTION_UNPROVEN_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (command.step !== null) {
        await stx.tx.insert(paymentSteps).values({
          tenantId: stx.tenantId,
          venueId: stx.venueId,
          paymentId: payment.id,
          step: 'payAndClose',
          outcome: command.step.outcome,
          answer: command.step.answer,
          idempotencyKey: command.step.idempotencyKey,
          lines: null,
          ...stx.provenance,
        })
      }
      if (payment.state !== 'checked') return at(payment, payment.state, false)
      if (command.outcome === 'done') {
        // The guest's email is erased with the close (the database's trigger would too, #186).
        await move(stx, locked, 'closed', {
          receiptNumber: command.receiptNumber,
          fiscalMemoryNumber: command.fiscalMemoryNumber,
          receiptEmail: null,
        })
        // The closed bill must carry the discount for exactly the advance (D181). It closed and is
        // captured as held either way; a bill that does not prove it is the owners' to check.
        if (payment.advanceMinor > 0 && command.advanceMinor !== payment.advanceMinor) {
          await raise(stx, locked, PREPAYMENT_DEDUCTION_UNPROVEN_KIND, 'money.follow_up', {
            ...(payment.advanceReservationId === null
              ? {}
              : { reservationId: payment.advanceReservationId }),
          })
        }
        return at(payment, 'closed', true)
      }
      if (command.outcome === 'refused' && command.code === WHOLE_BILL_CHANGED) {
        const { route } = await wholeBillRoute(stx, payment.id)
        if (route === 'own' && uncovered(payment) && !(await anyCardTaken(stx, payment.id))) {
          // No card of several is charged: nothing was taken and nothing moved, as in the last check.
          await move(stx, locked, 'cancelling', { reason: 'bill_changed' })
          return at(payment, 'cancelling', true, { reason: 'bill_changed' })
        }
        if (route === 'own') {
          return at(payment, await leaveWholeBill(stx, locked), true, { left: true })
        }
      }
      await unproven(
        stx,
        locked,
        command.outcome === 'unknown' ? 'close_unknown' : 'close_refused',
        { code: command.code },
      )
      return at(payment, 'unconfirmed', true)
    },
  })
}

/**
 * `payment.captured`: the capture's outcome (D202: the money is taken before the close).
 * - From `checked` (the last check passed, nothing taken yet, no close attempted): captured, the
 *   payment stays `checked` with what was taken, for the close. Refused for good, nothing was
 *   charged and no receipt printed: an on-bill payment's lines go back to the real table, undone as
 *   after a failed check (`isolated`, `capture_refused`, or `access_refused` where the provider refused
 *   Restro's access and not the card; why, the provider's code); a pay-first sent order is on
 *   the payment table already, so it is `capture_failed` and the owners are told. While an earlier
 *   capture has no answer the refusal is not taken (`capture_unanswered`, #1290): that one could
 *   still take the money, until a recorded step shows the hold gone or let go.
 * - From `closed` with the money already taken: the close is proven, and the payment is
 *   `captured`, with the receipt to bring unless the guest's electronic one went out (#200).
 * - A payment closed under D127's earlier order (close, then capture), still `closed` or answered
 *   "Receipt printed" with nothing taken: captured as before; refused, `capture_failed`.
 */
export function paymentCaptured() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.captured'),
      paymentId,
      outcome: z.enum(['captured', 'refused']),
      capturedMinor: MinorSchema.nullable(),
      code: CodeSchema.nullable(),
      // #186 sets it when the guest's electronic receipt was sent: no paper receipt is then
      // brought (#200). Until the worker passes it, every capture raises "Bring the receipt".
      electronicReceipt: z.boolean().default(false),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_CAPTURE_FAILED_KIND, PAYMENT_CHECK_FAILED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const captured = command.capturedMinor
      // The close proven after the money was taken: the payment is done. A group payment's too,
      // whose holds were each taken (`share.hold_captured`); it sends no emailed receipt (2.19).
      if (payment.state === 'closed' && payment.capturedMinor !== null) {
        if (command.outcome !== 'captured' || captured !== payment.capturedMinor) {
          return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
        }
        // A group payment reads as paid only once no guest's card is held for nothing: a hold let
        // go before the cover is released first (the worker's `releaseLetGo`).
        if (payment.sharedMinor !== null) {
          const holds = await stx.tx
            .select({ state: paymentHolds.state })
            .from(paymentHolds)
            .where(eq(paymentHolds.paymentId, payment.id))
          if (holds.some((hold) => !isFinalHold(hold.state))) {
            return at(payment, payment.state, false, { waiting: 'holds' })
          }
        }
        const toBring = payment.sharedMinor !== null || !command.electronicReceipt
        await move(
          stx,
          locked,
          'captured',
          toBring ? { receiptToBringAt: await stx.dbNow() } : {},
          toBring ? { receiptToBring: true } : undefined,
        )
        return at(payment, 'captured', true)
      }
      // A group payment is captured hold by hold (`share.hold_captured`, #543).
      if (payment.sharedMinor !== null) return refused(null, 'group_payment')
      const fits =
        captured !== null && payment.amountMinor !== null && captured <= payment.amountMinor
      // D202: the money is taken from `checked`, before any close.
      if (
        payment.state === 'checked' &&
        payment.capturedMinor === null &&
        !(await closeAttempted(stx, payment.id))
      ) {
        if (command.outcome === 'captured') {
          if (captured === null || !fits) {
            return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
          }
          await move(
            stx,
            locked,
            'checked',
            { capturedMinor: captured },
            { capturedMinor: captured },
          )
          return at(payment, 'checked', true, { capturedMinor: captured })
        }
        // Never called uncharged while an attempt may still take the money (#1290).
        if (await anyCaptureUnanswered(stx, payment)) return refused(null, 'capture_unanswered')
        const why = command.code ?? 'capture_refused'
        if (payment.kind === 'on_bill') {
          // Nothing charged, no receipt: the lines go back and the hold is let go (`undoStep`). Its
          // own reason: the card was refused, the bill did not change. Staff's alert is the one for
          // every stop before the close (a changed bill, a busy payment table, a refused card). A
          // refused access blames no card: the alert says that the provider refused Restro. It
          // stands beside the one about the venue's pause, which other people get (#1290).
          const reason = isAccountRefusal(why) ? ACCESS_REFUSED_REASON : 'capture_refused'
          await move(stx, locked, 'isolated', { reason }, { why })
          const said: Record<string, string> =
            reason === ACCESS_REFUSED_REASON ? { reason, providerKind: payment.providerKind } : {}
          await raise(stx, locked, PAYMENT_CHECK_FAILED_KIND, 'alerts.answer', said)
          return at(payment, 'isolated', true, { reason, why })
        }
        await move(stx, locked, 'capture_failed', { reason: providerCode(why) })
        // The order's bill is still open on the POS, and the alert's own words say it is closed.
        await raise(stx, locked, PAYMENT_CAPTURE_FAILED_KIND, 'money.follow_up', {
          billClosed: false,
        })
        return at(payment, 'capture_failed', true)
      }
      // D127's earlier order: a bill closed before its capture (a payment in flight at the change).
      if (!billClosedUntaken(payment)) return at(payment, payment.state, false)
      if (command.outcome === 'captured') {
        if (captured === null || !fits) {
          return refused(null, 'payment_mismatch', { reason: 'captured_amount' })
        }
        // A paper receipt is to be brought on every capture unless an electronic one was sent
        // (#200; D122, D127 4.4): the waiter matches it by table and payment number, and the row
        // shows the POS's receipt number when the close gave one.
        const toBring = !command.electronicReceipt
        await move(
          stx,
          locked,
          'captured',
          { capturedMinor: captured, ...(toBring ? { receiptToBringAt: await stx.dbNow() } : {}) },
          toBring ? { receiptToBring: true } : undefined,
        )
        return at(payment, 'captured', true)
      }
      await move(stx, locked, 'capture_failed', {
        reason: providerCode(command.code ?? 'capture_refused'),
      })
      await raise(stx, locked, PAYMENT_CAPTURE_FAILED_KIND, 'money.follow_up')
      return at(payment, 'capture_failed', true)
    },
  })
}

/**
 * `payment.undone`: the lines are back on the real table (`returned`: the POS said so to a move back,
 * or a reading shows them there), or the POS would not move them or nothing shows them back
 * (`stranded`, staff are told; #1429). Either way the payment is cancelled and its hold released;
 * stranded lines settle it `stranded`. Never after a close was attempted, unless a manager or owner
 * answered "No receipt" and the lines are proven back on the real table: stranded, or not proven
 * (`not_back`: the payment table read empty, the bill closed), the close may have landed after
 * all (C52), so the hold stays and the payment is `unconfirmed` again for a manager (#153).
 */
export function paymentUndone() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.undone'),
      paymentId,
      outcome: z.enum(['returned', 'stranded', 'not_back']),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_STRANDED_KIND, PAYMENT_LINES_NOT_BACK_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (!undoDue(payment)) return at(payment, payment.state, false)
      // Money taken is never undone (D202): its bill closes, or a manager refunds it.
      if (payment.capturedMinor !== null) return refused(null, 'payment_captured')
      // A group payment's captured cards are refunded whole before its lines go back (D202,
      // #1068): never while a card's refund is still being tried.
      if (payment.sharedMinor !== null && !(await shareRefundsSent(stx, payment.id))) {
        return refused(null, 'share_refunds_pending')
      }
      if (payment.reason !== 'no_receipt' && (await closeAttempted(stx, payment.id))) {
        return refused(null, 'close_attempted')
      }
      if (payment.reason === 'no_receipt' && command.outcome !== 'returned') {
        await move(
          stx,
          locked,
          'unconfirmed',
          { reason: 'lines_not_back' },
          { outcome: command.outcome },
        )
        await raise(stx, locked, PAYMENT_LINES_NOT_BACK_KIND, 'money.follow_up')
        return at(payment, 'unconfirmed', true, { reason: 'lines_not_back' })
      }
      // Asks the manager again, so it is an answer after "No receipt" alone: elsewhere lines not seen
      // back are `stranded`.
      if (command.outcome === 'not_back') return refused(null, 'payment_mismatch')
      if (command.outcome === 'returned') {
        await move(stx, locked, 'cancelling')
        return at(payment, 'cancelling', true)
      }
      await move(stx, locked, 'cancelling', { reason: 'stranded' })
      await raise(stx, locked, PAYMENT_STRANDED_KIND, 'alerts.answer')
      return at(payment, 'cancelling', true)
    },
  })
}

// ---------------------------------------------------------------------------------------------
// The staff's answer

/**
 * `payment.answer`: a manager or owner answers an unconfirmed close after checking the till:
 * "Receipt printed" (the worker captures) or "No receipt" (the worker moves the lines back and
 * releases the hold). Closes the unconfirmed alert. A second, different answer is refused.
 * Asked again because the items were not back after "No receipt" (`lines_not_back`, #153):
 * "Receipt printed" captures; "No receipt" releases the hold and settles the payment `stranded`
 * with no move back tried, since the manager saw the items missing.
 * "Paid twice" (`paid_twice`, D221), only for a payment that stayed on the guests' own table: the
 * bill was paid another way too. It moves no money and changes no state; a refund follows by hand.
 *
 * The answer names the question it answers (`answering`), so a late tap on the first question (a
 * second manager, a retry, an old push) is never taken for the second: once the second is asked,
 * the same first answer changes nothing and another is refused; the second before it is asked is
 * refused.
 */
export function paymentAnswer() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.answer'),
      paymentId,
      answering: z.enum(PAYMENT_QUESTIONS),
      answer: z.enum(PAYMENT_ANSWERS),
    }),
    origins: ['staff'],
    permission: 'money.follow_up',
    asks: 'payments.answer',
    idempotency: 'by_nature',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [
          PAYMENT_UNCONFIRMED_KIND,
          PAYMENT_LINES_NOT_BACK_KIND,
          PAYMENT_STRANDED_KIND,
          PAYMENT_REFUNDED_KIND,
        ],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      // The question open now: the second once its alert was raised, done or not.
      const asked = locked.alerts.has(PAYMENT_LINES_NOT_BACK_KIND) ? 'lines_not_back' : 'close'
      if (command.answering !== asked) {
        if (command.answering === 'lines_not_back') {
          return refused(null, 'payment_not_asked', { asked })
        }
        // The close was answered "No receipt": that is the only way to the second question.
        if (command.answer === 'no_receipt') return at(payment, payment.state, false)
        return refused(null, 'payment_answered', { answer: 'no_receipt' })
      }
      // The money was taken before the close (D202): "Paid by card, not closed on the till".
      if (payment.capturedMinor !== null) return answerTaken(stx, locked, command)
      // These make sense only once the money was taken.
      if (command.answer === 'close_on_till' || command.answer === PAID_TWICE) {
        return refused(null, 'payment_answer_not_asked', { reason: payment.reason })
      }
      if (payment.state !== 'unconfirmed') {
        // Stranded after a close was attempted: a second "No receipt" settled it (it is the only
        // way there). The same answer again changes nothing; a different one is refused.
        if (payment.reason === 'stranded' && (await closeAttempted(stx, payment.id))) {
          if (command.answer === 'no_receipt') return at(payment, payment.state, false)
          return refused(null, 'payment_answered', { answer: 'no_receipt' })
        }
        // A pay-first sent order moved on by this same answer (a second tap, a second manager): the
        // same answer again changes nothing.
        if (
          payment.kind === 'pay_first' &&
          ENTRY_ANSWERS.includes(command.answer) &&
          (await lastAnswer(stx, payment.id)) === command.answer
        ) {
          return at(payment, payment.state, false)
        }
        return refused(null, 'payment_not_unconfirmed', { state: payment.state })
      }
      if (payment.reason === command.answer) return at(payment, payment.state, false)
      if (!(UNCONFIRMED_REASONS as readonly (string | null)[]).includes(payment.reason)) {
        return refused(null, 'payment_answered', { answer: payment.reason })
      }
      // A pay-first sent order before any close is answered on the till (#113); a close, by its
      // receipt. "Receipt printed" needs a close that was attempted: none, no bill was closed.
      const entry = payment.kind === 'pay_first' && ENTRY_REASONS.includes(payment.reason)
      if (entry !== ENTRY_ANSWERS.includes(command.answer)) {
        return refused(null, 'payment_answer_not_asked', { reason: payment.reason })
      }
      if (command.answer === 'receipt_printed' && !(await closeAttempted(stx, payment.id))) {
        return refused(null, 'payment_answer_not_asked', { reason: payment.reason })
      }
      let state = payment.state
      if (command.answer === 'on_till') {
        // The sent order is on the payment table: checked again, then closed and captured as usual.
        state = 'entered'
        await move(stx, locked, state, { reason: null })
        await settlePayFirstSentOrder(stx, payment, command.answer)
      } else if (command.answer === 'not_on_till') {
        // Not on the till (never landed, or staff took it off): the hold is released.
        state = 'cancelling'
        await move(stx, locked, state, { reason: 'not_on_till' })
        await settlePayFirstSentOrder(stx, payment, command.answer)
      } else if (payment.kind === 'pay_first') {
        // A pay-first sent order has no real table to go back to (#113): "No receipt" releases the
        // hold, and staff deal with the sent order on the payment table; "Receipt printed" captures.
        if (command.answer === 'no_receipt') {
          state = 'cancelling'
          await move(stx, locked, state, { reason: 'no_receipt' })
        } else {
          await stx.tx
            .update(payments)
            .set({ reason: command.answer, ...stx.provenance, updatedAt: sql`now()` })
            .where(eq(payments.id, payment.id))
        }
        await settlePayFirstSentOrder(stx, payment, command.answer)
      } else if (payment.reason === 'lines_not_back' && command.answer === 'no_receipt') {
        // The manager checked the till again with the items missing: released, the lines stranded.
        state = 'cancelling'
        await move(stx, locked, state, { reason: 'stranded' })
        await raise(stx, locked, PAYMENT_STRANDED_KIND, 'alerts.answer')
      } else {
        await stx.tx
          .update(payments)
          .set({ reason: command.answer, ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(payments.id, payment.id))
      }
      await recordAnswer(stx, locked, command)
      return at(payment, state, true, { answer: command.answer })
    },
  })
}

/** A manager's answer as `payment.answer` takes it. */
interface Answer {
  readonly answering: (typeof PAYMENT_QUESTIONS)[number]
  readonly answer: (typeof PAYMENT_ANSWERS)[number]
}

/** Closes the payment's open questions with the answer, and logs it (`payment.answered`). */
async function recordAnswer(stx: ServiceTx, locked: Locked, command: Answer): Promise<void> {
  const { payment } = locked
  await closeAlertRows(
    stx,
    [PAYMENT_UNCONFIRMED_KIND, PAYMENT_LINES_NOT_BACK_KIND].flatMap(
      (kind) => locked.alerts.get(kind) ?? [],
    ),
  )
  await logAnswer(stx, payment, command)
}

/** `payment.answered`: what a manager answered, and to which question. */
async function logAnswer(
  stx: ServiceTx,
  payment: Locked['payment'],
  command: Answer,
): Promise<void> {
  await stx.log({
    kind: 'payment.answered',
    paymentId: payment.id,
    tableId: payment.tableId,
    sittingId: payment.sittingId,
    fromState: payment.reason ?? undefined,
    toState: command.answer,
    reason: command.answer,
    details: { answering: command.answering },
  })
}

/**
 * The answer to "Paid by card, not closed on the till" (D202): the money was taken and the close is
 * not proven. "Receipt printed" (the till closed it) and "I'll close it on the till" both end it
 * `captured`, the reason the answer, with the paper receipt to bring; nothing is released, since no
 * hold is left. Never refunded here: a refund is a manager's own choice (D148). The same answer
 * again changes nothing; another is refused.
 */
async function answerTaken(
  stx: ServiceTx,
  locked: Locked,
  command: Answer,
): Promise<ServiceResult> {
  const { payment } = locked
  if (payment.state === 'captured') {
    if (payment.reason === command.answer) return at(payment, payment.state, false)
    if (payment.reason !== null && CLOSE_ANSWERS_TAKEN.includes(payment.reason)) {
      return refused(null, 'payment_answered', { answer: payment.reason })
    }
    return refused(null, 'payment_not_unconfirmed', { state: payment.state })
  }
  if (payment.state !== 'unconfirmed') {
    return refused(null, 'payment_not_unconfirmed', { state: payment.state })
  }
  // Said once, for good: the card is being refunded (D221).
  if (paidTwice(payment)) {
    return command.answer === PAID_TWICE
      ? at(payment, payment.state, false)
      : refused(null, 'payment_answered', { answer: PAID_TWICE })
  }
  if (
    command.answering !== 'close' ||
    ![...CLOSE_ANSWERS_TAKEN, PAID_TWICE].includes(command.answer) ||
    (payment.reason !== 'close_unknown' && payment.reason !== 'close_refused')
  ) {
    return refused(null, 'payment_answer_not_asked', { reason: payment.reason })
  }
  if (command.answer === PAID_TWICE) return answerPaidTwice(stx, locked, command)
  await move(
    stx,
    locked,
    'captured',
    { reason: command.answer, receiptToBringAt: await stx.dbNow() },
    { receiptToBring: true },
  )
  await recordAnswer(stx, locked, command)
  return at(payment, 'captured', true, { answer: command.answer })
}

/**
 * "Paid twice" (D221, #1465): the bill on the guests' own table was paid another way too, so the
 * receipt is the other payment's. Only for a bill that stayed there with its whole amount charged:
 * elsewhere the lines are on a payment table, where nobody pays a second time. Moves no money and
 * asks nobody for anything but the refund: the payment stays `unconfirmed`, no receipt is to bring,
 * and a storno asked for an earlier refund of it is asked no more. Its alert stays open, told to
 * nobody again, until the card is refunded in full (`payment.observe`): the row on Tonight is the
 * reminder.
 */
async function answerPaidTwice(
  stx: ServiceTx,
  locked: Locked,
  command: Answer,
): Promise<ServiceResult> {
  const { payment } = locked
  const told = locked.alerts.get(PAYMENT_UNCONFIRMED_KIND)
  const [alert] =
    told === undefined
      ? []
      : await stx.tx.select({ details: alerts.details }).from(alerts).where(eq(alerts.id, told.id))
  const details = alert?.details ?? {}
  const collect = details.toCollectMinor
  if (
    told === undefined ||
    details[OWN_TABLE_DETAIL] !== true ||
    (typeof collect === 'number' && collect > 0)
  ) {
    return refused(null, 'payment_answer_not_asked', { reason: payment.reason })
  }
  await stx.tx
    .update(payments)
    .set({ reason: PAID_TWICE, ...stx.provenance, updatedAt: sql`now()` })
    .where(eq(payments.id, payment.id))
  await stx.tx
    .update(alerts)
    .set({
      details: {
        ...details,
        [PAID_TWICE_DETAIL]: true,
        quietFor: ['push', 'venueTelegram', 'team'],
      },
      nextRepeatAt: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(alerts.id, told.id))
  if (refundedInFull(payment)) await closeAlertRows(stx, [told])
  await closeAlertRows(stx, await openAlertsOf(stx, payment.id, PAYMENT_REFUNDED_KIND))
  await logAnswer(stx, payment, command)
  return at(payment, 'unconfirmed', true, { answer: command.answer })
}

/** The last answer a manager gave about a payment, as the Log keeps it; null when none. */
async function lastAnswer(stx: ServiceTx, id: string): Promise<string | null> {
  const [last] = await stx.tx
    .select({ reason: logEntries.reason })
    .from(logEntries)
    .where(and(eq(logEntries.paymentId, id), eq(logEntries.kind, 'payment.answered')))
    .orderBy(desc(logEntries.seq))
    .limit(1)
  return last?.reason ?? null
}

// ---------------------------------------------------------------------------------------------
// Recovery (#112)

/** The code an alert was raised with; its row is locked with the payment's (`lockRoute`). */
async function alertCode(stx: ServiceTx, id: string): Promise<unknown> {
  const [row] = await stx.tx
    .select({ details: alerts.details })
    .from(alerts)
    .where(eq(alerts.id, id))
  return row?.details.code
}

/**
 * `payment.release_refused`: the provider refused to release a cancelled payment. It stays
 * `cancelling`, and the owners and Restro's team are told once. A hold that stood is read back by the
 * worker until the provider drops it (`payment.expired`); a card form still open is cancelled again
 * until that lands (`payment.settle`, #1215). Either end closes the alert.
 *
 * `already_captured` says the card was charged after all, by hand at the provider, and Restro sends
 * no refund for it. So an open `payment_check_failed` of the payment, which says that no card was
 * charged and the guests can pay again, closes as this one stands (#1516). One told before for
 * another reason says that the card was not charged, so a new one takes its place. Any other code
 * leaves the alert told before as it is.
 */
export function paymentReleaseRefused() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.release_refused'),
      paymentId,
      code: CodeSchema,
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_RELEASE_REFUSED_KIND, PAYMENT_CHECK_FAILED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (payment.state !== 'cancelling') return at(payment, payment.state, false)
      const told = locked.alerts.get(PAYMENT_RELEASE_REFUSED_KIND)
      const stopped = locked.alerts.get(PAYMENT_CHECK_FAILED_KIND)
      // Never where the alert about the release is done already: then neither would be open.
      const stands = told === undefined || told.doneAt === null
      const charged = command.code === 'already_captured' && stands
      const closes = charged && stopped?.doneAt === null
      if (closes) await closePaymentAlert(stx, stopped.id)
      const replaces =
        charged && told !== undefined && (await alertCode(stx, told.id)) !== command.code
      if (told !== undefined && !replaces) return at(payment, payment.state, closes)
      // The refusal's code picks the words: `already_captured` means the card was charged.
      const more = { code: command.code }
      await raiseInstead(stx, locked, PAYMENT_RELEASE_REFUSED_KIND, 'money.follow_up', more)
      // One in place of another is in the Log with its code already (`alert.raised`).
      if (!replaces) await logPayment(stx, payment, payment.state, 'release_refused', more)
      return at(payment, payment.state, true)
    },
  })
}

/** The open questions an expiry closes: the unconfirmed close and the items not back (#155). */
const QUESTION_KINDS = [PAYMENT_UNCONFIRMED_KIND, PAYMENT_LINES_NOT_BACK_KIND] as const

/**
 * `payment.expired`: the provider shows the payment's hold gone (it ran out, or the provider
 * dropped it) while Restro still counted on it (design §5.3, #112). Settles it `released` with
 * reason `expired`, kept for the end of the night's list:
 * - `held`, or `queued` with no payment table yet: nothing moved on the POS;
 * - `cancelling`: a release the provider refused, now over (its alert closes);
 * - `unconfirmed`, waiting for an answer: its open question closes too, both kinds, and the Log
 *   says so; the owners and Restro's team are told (`payment_hold_expired`), since the bill may be
 *   closed in the till with nothing charged. Answered, the route goes on (a capture of an expired
 *   hold fails and tells the owners).
 * A pay-first payment that never reached the till also ends its sent order (`endPayFirstBeforePos`).
 * Anything else changes nothing: once the lines moved, the route runs to its end.
 */
export function paymentExpired() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.expired'),
      paymentId,
      /** The provider's status that shows the hold gone. */
      status: z.enum(['released', 'failed']),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [...QUESTION_KINDS, PAYMENT_RELEASE_REFUSED_KIND, PAYMENT_HOLD_EXPIRED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const waiting =
        (payment.state === 'held' || payment.state === 'queued') && payment.paymentTableId === null
      // A payment whose money was taken holds nothing to run out (D202): never settled here.
      const asking =
        payment.state === 'unconfirmed' &&
        payment.capturedMinor === null &&
        (UNCONFIRMED_REASONS as readonly (string | null)[]).includes(payment.reason)
      const cancelling = payment.state === 'cancelling'
      // A group payment's hold gone is `share.hold_gone` (#543): the other guests' cards still hold.
      if (payment.sharedMinor !== null) return refused(null, 'group_payment')
      if (!waiting && !asking && !cancelling) return at(payment, payment.state, false)
      if (
        cancelling &&
        payment.reason !== 'no_receipt' &&
        payment.reason !== 'stranded' &&
        (await closeAttempted(stx, payment.id))
      ) {
        return refused(null, 'close_attempted')
      }
      // A pay-first sent order that may be on the till ends only by a manager's answer, as in
      // `payment.settle`: refused, the worker's next cancel asks for it.
      if (
        payment.kind === 'pay_first' &&
        !asking &&
        payment.reason !== 'no_receipt' &&
        payment.reason !== 'not_on_till' &&
        (await enterAttempted(stx, payment.id))
      ) {
        return refused(null, 'enter_attempted')
      }
      // Stranded lines stay stranded: staff were told to move them back.
      const state = cancelling && payment.reason === 'stranded' ? 'stranded' : 'released'
      const reason = state === 'stranded' ? 'stranded' : 'expired'
      const closing: readonly string[] = cancelling
        ? [PAYMENT_RELEASE_REFUSED_KIND]
        : asking
          ? QUESTION_KINDS
          : []
      const closed: string[] = []
      for (const kind of closing) {
        const alert = locked.alerts.get(kind)
        if (alert === undefined || alert.doneAt !== null) continue
        await closePaymentAlert(stx, alert.id)
        closed.push(kind)
      }
      // Nobody answered before the hold ran out: the owners sort the bill out in the till.
      if (asking) await raise(stx, locked, PAYMENT_HOLD_EXPIRED_KIND, 'money.follow_up')
      // An unconfirmed payment was settled already: its 18 months start again from the release.
      const settled = payment.settledAt !== null
      await move(
        stx,
        locked,
        state,
        {
          reason,
          formValues: null,
          ...(settled ? { retainUntil: recordRetainUntil(await stx.dbNow()) } : {}),
        },
        {
          status: command.status,
          ...(closed.length === 0 ? {} : { questionClosed: closed.join(',') }),
        },
      )
      // A pay-first sent order that never reached the till ends as on any other release (#1245): not
      // sent, its lines the guests' again. Left waiting, it would keep the night from closing.
      if (payment.kind === 'pay_first' && !asking) await endPayFirstBeforePos(stx, payment, reason)
      return at(payment, state, true, { closed: closed.join(',') })
    },
  })
}

/**
 * `payment.stuck`: the recovery tried a payment again and it still stays where it was past its
 * bound (#112). Restro's team is told once; the payment itself is not changed (the recovery keeps
 * trying it). Any state a run can be left in counts; a final one, or one that waits for the guest or
 * for a free payment table, does not.
 *
 * `unreadForm` (#1294) is the check's: it could not read the guest's card form, or record what it
 * read. Then that alone is judged, never the states above, which are the recovery's to time: the
 * form is over by the stuck bound, and the payment is not a group's, which ends with its gathering.
 */
export function paymentStuck() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.stuck'),
      paymentId,
      unreadForm: z.literal(true).optional(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, { alertKinds: [PAYMENT_STUCK_KIND] })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const waits = command.unreadForm
        ? payment.sharedMinor !== null || !cardFormOverdue(payment, await stx.dbNow())
        : isFinalPaymentState(payment.state) ||
          payment.state === 'awaiting_guest' ||
          // A group payment waiting for one guest's new card (D202, `share_short`).
          (payment.sharedMinor !== null && payment.reason === 'share_short') ||
          isQueuing(payment) ||
          // Paid on the guests' own bill, which changed: it waits for a payment table, and its own
          // wait runs out (D221).
          (payment.state === 'checked' &&
            payment.paymentTableId === null &&
            (await wholeBillRoute(stx, payment.id)).route === 'left')
      // A refund's own alert says nothing about the payment.
      if (waits || (await toldStuck(stx, payment.id))) {
        return at(payment, payment.state, false)
      }
      const id = newId('al')
      await stx.tx.insert(alerts).values({
        id,
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        serviceDate: stx.serviceDate,
        kind: PAYMENT_STUCK_KIND,
        audience: 'restro',
        subjectId: payment.id,
        permission: null,
        // Counts and codes only: never an amount (the team's texts carry none).
        details: {
          paymentId: payment.id,
          tableId: payment.tableId,
          state: payment.state,
          ...(await lastCallOf(stx, payment.id)),
        },
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      await stx.log({
        kind: 'alert.raised',
        tableId: payment.tableId,
        sittingId: payment.sittingId,
        reason: PAYMENT_STUCK_KIND,
        details: { alertId: id },
      })
      await logTeamTold(stx, payment, 'not_moving')
      return at(payment, payment.state, true)
    },
  })
}

/**
 * How long a payment may hold the guest's email for the venue's electronic receipt (#186): no
 * payment takes longer from `pay.start` to its close (the card form's 2 and 10 minutes, the wait
 * for a table's 60 seconds), so one still holding it is stuck and loses it. Every other end of a
 * payment erases it in the same update (the database's trigger).
 */
export const RECEIPT_EMAIL_KEPT_MS = 30 * 60_000

/**
 * `payment.erase_receipt_email`: the recovery erases the guest's email from a payment older than
 * `RECEIPT_EMAIL_KEPT_MS` that never reached its close or an end (D127, "Martin 10-29"). The
 * payment itself is not changed; the close, if it comes, is the paper one.
 */
export function paymentEraseReceiptEmail() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.erase_receipt_email'), paymentId }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {})
      if (refusedLock(locked)) return locked
      const { payment } = locked
      if (payment.receiptEmail === null) return at(payment, payment.state, false)
      await stx.tx
        .update(payments)
        .set({ receiptEmail: null, ...stx.provenance, updatedAt: sql`now()` })
        .where(eq(payments.id, payment.id))
      return at(payment, payment.state, true)
    },
  })
}

/** The route's commands, for the registry. */
export const PAY_ROUTE_COMMANDS = {
  'payment.claim_table': paymentClaimTable(),
  'payment.whole_bill': paymentWholeBill(),
  'payment.table_freed': paymentTableFreed(),
  'payment.turn': paymentTurn(),
  'payment.isolated': paymentIsolated(),
  'payment.checked': paymentChecked(),
  'payment.hold_unread': paymentHoldUnread(),
  'payment.closed': paymentClosed(),
  'payment.captured': paymentCaptured(),
  'payment.undone': paymentUndone(),
  'payment.answer': paymentAnswer(),
  'payment.release_refused': paymentReleaseRefused(),
  'payment.expired': paymentExpired(),
  'payment.stuck': paymentStuck(),
  'payment.erase_receipt_email': paymentEraseReceiptEmail(),
} as const
