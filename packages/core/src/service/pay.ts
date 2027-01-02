// Paying on the bill, from Pay to a held card (#110; D127 §Where things run, §Limits; design §3,
// §4, §5.1 steps 1–4, §9). The guest's three commands and the worker's steps, each a
// compare-and-set on `payments.state` under the payment's row lock:
//
//   requested ──payment.price──▶ priced ──payment.hold_created──▶ awaiting_guest ──payment.check──▶ held
//       │                          │                                   │
//       └── released ◀── payment.settle ◀── cancelling ◀── pay.cancel / a deadline ┘
//
// - `pay.start` checks the phone's knock against the latest stored reading, refuses a line that is
//   already in an open payment, and records the payment `requested` with its lines: from then on
//   the lines read `beingPaid` on every phone. The database keeps a POS line in one open payment
//   (`payment_lines_open_line_unique`, migration 0032), so two friends picking the same line can't
//   both win, whatever the timing; the table's order row lock makes the loser a clean refusal.
//   `unconfirmed` is final for the run, not for its lines: they stay claimed until the manager's
//   answer ends it (D127 3.1, migration 0043).
// - The worker reads the table fresh and prices it (`payment.price`): the POS's own line amounts
//   plus the tip, never price × quantity (rule 8). A picked line that changed or went is
//   `bill_changed`; the provider's minimum is `below_minimum`.
// - Every provider write is a `payment.step` row `attempting` before the call (D127 3.9); the hold
//   it made is `payment.hold_created`, which keeps the card form's values (`form_values`) while the
//   payment awaits the guest and nowhere else.
// - `payment.check` takes the provider's reading after `pay.returned` or a notice: a hold for
//   exactly the amount is `held`; anything else stays until the deadline (2 minutes to confirm, 10
//   for the provider's session), when the payment is cancelled.
// - Leaving `awaiting_guest` clears `form_values` in the same update, whatever the next state.
//
// The service path imports nothing under connectors/ (no-outbound.test.ts): the provider's reading
// and the form's values are restated here in the database's words. No payer, phone or handle is
// stored: only the handle's sha-256 (`handle_hash`).

import {
  alerts,
  billReadings,
  PAYMENT_HOLD_FINAL_STATES,
  paymentHolds,
  paymentLines,
  paymentSteps,
  payments,
  reservations,
  sentOrders,
  venueTables,
} from '@restro/db'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'

import { guestEventAmount, guestEventOutcome } from '../events'
import { idSchema, newId } from '../ids'
import { addMinor, percentOfMinor, subtractMinor, sumSignedMinor } from '../money'
import { readPayFirstSettings } from '../pay-first-settings'
import { readPayingSettings } from '../paying-settings'
import { RefusalRequestIdSchema } from '../provider-request-id'
import { DecimalQuantitySchema } from '../quantity'
import type { RecordedServiceCapabilities } from '../service-capabilities-config'
import { orderFromRow, releaseHeldLines } from '../table-order'
import { PAYMENT_RELEASE_REFUSED_KIND } from './alert-rules'
import { parseStoredBills, paymentLineName, type StoredBill, type StoredBillLine } from './bill'
import { captureStopped, closeAttempted } from './capture-state'
import { payingStoppedAt, stopHeldWhilePaused, stoppedWhy } from './capture-stop-rule'
import { defineCommand, type ServiceTx } from './definition'
import { type PaymentEndReason, UNDONE_REASONS } from './end-reasons'
import { groupPaysAcross, lockPaymentTables, touchPaymentTables } from './group-pay'
import { logLateStep } from './late-answer'
import { recordRetainUntil } from './log'
import { writeOrder } from './order'
import { orderingPaused } from './pause-scope'
import { movePayFirstSentOrder } from './pay-first-sent-order'
import { payingPaused } from './paying-pause'
import { loadPayingConnection } from './payment-connection'
import { foundByTable, type TablePayment, tablePaymentOf, tablePaymentOnly } from './payment-kind'
import { sameQuantity } from './quantity'
import {
  groupHasUnreadTable,
  linkedGroupOfTable,
  linkedGroupReadings,
} from './reservations/linked-group'
import {
  creditOf,
  partiesAt,
  partyBills,
  reserveBillsOf,
  reserveHolds,
} from './reservations/prepaid-credit'
import { chargedBeforeThis } from './reservations/prepayment'
import { type Advance, advanceOf, deductionOn } from './reservations/prepayment-deduction'
import { lockReservation } from './reservations/rows'
import { accepted, refused, type ServiceResult } from './results'
import { whyEnded } from './stop-cause'
import { readTableCapabilities } from './table-capabilities'
import { closeTried, linesPaidOnBill } from './whole-bill-route'

export {
  billClosedUntaken,
  CAPTURE_STOPPED_STEP,
  captureStopped,
  closeAttempted,
  isFinalPaymentState,
} from './capture-state'

/** Why a guest's pay command was refused (design §3; the template words each, #45). */
export const PAY_REFUSALS = [
  /** The venue takes no card payments in the app (no connected account). */
  'paying_not_offered',
  /** The venue's paying is paused (its account lost access). */
  'paying_paused',
  /** A picked line is in another payment that isn't final. */
  'being_paid',
  /** A picked line changed or went since the phone saw it (the knock, D111). */
  'bill_changed',
  /**
   * A table of the linked group whose bill did not read well now (rule 6, decision log 1.8): its
   * lines, and "The whole bill", wait until it reads (#542).
   */
  'table_not_read',
  /** Below the venue's smallest card payment. */
  'below_minimum',
  /** A tip where the POS can't put one on the receipt (D127; the phone hears `ordering.tips`). */
  'tip_not_offered',
  /** Only a waiter can split this: a whole-bill discount, a part-paid bill, part of a line. */
  'ask_waiter_to_split',
  /** Turnstile said no. */
  'turnstile',
  /** Too many payments from this phone. */
  'rate_limited',
  /** Three payments are already open at this table: others are paying, try again in a minute (D127). */
  'table_busy',
  /** The table has no open sitting. */
  'sitting_ended',
  /** The hold was made: a cancel comes too late. */
  'too_late',
  /** No payment of this table has that handle. */
  'unknown_payment',
  /**
   * Sharing the bill by amount is not offered here (D160 §3, 2.8, 2.19): the table's POS does not
   * declare one close with several card payments, or guests at the venue pay before they order.
   */
  'share_not_offered',
  /**
   * The party prepaid (D180): this payment would leave its open lines, over every table it holds,
   * worth less than its credit. The waiter brings the bill and deducts it in the POS.
   */
  'prepayment_reserved',
] as const

/** How long the guest has to confirm once the form's values reach the phone (design §6). */
export const PAYMENT_CONFIRM_MS = 2 * 60_000
/** How long the provider's session lasts from then (design §6). */
export const PAYMENT_SESSION_MS = 10 * 60_000
/** At most this many payments that aren't final per table (design §9). */
export const TABLE_OPEN_PAYMENTS = 3
/** How long a held payment waits for a free payment table (design §6: 60 seconds from `held`). */
export const PAYMENT_QUEUE_MS = 60_000
/** How long a group payment gathers its holds: 10 minutes from the first (D160 §3, 2.5). */
export const SHARE_GATHERING_MS = 10 * 60_000

/** The payment states before a hold is made: a cancel still wins. */
const BEFORE_HOLD = ['requested', 'priced', 'awaiting_guest'] as const

const tableId = idSchema('tb')
const actionId = z.uuid()
const paymentId = idSchema('py')
/** The sha-256 of the phone's payment handle, made by the guest API; never the handle. */
const handleHash = z.string().regex(/^[0-9a-f]{64}$/)
/** A whole amount in minor units (rule 8). */
const MinorSchema = z.int().nonnegative().max(Number.MAX_SAFE_INTEGER)
/** A short code (a reason, a step's answer): the database's name pattern. */
const CodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
/**
 * A guest's email for an electronic receipt (`ReceiptEmailSchema` of the service seam, restated:
 * the service path imports nothing under connectors/): one valid address, nothing else.
 */
const ReceiptEmailSchema = z.email().max(254)
/** *Backend*: a provider's id, in the database's pattern. */
const ProviderRefTextSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/)
/** *Backend*: a POS reference as the reading gives it. */
const PosRefSchema = z.string().min(1).max(200)

/** *Backend*: one line as a POS table was read: its reference, quantity and the POS's amount (rule 3). */
export const PaymentStepLineSchema = z.strictObject({
  pos: PosRefSchema,
  quantity: DecimalQuantitySchema,
  amountMinor: z.int(),
})
/**
 * *Backend*: the lines read on a payment table right before a move back (`undoIsolate`), or left
 * there by a payment that ended `not_charged` (`linesLeft`, #1290). A later run proves them back on
 * the real table from these, never from lines it did not read (#153).
 */
export const PaymentStepLinesSchema = z.array(PaymentStepLineSchema).min(1).max(500)
export type PaymentStepLines = z.output<typeof PaymentStepLinesSchema>

/**
 * The card form's values (`ProviderFormValuesSchema` in the payment seam, restated): opaque, never
 * read, held only while the payment awaits the guest.
 */
const FormValuesSchema = z
  .record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/), z.string().min(1).max(2000))
  .refine((values) => Object.keys(values).length <= 16)

/** One line as the phone saw it (the knock): our id, its quantity and the POS's amount. */
const SeenLineSchema = z.strictObject({
  lineId: idSchema('bn'),
  quantity: DecimalQuantitySchema,
  amountMinor: z.int(),
})

/** What a phone picks: whole lines of the bill, or the whole bill. */
const PickSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('lines'),
    lines: z
      .array(z.strictObject({ lineId: idSchema('bn'), quantity: DecimalQuantitySchema }))
      .min(1)
      .max(200),
  }),
  z.strictObject({ kind: z.literal('whole') }),
])

/** The tip: none, an amount, or a whole percent of the lines (rounded half-up, rule 8). */
export const TipSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('amount'), minor: MinorSchema }),
  z.strictObject({ kind: z.literal('percent'), percent: z.int().min(1).max(100) }),
])

// ---------------------------------------------------------------------------------------------
// Pure helpers

export { quantityKey, sameQuantity } from './quantity'

/**
 * The sum of signed POS amounts (a discount line is negative), through the money module. Null
 * when it would be below zero.
 */
export function signedSumMinor(amounts: readonly number[]): number | null {
  const sum = sumSignedMinor(amounts)
  return sum < 0 ? null : sum
}

/** The tip in minor units for lines worth `linesMinor`. */
export function tipOf(tip: z.output<typeof TipSchema>, linesMinor: number): number {
  if (tip.kind === 'none') return 0
  if (tip.kind === 'amount') return tip.minor
  return percentOfMinor(linesMinor, tip.percent)
}

/**
 * The hold: the POS's own amounts for the picked lines, less the advance taken off the bill (D181),
 * plus the tip (D127 3.2); null where the lines sum below 0 or below the advance.
 */
export function holdAmountMinor(
  lineAmounts: readonly number[],
  tipMinor: number,
  advanceMinor = 0,
): number | null {
  const lines = signedSumMinor(lineAmounts)
  if (lines === null || lines < advanceMinor) return null
  return addMinor(subtractMinor(lines, advanceMinor), tipMinor)
}

/** The display name a payment line keeps: our item's name, else "Other item" (D75). */
function displayNameOf(line: StoredBillLine): string {
  const name = Object.values(line.name ?? {}).find((text) => text !== undefined && text !== '')
  return (name ?? 'Other item').slice(0, 200)
}

// ---------------------------------------------------------------------------------------------
// Reads under the transaction

/**
 * A table's payment row (`on_bill`, `pay_first`): its table and sitting are set. The bill's route
 * (this file, `pay-route.ts`, `pay-first.ts`, `group-payment.ts`) only ever holds one: a
 * reservation's prepayment (#582) has its own commands (`reservations/prepayment.ts`), and the
 * locks here refuse it as missing rather than read its empty table.
 */
export type PaymentRow = TablePayment<typeof payments.$inferSelect>

/** The payment, locked; the table's order row first (lock order), so a change can touch the table. */
async function lockPayment(
  stx: ServiceTx,
  where: { readonly id: string } | { readonly handleHash: string; readonly tableId: string },
  alertKind?: string,
): Promise<{ readonly payment: PaymentRow; readonly openAlertId: string | null } | null> {
  const condition =
    'id' in where
      ? eq(payments.id, where.id)
      : and(eq(payments.handleHash, where.handleHash), eq(payments.tableId, where.tableId))
  // The table never changes on a payment, so it is read before the locks it decides.
  const [row] = await stx.tx
    .select({
      id: payments.id,
      kind: payments.kind,
      tableId: payments.tableId,
      sittingId: payments.sittingId,
      sentOrderId: payments.sentOrderId,
    })
    .from(payments)
    .where(and(condition, eq(payments.venueId, stx.venueId)))
  // A prepayment is no table's payment: none of the bill's commands moves it (#582).
  const found = row === undefined ? null : tablePaymentOf(row)
  if (found === null) return null
  // Every table the payment covers (#542: a linked group's), in table-id order.
  await lockPaymentTables(stx, found)
  // A pay-first payment's sent order, in its place in the lock order (#113): `release` ends it.
  if (found.sentOrderId !== null) await lockSentOrder(stx, found.sentOrderId)
  // An alert the command may close, in its place in the lock order: before the payment.
  const openAlertId = alertKind === undefined ? null : await lockOpenAlert(stx, alertKind, found.id)
  stx.rows.claim('payment', [found.id])
  const [payment] = await stx.tx
    .select()
    .from(payments)
    .where(eq(payments.id, found.id))
    .for('update')
  if (payment === undefined) return null
  return { payment: tablePaymentOnly(payment), openAlertId }
}

/** Locks the payment's open alert of `kind`; its id, or null where none is open. */
async function lockOpenAlert(stx: ServiceTx, kind: string, id: string): Promise<string | null> {
  stx.rows.claim('alert', [`${kind}:${id}`])
  const [alert] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(eq(alerts.kind, kind), eq(alerts.subjectId, id), isNull(alerts.doneAt)))
    .for('update')
  return alert?.id ?? null
}

/**
 * Closes an alert about a payment by itself: what it told of is over. The caller locked it. Closed
 * `quietly`, nobody is told that it is over (`quietReceivers`).
 */
export async function closePaymentAlert(
  stx: ServiceTx,
  id: string,
  quietly = false,
): Promise<void> {
  await stx.tx
    .update(alerts)
    .set({
      ...(quietly ? { details: sql`${alerts.details} || '{"closedQuietly": true}'::jsonb` } : {}),
      doneAt: sql`now()`,
      doneBy: stx.provenance.actor,
      via: stx.via,
      nextRepeatAt: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(alerts.id, id))
}

/** Locks a pay-first payment's sent order (`sent_order` rank: after the order, before the payment). */
export async function lockSentOrder(stx: ServiceTx, id: string): Promise<void> {
  stx.rows.claim('sent_order', [id])
  await stx.tx
    .select({ id: sentOrders.id })
    .from(sentOrders)
    .where(eq(sentOrders.id, id))
    .for('update')
}

/** The stored bills of the table's latest reading, when it was read in this sitting. */
async function storedBillsOf(
  stx: ServiceTx,
  table: string,
  sittingOpenedAt: Date,
): Promise<StoredBill[] | null> {
  const [reading] = await stx.tx
    .select({ readAt: billReadings.readAt, bills: billReadings.bills })
    .from(billReadings)
    .where(eq(billReadings.tableId, table))
  if (reading === undefined || reading.readAt < sittingOpenedAt) return null
  return parseStoredBills(reading.bills)
}

/**
 * Settles a payment `released` (or another final state: the route's `stranded`), the trigger
 * closes its lines, and ungreys them for every phone. Logged.
 */
export async function release(
  stx: ServiceTx,
  payment: PaymentRow,
  reason: string,
  state: 'released' | 'stranded' = 'released',
  /** The provider's refusal that ended it, where one did, kept in the Log beside the reason. */
  code?: string,
): Promise<void> {
  if (payment.sharedMinor !== null) await releaseShareHolds(stx, payment.id, reason)
  await stx.tx
    .update(payments)
    .set({
      state,
      reason,
      formValues: null,
      settledAt: sql`now()`,
      retainUntil: recordRetainUntil(await stx.dbNow()),
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(eq(payments.id, payment.id))
  // Its lines ungrey on every table it covers, its own among them (#542).
  await touchPaymentTables(stx, payment)
  await logPayment(stx, payment, state, reason, code === undefined ? undefined : { code })
  await recordPayFinished(stx, payment, state)
  if (payment.kind === 'pay_first') await endPayFirstBeforePos(stx, payment, reason)
}

/**
 * A group payment's holds as it is released (#543): every hold must be final already, or asked
 * for and never sent to the provider (no step recorded), which is released here. A hold that may
 * stand at the provider is let go only through the worker (`share.hold_settle`), so releasing the
 * payment over one would leave a card held: that throws.
 */
async function releaseShareHolds(stx: ServiceTx, id: string, reason: string): Promise<void> {
  const holds = await stx.tx
    .select({ id: paymentHolds.id, state: paymentHolds.state })
    .from(paymentHolds)
    .where(eq(paymentHolds.paymentId, id))
  const touched = new Set(
    (
      await stx.tx
        .selectDistinct({ holdId: paymentSteps.holdId })
        .from(paymentSteps)
        .where(eq(paymentSteps.paymentId, id))
    ).map((step) => step.holdId),
  )
  for (const hold of holds) {
    if (isFinalHold(hold.state)) continue
    if (hold.state !== 'requested' || touched.has(hold.id)) {
      throw new Error(
        'a group payment was released while one of its holds may stand at the provider',
      )
    }
    await stx.tx
      .update(paymentHolds)
      .set({
        state: 'released',
        reason,
        settledAt: sql`now()`,
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(paymentHolds.id, hold.id))
  }
}

/**
 * True for a card of a group payment whose account Restro lost access to (D213): it was not let go,
 * or nobody knows if it was charged. Its payment is then never `released` or `captured` by the
 * other cards: the payment's own ending says what is known.
 */
export function isAccessLostHold(state: string): boolean {
  return state === 'not_charged' || state === 'outcome_unknown'
}

/**
 * True for a group payment's card that was let go and charged all the same (#1290): the charge
 * landed late, or by hand on the provider's own page. Its guest was told that they get their part
 * back, and someone else may have paid it since, so it is never part of what the bill took: it is
 * recorded and given back in full. A hold keeps why it was let go in `reason`; a card charged for
 * the bill has none.
 */
export function chargedAfterLetGo(hold: {
  readonly state: string
  readonly reason: string | null
}): boolean {
  return hold.state === 'captured' && hold.reason !== null
}

/** True for a group payment's hold in a final state (`PAYMENT_HOLD_FINAL_STATES`). */
export function isFinalHold(state: string): boolean {
  return (PAYMENT_HOLD_FINAL_STATES as readonly string[]).includes(state)
}

/**
 * A pay-first payment that ended before its sent order reached the POS (#113): its lines are free on the
 * order again, and its sent order, still waiting, is Not sent. Once the sent order was entered or may
 * have been, the sent order and the lines stay as the route left them.
 */
export async function endPayFirstBeforePos(
  stx: ServiceTx,
  payment: Pick<PaymentRow, 'id' | 'tableId' | 'sentOrderId'>,
  reason: string,
): Promise<void> {
  const row = stx.rows.heldOrder(payment.tableId)
  if (row !== null) {
    const order = orderFromRow(row)
    if (order.lines.some((line) => line.heldBy === payment.id)) {
      await writeOrder(stx, row, releaseHeldLines(order, payment.id))
    }
  }
  await movePayFirstSentOrder(stx, payment, ['waiting'], 'not_sent', { reason })
}

/**
 * Records that paying ended (D142), once per payment: `ok` for a captured one, else its final
 * state as the failure class. Only the write that settles the payment records it, so a re-check or
 * a storno of a settled payment adds nothing. The amount is what was taken, or what was held and
 * then not taken, so an abandoned payment can be counted in money as well as in taps.
 */
export async function recordPayFinished(
  stx: ServiceTx,
  payment: Pick<
    PaymentRow,
    'tableId' | 'sittingId' | 'settledAt' | 'currency' | 'amountMinor' | 'capturedMinor'
  >,
  state: string,
): Promise<void> {
  if (payment.settledAt !== null) return
  await stx.recordEvents(payment.tableId, [
    {
      kind: 'pay.finished',
      outcome: state === 'captured' ? 'ok' : guestEventOutcome(state),
      sittingId: payment.sittingId,
      ...guestEventAmount(payment.capturedMinor ?? payment.amountMinor, payment.currency),
    },
  ])
}

/** The Log's line of a payment's step on its route (#111): a money record, kept 18 months. */
export async function logPayment(
  stx: ServiceTx,
  payment: Pick<
    PaymentRow,
    'id' | 'tableId' | 'sittingId' | 'state' | 'providerKind' | 'providerAccountRef' | 'updatedAt'
  >,
  to: string,
  reason: string | null = null,
  details?: Readonly<Record<string, string | number | boolean | null>>,
  /** True only where a stop, and not the POS, leaves the bill `unconfirmed`. */
  byStop = false,
): Promise<void> {
  const ending = { paymentId: payment.id, from: payment.state, to, reason, kept: payment }
  const why = await whyEnded(stx, { ...ending, since: payment.updatedAt, byStop }, details)
  await stx.log({
    kind: 'payment.state',
    paymentId: payment.id,
    tableId: payment.tableId,
    sittingId: payment.sittingId,
    fromState: payment.state,
    toState: to,
    ...(reason === null ? {} : { reason }),
    ...(why.causeSeq === undefined ? {} : { causeSeq: why.causeSeq }),
    ...(why.details === undefined ? {} : { details: { ...why.details } }),
  })
}

/** An accepted answer that names the payment and where it stands. */
function at(
  command: object,
  payment: { readonly id: string },
  state: string,
  changed: boolean,
): ServiceResult {
  // The worker's commands have no action id; the guest's do.
  const actionId =
    'actionId' in command && typeof command.actionId === 'string' ? command.actionId : null
  return accepted(actionId, {
    details: { paymentId: payment.id, state, changed },
  })
}

/** A line a phone may pick: its table, its POS bill and the line, from the table's reading. */
interface PayableLine {
  readonly tableId: string
  readonly bill: StoredBill
  readonly line: StoredBillLine
}

/**
 * The lines of the tables' latest readings, each read in its table's open sitting: the phone's own
 * table, and the linked group's other members where one payment covers several (#542). Null when
 * the phone's own table has no reading in its sitting; another member with none adds no lines.
 */
async function payableLines(
  stx: ServiceTx,
  input: { readonly tableId: string; readonly tables: readonly string[] },
): Promise<{ readonly lines: PayableLine[] } | null> {
  const lines: PayableLine[] = []
  for (const tableId of input.tables) {
    const sitting = await stx.rows.openSitting(tableId)
    const bills = sitting === null ? null : await storedBillsOf(stx, tableId, sitting.openedAt)
    if (bills === null) {
      if (tableId === input.tableId) return null
      continue
    }
    for (const bill of bills) for (const line of bill.lines) lines.push({ tableId, bill, line })
  }
  return { lines }
}

/**
 * The payments that aren't final on each table, by table id: those of the table, and those whose
 * lines are on it (one payment over several tables counts once on each, #542).
 */
export async function openPaymentsOn(
  stx: ServiceTx,
  tableIds: readonly string[],
): Promise<Map<string, number>> {
  // Found through their table: a prepayment has none, so none is counted (#582).
  const own = (
    await stx.tx
      .select({ id: payments.id, tableId: payments.tableId })
      .from(payments)
      .where(and(inArray(payments.tableId, [...tableIds]), isNull(payments.settledAt)))
  ).map(foundByTable)
  const covering = await stx.tx
    .selectDistinct({ id: paymentLines.paymentId, tableId: paymentLines.tableId })
    .from(paymentLines)
    .innerJoin(
      payments,
      and(eq(payments.tenantId, paymentLines.tenantId), eq(payments.id, paymentLines.paymentId)),
    )
    .where(and(inArray(paymentLines.tableId, [...tableIds]), isNull(payments.settledAt)))
  const byTable = new Map<string, Set<string>>()
  for (const row of [...own, ...covering]) {
    const ids = byTable.get(row.tableId) ?? new Set<string>()
    ids.add(row.id)
    byTable.set(row.tableId, ids)
  }
  return new Map([...byTable].map(([tableId, ids]) => [tableId, ids.size]))
}

// ---------------------------------------------------------------------------------------------
// Guest commands

/** What starts a payment of the bill: a Pay, or a group payment's start (#543). */
interface StartCommand {
  readonly tableId: string
  readonly actionId: string
  readonly handleHash: string
  readonly pick: z.output<typeof PickSchema>
  readonly seen: readonly z.output<typeof SeenLineSchema>[]
  readonly tip: z.output<typeof TipSchema>
  readonly receiptEmail?: string | undefined
  /** The party's prepaid credit as the phone saw it (D180); absent is none. */
  readonly seenPrepaidMinor?: number | undefined
  /** The phone showed the credit taken off these lines (D181); absent is not. */
  readonly seenPrepaidDeducts?: boolean | undefined
}

/**
 * The phone's knock on the party's credit (D180): the prepaid credit it was shown, minor units. A
 * credit that changed since is `bill_changed`, as a changed line is.
 */
const SeenPrepaidSchema = z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional()

/**
 * The phone's knock on the deduction (D181): it showed "Prepaid at booking" taken off the picked
 * lines, and the amount less it. A payment that would deduct where the phone showed none, or the
 * other way round, is `bill_changed`.
 */
const SeenDeductsSchema = z.boolean().optional()

/**
 * `share.start`: a phone starts sharing the ticked lines by amount, "The whole bill" by default
 * (D160 §3, #543). One payment for the lines, with no card of its own: each guest's card is a hold
 * (`share.hold`), and the payment gathers until the holds cover its shared amount. The same checks
 * as a Pay, and three more: the POS closes one bill with several card payments, guests at the
 * venue don't pay before they order, and no tip or email here (each guest's tip is on their hold;
 * a group payment sends no emailed receipt, 2.19).
 */
export function shareStart() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('share.start'),
      tableId,
      actionId,
      ageMs: z
        .int()
        .nonnegative()
        .max(24 * 60 * 60_000),
      handleHash,
      pick: PickSchema,
      seen: z.array(SeenLineSchema).min(1).max(200),
      seenPrepaidMinor: SeenPrepaidSchema,
      seenPrepaidDeducts: SeenDeductsSchema,
    }),
    origins: ['guest'],
    idempotency: 'by_nature',
    handle: (stx, command) => startPayment(stx, { ...command, tip: { kind: 'none' } }, true),
  })
}

/** `pay.start`: the guest pays picked lines, or the whole bill (design §3). */
export function payStart() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('pay.start'),
      tableId,
      actionId,
      ageMs: z
        .int()
        .nonnegative()
        .max(24 * 60 * 60_000),
      handleHash,
      pick: PickSchema,
      /** The knock: every picked line as the phone saw it. */
      seen: z.array(SeenLineSchema).min(1).max(200),
      seenPrepaidMinor: SeenPrepaidSchema,
      seenPrepaidDeducts: SeenDeductsSchema,
      tip: TipSchema,
      /**
       * The guest's email for the venue's electronic receipt (D127, #186): one valid address. Kept
       * only where the table's connector declares `electronicReceipt` (else it is dropped and the
       * guest pays with paper). Personal data: kept on the payment only until the close
       * (`payments.receipt_email`), never logged and never in a Log entry.
       */
      receiptEmail: ReceiptEmailSchema.optional(),
    }),
    origins: ['guest'],
    idempotency: 'by_nature',
    handle: (stx, command) => startPayment(stx, command, false),
  })
}

/** A Pay, or a group payment's start (`share`): the lines checked and the payment recorded. */
async function startPayment(
  stx: ServiceTx,
  command: StartCommand,
  share: boolean,
): Promise<ServiceResult> {
  const refuse = (code: (typeof PAY_REFUSALS)[number]) => refused(command.actionId, code)
  // The table's order row serialises every payment of the table: the second of two friends
  // sees the first one's lines. A table of a linked group locks every member's (D160 §2,
  // #542), in table-id order, so a payment over several tables and one over a single member
  // never both win a line, and two phones of the group pay one at a time.
  const group = await linkedGroupOfTable(stx.tx, { tableId: command.tableId })
  const members = group?.tables.map((member) => member.tableId) ?? [command.tableId]
  const orders = await stx.rows.tableOrders(members)
  const order = orders.get(command.tableId) ?? null

  // A repeat of the same tap finds its payment. The phone that repeats never got the first
  // answer (or lost it), so the handle it holds now is the new one: the hash is replaced.
  const [repeat] = await stx.tx
    .select({
      id: payments.id,
      state: payments.state,
      tableId: payments.tableId,
      sharedMinor: payments.sharedMinor,
    })
    .from(payments)
    .where(eq(payments.actionId, command.actionId))
  if (repeat !== undefined) {
    // A prepayment (#582) carries no action id; were one to, its null table refuses it here.
    if (repeat.tableId !== command.tableId) return refuse('unknown_payment')
    // A repeat names the same kind of start: a Pay's action id never answers a share's.
    if ((repeat.sharedMinor !== null) !== share) {
      return refused(command.actionId, 'invalid_command')
    }
    await stx.tx
      .update(payments)
      .set({ handleHash: command.handleHash, ...stx.provenance, updatedAt: sql`now()` })
      .where(eq(payments.id, repeat.id))
    return at(command, repeat, repeat.state, false)
  }

  // The group as it is now the members are locked: a table that joined or left it meanwhile
  // (the hostess changed the party's tables) changed the bill the phone saw.
  if (group !== null) {
    const now = await linkedGroupOfTable(stx.tx, { tableId: command.tableId })
    const still = now?.tables.map((member) => member.tableId) ?? [command.tableId]
    if (still.join() !== members.join()) return refuse('bill_changed')
  }

  // Paying is on only when the account is connected and every check of D125 2.3 passes; a
  // lost account pauses it (D125 2.4). The account row is locked `FOR SHARE`, so a disconnect
  // cannot land between this check and the payment.
  const connection = await loadPayingConnection(stx.tx, stx.venueId, 'share')
  if (connection.state === 'lost_access') return refuse('paying_paused')
  if (!connection.readiness.on || connection.providerKind === null) {
    return refuse('paying_not_offered')
  }
  // The provider's breaker (#112): paying pauses alone, ordering goes on.
  if (await payingPaused(stx)) return refuse('paying_paused')
  const account = { providerKind: connection.providerKind }

  if (order === null) return refuse('sitting_ended')
  const sitting = await stx.rows.openSitting(command.tableId)
  if (sitting === null) return refuse('sitting_ended')
  const [table] = await stx.tx
    .select({ barId: venueTables.barId })
    .from(venueTables)
    .where(eq(venueTables.id, command.tableId))
  // Paying pauses with ordering: the table's, its bar's, the venue's or the connection's (#111).
  if (await orderingPaused(stx, command.tableId, table?.barId ?? null)) {
    return refuse('paying_paused')
  }
  // The tables whose lines this phone may pick: its own, or every member of its linked group
  // where the POS moves lines to a payment table (#542); elsewhere each table pays its own.
  const across = group !== null && (await groupPaysAcross(stx.tx, members))
  const payable = await payableLines(stx, {
    tableId: command.tableId,
    tables: across ? members : [command.tableId],
  })
  if (payable === null) return refuse('bill_changed')
  const all = payable.lines

  // The lines picked, each with its table and POS bill, from the latest readings.
  const lines: PayableLine[] = []
  if (command.pick.kind === 'whole') {
    // The whole bill must be exactly what the phone saw: one line more or less changed it.
    if (all.length === 0 || all.length !== command.seen.length) return refuse('bill_changed')
    lines.push(...all)
  } else {
    const byId = new Map(all.map((entry) => [entry.line.id, entry]))
    for (const pick of command.pick.lines) {
      const found = byId.get(pick.lineId)
      if (found === undefined) return refuse('bill_changed')
      // Part of a line: the POS's own amount for it is known only once a waiter splits it.
      if (!sameQuantity(pick.quantity, found.line.quantity)) {
        return refuse('ask_waiter_to_split')
      }
      lines.push(found)
    }
    if (new Set(lines.map(({ line }) => line.id)).size !== lines.length) {
      return refused(command.actionId, 'invalid_command')
    }
  }
  // A member table whose bill did not read well now (log 1.8): its lines wait, and so does
  // "The whole bill" while any member is unread (a whole pick covers every member).
  if (group !== null && across) {
    const picked = new Set(lines.map((entry) => entry.tableId))
    const readings = await linkedGroupReadings(stx.tx, group)
    const unread = readings.filter((member) => member.reading !== 'complete')
    if (command.pick.kind === 'whole' && groupHasUnreadTable(readings)) {
      return refuse('table_not_read')
    }
    if (unread.some((member) => picked.has(member.tableId))) return refuse('table_not_read')
  }
  // The knock (D111): each picked line as the phone saw it, unchanged.
  const seen = new Map(command.seen.map((line) => [line.lineId, line]))
  for (const { line } of lines) {
    const saw = seen.get(line.id)
    if (
      saw === undefined ||
      !sameQuantity(saw.quantity, line.quantity) ||
      saw.amountMinor !== line.amountMinor
    ) {
      return refuse('bill_changed')
    }
  }
  // A bill a payment already isolated is being paid; a part-paid bill, or a bill whose total
  // isn't its lines (a bill-level discount, D122 §8), only a waiter can split: the hold is the
  // picked lines' amounts, so any pick from it, the whole bill too, would charge too much.
  for (const bill of new Set(lines.map(({ bill }) => bill))) {
    if (bill.paymentInFlight) return refuse('being_paid')
    if (bill.paidMinor > 0) return refuse('ask_waiter_to_split')
    if (signedSumMinor(bill.lines.map((line) => line.amountMinor)) !== bill.totalMinor) {
      return refuse('ask_waiter_to_split')
    }
  }

  // The grey: a line a payment still claims, an `unconfirmed` one's too (migration 0043).
  const refs = lines.map(({ line }) => line.pos)
  const greyed = await stx.tx
    .select({ ref: paymentLines.posLineRef })
    .from(paymentLines)
    .where(
      and(
        eq(paymentLines.venueId, stx.venueId),
        eq(paymentLines.open, true),
        inArray(paymentLines.posLineRef, refs),
      ),
    )
  if (greyed.length > 0) return refuse('being_paid')
  // And one a payment took on this very bill, until the bill is gone (D221).
  const paidHere = await linesPaidOnBill(stx.tx, stx.venueId)
  if (refs.some((ref) => paidHere.has(ref))) return refuse('being_paid')
  // At most three payments that aren't final on each table the payment covers: one over
  // several tables counts once on each of them (#542).
  const covered = [...new Set([command.tableId, ...lines.map((entry) => entry.tableId)])]
  const open = await openPaymentsOn(stx, covered)
  if (covered.some((tableId) => (open.get(tableId) ?? 0) >= TABLE_OPEN_PAYMENTS)) {
    return refuse('table_busy')
  }
  const linesMinor = signedSumMinor(lines.map(({ line }) => line.amountMinor))
  if (linesMinor === null || linesMinor === 0) return refuse('ask_waiter_to_split')
  const capabilities = await readTableCapabilities(stx.tx, command.tableId)
  // A prepaid party's credit stays covered by its open lines (D180), or comes off these lines
  // (D181), checked after the route's locks: the parties' reservations are held, so no money
  // write lands in between.
  const reserved = await prepaidReserve(stx, command, lines, linesMinor, capabilities)
  if ('refusal' in reserved) return refuse(reserved.refusal)
  const advance = reserved.advance
  const advanceMinor = advance?.creditMinor ?? 0

  const tipMinor = tipOf(command.tip, linesMinor)
  // A tip given as an amount stops at the lines' own amount (100 %, as a percent tip does).
  if (command.tip.kind === 'amount' && tipMinor > linesMinor) {
    return refused(command.actionId, 'invalid_command')
  }
  // No tip where the POS can't put it on the receipt (D127): the phone was told none is possible.
  if (tipMinor > 0 && !capabilities.recordTipOnClose) return refuse('tip_not_offered')
  // Sharing by amount (D160 §3, 2.8, 2.19): only where the POS declares one close with several
  // card payments (undeclared means not claimed), never where guests pay before they order.
  if (
    share &&
    (!capabilities.closeWithSeveralPayments ||
      readPayFirstSettings(stx.venue.settings).itemMode === 'pay_first')
  ) {
    return refuse('share_not_offered')
  }
  // Where the table's POS can no longer issue an electronic receipt (the recorded capability
  // changed since the phone was offered the field), the address is dropped and the guest pays
  // with paper: never a refused Pay for a field the phone was offered.
  const receiptEmail =
    capabilities.electronicReceipt && !share ? (command.receiptEmail ?? null) : null
  // The amount held is the lines less the advance, plus the tip on the lines (D181, D127): the
  // smallest card payment is checked on it. Nothing left to pay on a card is the waiter's.
  const owedMinor = subtractMinor(linesMinor, advanceMinor)
  const amountMinor = addMinor(owedMinor, tipMinor)
  // The venue's own floor here; the provider's minimum is checked when the worker prices it.
  const floor = readPayingSettings(stx.venue.settings).minCardMinor ?? 0
  if (amountMinor < floor || owedMinor === 0) return refuse('below_minimum')

  const id = newId('py')
  const currency = lines[0]?.bill.currency ?? 'EUR'
  // A group payment gathers until 10 minutes after its first hold (D160 2.5); until a first
  // hold comes, 10 minutes from its start, so lines nobody holds never stay greyed.
  const startedAt = (await stx.dbNow()).getTime()
  await stx.tx.insert(payments).values({
    id,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    tableId: command.tableId,
    sittingId: sitting.id,
    barId: table?.barId ?? null,
    serviceDate: stx.serviceDate,
    kind: 'on_bill',
    state: 'requested',
    handleHash: command.handleHash,
    actionId: command.actionId,
    tipMinor,
    // The credit claimed with the lines (D181): one payment per reservation holds it.
    ...(advance === null
      ? {}
      : { advanceMinor: advance.creditMinor, advanceReservationId: advance.reservationId }),
    receiptEmail,
    currency,
    providerKind: account.providerKind,
    ...(share
      ? {
          // The lines less the advance: what the guests' cards share (D181, D160 2.12).
          sharedMinor: owedMinor,
          gatheringEndsAt: new Date(startedAt + SHARE_GATHERING_MS),
        }
      : {}),
    ...stx.provenance,
  })
  const made = await stx.tx
    .insert(paymentLines)
    .values(
      lines.map(({ line, tableId: lineTable }, index) => ({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: id,
        tableId: lineTable,
        position: index + 1,
        posLineRef: line.pos,
        quantity: line.quantity,
        posAmountMinor: line.amountMinor,
        displayName: displayNameOf(line),
        name: paymentLineName(line.name),
        ...stx.provenance,
      })),
    )
    .onConflictDoNothing()
    .returning({ position: paymentLines.position })
  // The database's word on the grey (`payment_lines_open_line_unique`): refused, rolled back.
  if (made.length !== lines.length) return refuse('being_paid')
  // Paying began (D142): with `pay.finished` it shows the payments a guest abandoned, which no
  // service row of ours does.
  await stx.recordEvents(command.tableId, [
    { kind: 'pay.started', sittingId: sitting.id, ...guestEventAmount(amountMinor, currency) },
  ])
  // Its lines read `beingPaid` on every table it covers.
  for (const tableId of covered) {
    if ((orders.get(tableId) ?? null) !== null) stx.rows.touch(tableId)
  }
  return at(command, { id }, 'requested', true)
}

/**
 * The prepaid party's credit at a payment's start. `bill_changed` where the party's credit is not
 * the one the phone saw, or the phone showed it taken off where it is not (or the other way round).
 * Where the credit may come off these lines (D181: `deductionOn`, `advanceOf`, and the lines worth
 * at least it), the payment claims it: the advance. Else `prepayment_reserved` where paying the
 * picked lines would leave the party's open lines worth less than the credit (D180). The parties
 * are read once to know which reservations to hold, held (after every lock the route took: payment
 * ranks before reservation), and read again: a party seated or moved meanwhile changed what the
 * phone was shown. They are held `FOR UPDATE` where the credit may come off, so two phones claiming
 * one credit queue and the second sees none left; `FOR SHARE` elsewhere.
 */
async function prepaidReserve(
  stx: ServiceTx,
  command: StartCommand,
  lines: readonly PayableLine[],
  linesMinor: number,
  capabilities: RecordedServiceCapabilities,
): Promise<
  | { readonly refusal: 'bill_changed' | 'prepayment_reserved' }
  | { readonly advance: Advance | null }
> {
  const changed = { refusal: 'bill_changed' } as const
  const none = { advance: null } as const
  const seen = command.seenPrepaidMinor ?? 0
  const sawDeduct = command.seenPrepaidDeducts === true
  const peek = await partiesAt(stx.tx, command.tableId)
  if (peek.reservationIds.length === 0) return seen === 0 && !sawDeduct ? none : changed
  const mayDeduct = await deductionOn(stx.tx, {
    venueId: stx.venueId,
    venueSettings: stx.venue.settings,
    capabilities,
  })
  const fresh = stx.rows.claim('reservation', peek.reservationIds)
  if (fresh.length > 0) {
    await stx.tx
      .select({ id: reservations.id })
      .from(reservations)
      .where(and(inArray(reservations.id, fresh), eq(reservations.venueId, stx.venueId)))
      .orderBy(reservations.id)
      .for(mayDeduct ? 'update' : 'share')
  }
  const parties = await partiesAt(stx.tx, command.tableId)
  if (parties.reservationIds.join() !== peek.reservationIds.join()) return changed
  const { creditMinor, credits } = await creditOf(stx.tx, stx.venueId, parties.reservationIds)
  if (creditMinor !== seen) return changed
  if (creditMinor === 0) return sawDeduct ? changed : none
  // D181: the one advance comes off these lines when they are worth at least it.
  const advance = mayDeduct ? await advanceOf(stx.tx, stx.venueId, credits) : null
  const deducts = advance !== null && linesMinor >= advance.creditMinor
  if (deducts !== sawDeduct) return changed
  if (deducts) return { advance }
  const bills = await partyBills(stx.tx, { venueId: stx.venueId, sittingIds: parties.sittingIds })
  const picked = new Set(lines.map(({ line }) => line.pos))
  return reserveHolds(creditMinor, reserveBillsOf(bills, picked))
    ? none
    : { refusal: 'prepayment_reserved' }
}

/** `pay.returned` and `pay.cancel` name their payment by its handle. */
function byHandle<T extends 'pay.returned' | 'pay.cancel'>(type: T) {
  return z.strictObject({
    type: z.literal(type),
    tableId,
    actionId,
    ageMs: z
      .int()
      .nonnegative()
      .max(24 * 60 * 60_000),
    handleHash,
  })
}

/**
 * `pay.returned`: the phone is back from the card form. A nudge, never a fact: the guest API
 * queues the worker's check, which reads the provider.
 */
export function payReturned() {
  return defineCommand({
    schema: byHandle('pay.returned'),
    origins: ['guest'],
    idempotency: 'by_nature',
    async handle(stx, command) {
      const [payment] = await stx.tx
        .select({ id: payments.id, state: payments.state })
        .from(payments)
        .where(
          and(
            eq(payments.handleHash, command.handleHash),
            eq(payments.tableId, command.tableId),
            eq(payments.venueId, stx.venueId),
          ),
        )
      if (payment === undefined) return refused(command.actionId, 'unknown_payment')
      return at(command, payment, payment.state, false)
    },
  })
}

/** `pay.cancel`: only before the hold (design §3); the worker then cancels the provider's payment. */
export function payCancel() {
  return defineCommand({
    schema: byHandle('pay.cancel'),
    origins: ['guest'],
    idempotency: 'by_nature',
    async handle(stx, command) {
      const locked = await lockPayment(stx, {
        handleHash: command.handleHash,
        tableId: command.tableId,
      })
      if (locked === null) return refused(command.actionId, 'unknown_payment')
      const { payment } = locked
      if (payment.state === 'cancelling' || payment.state === 'released') {
        return at(command, payment, payment.state, false)
      }
      if (!(BEFORE_HOLD as readonly string[]).includes(payment.state)) {
        return refused(command.actionId, 'too_late')
      }
      if (payment.state === 'requested') {
        // No provider call is made before `priced`: nothing to cancel there.
        await release(stx, payment, 'cancelled')
        return at(command, payment, 'released', true)
      }
      await stx.tx
        .update(payments)
        .set({
          state: 'cancelling',
          reason: 'cancelled',
          formValues: null,
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(eq(payments.id, payment.id))
      return at(command, payment, 'cancelling', true)
    },
  })
}

// ---------------------------------------------------------------------------------------------
// Worker steps

/** One line of the fresh reading, as the worker hands it over (backend references). */
const FreshLineSchema = z.strictObject({
  pos: PosRefSchema,
  quantity: DecimalQuantitySchema,
  amountMinor: z.int(),
})

/**
 * `payment.price`: the fresh reading of the table, the provider's minimum, and whether the
 * connector records a tip on the close. `requested` → `priced`, or released with a reason.
 */
export function paymentPrice() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.price'),
      paymentId,
      /** Every line of the table's open POS bills, read now (a complete reading only). */
      lines: z.array(FreshLineSchema).max(2000),
      providerMinimumMinor: MinorSchema,
      /** The connector declares `recordTipOnClose`: a tip can reach the fiscal receipt. */
      tipAllowed: z.boolean(),
      /**
       * The connector declares `advanceDiscountOnClose` (D181): a party's prepayment can come off
       * the close as one discount. Absent is not.
       */
      advanceAllowed: z.boolean().default(false),
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockPayment(stx, { id: command.paymentId })
      if (locked === null) return refused(null, 'payment_missing')
      const { payment } = locked
      if (payment.state !== 'requested') return at(command, payment, payment.state, false)
      const picked = await stx.tx
        .select({
          posLineRef: paymentLines.posLineRef,
          quantity: paymentLines.quantity,
          posAmountMinor: paymentLines.posAmountMinor,
        })
        .from(paymentLines)
        .where(eq(paymentLines.paymentId, payment.id))
      const fresh = new Map(command.lines.map((line) => [line.pos, line]))
      // A pay-first payment's lines are not on the POS yet: priced at Send from its menu (the
      // newest price read from the POS; rule 5), never from a reading.
      const changed =
        payment.kind === 'on_bill' &&
        picked.some((line) => {
          const now = line.posLineRef === null ? undefined : fresh.get(line.posLineRef)
          return (
            now === undefined ||
            !sameQuantity(now.quantity, line.quantity) ||
            now.amountMinor !== line.posAmountMinor
          )
        })
      const releaseFor = async (reason: PaymentEndReason) => {
        await release(stx, payment, reason)
        return at(command, payment, 'released', true)
      }
      // Only the picked lines are compared here: the bill-level checks (a part-paid bill, a whole-bill
      // discount) are made at `pay.start` only; a bill changed since is for #111's check of the moved lines.
      if (changed || picked.length === 0) return releaseFor('bill_changed')
      // An advance the POS can no longer take off the close (D181): nothing to hold for.
      if (payment.advanceMinor > 0 && !command.advanceAllowed) {
        return releaseFor('paying_not_offered')
      }
      const floor = Math.max(
        readPayingSettings(stx.venue.settings).minCardMinor ?? 0,
        command.providerMinimumMinor,
        1,
      )
      if (payment.sharedMinor !== null) {
        // A group payment (#543) has no card of its own: it gathers its guests' holds from here.
        // Its amount is the shared amount until the holds cover it with their tips.
        if (payment.sharedMinor < floor) return releaseFor('below_minimum')
        await stx.tx
          .update(payments)
          .set({
            state: 'awaiting_guest',
            amountMinor: payment.sharedMinor,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
        await touchPaymentTables(stx, payment)
        return at(command, payment, 'awaiting_guest', true)
      }
      if (payment.tipMinor > 0 && !command.tipAllowed) return releaseFor('paying_not_offered')
      const amountMinor = holdAmountMinor(
        picked.map((line) => line.posAmountMinor),
        payment.tipMinor,
        payment.advanceMinor,
      )
      if (amountMinor === null || amountMinor < floor) return releaseFor('below_minimum')
      await stx.tx
        .update(payments)
        .set({ state: 'priced', amountMinor, ...stx.provenance, updatedAt: sql`now()` })
        .where(eq(payments.id, payment.id))
      return accepted(null, {
        details: { paymentId: payment.id, state: 'priced', changed: true, amountMinor },
      })
    },
  })
}

/**
 * `payment.hold_created`: the provider made the hold. `priced` → `awaiting_guest` with the form's
 * values and the deadlines; a payment the guest cancelled meanwhile keeps only the provider's
 * reference, for the worker to release it. So does one whose capture was stopped meanwhile (#1290):
 * its card form never opens, since the card would never be charged.
 */
export function paymentHoldCreated() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.hold_created'),
      paymentId,
      providerPaymentRef: ProviderRefTextSchema,
      formValues: FormValuesSchema,
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockPayment(stx, { id: command.paymentId })
      if (locked === null) return refused(null, 'payment_missing')
      const { payment } = locked
      if (payment.sharedMinor !== null) return refused(null, 'group_payment')
      if (
        payment.providerPaymentRef !== null &&
        payment.providerPaymentRef !== command.providerPaymentRef
      ) {
        return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
      }
      const stopped = payment.state === 'priced' ? await stoppedWhy(stx, payment.id) : null
      if (stopped !== null) {
        await stx.tx
          .update(payments)
          .set({
            state: 'cancelling',
            reason: stopped,
            providerPaymentRef: command.providerPaymentRef,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
        return at(command, payment, 'cancelling', true)
      }
      if (payment.state === 'priced') {
        const now = (await stx.dbNow()).getTime()
        await stx.tx
          .update(payments)
          .set({
            state: 'awaiting_guest',
            providerPaymentRef: command.providerPaymentRef,
            formValues: command.formValues,
            confirmBy: new Date(now + PAYMENT_CONFIRM_MS),
            sessionEndsAt: new Date(now + PAYMENT_SESSION_MS),
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
        return at(command, payment, 'awaiting_guest', true)
      }
      if (payment.state === 'cancelling' && payment.providerPaymentRef === null) {
        await stx.tx
          .update(payments)
          .set({
            providerPaymentRef: command.providerPaymentRef,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
        return at(command, payment, 'cancelling', true)
      }
      return at(command, payment, payment.state, false)
    },
  })
}

/**
 * `payment.check`: the provider's reading of the payment, after `pay.returned` or a notice. A hold
 * for exactly the amount → `held`. A payment the provider cancelled → released. Past the deadline
 * → `cancelling`. Anything else stays: whichever of the notice and `pay.returned` comes second
 * finds the payment held and changes nothing. A hold that lands while paying is stopped is never to
 * be charged (#1290, D214), recorded here so that no capture can come between.
 */
export function paymentCheck() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.check'),
      paymentId,
      /** The provider's reading, restated (`ProviderPayment`). */
      reading: z.strictObject({
        ref: ProviderRefTextSchema,
        status: z.enum(['awaiting_guest', 'held', 'captured', 'released', 'failed']),
        needsGuestAction: z.boolean(),
        currency: z.string().regex(/^[A-Z]{3}$/),
        amountMinor: MinorSchema,
        heldMinor: MinorSchema,
        captureBefore: z.iso.datetime({ offset: true }).nullable(),
        threeDs: CodeSchema.nullable(),
        authorisationCode: z.string().min(1).max(64).nullable(),
      }),
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockPayment(stx, { id: command.paymentId })
      if (locked === null) return refused(null, 'payment_missing')
      const { payment } = locked
      if (payment.sharedMinor !== null) return refused(null, 'group_payment')
      if (payment.state !== 'awaiting_guest') return at(command, payment, payment.state, false)
      const read = command.reading
      if (payment.providerPaymentRef !== read.ref) {
        return refused(null, 'payment_mismatch', { reason: 'another_provider_payment' })
      }
      if (
        read.status === 'held' &&
        read.heldMinor === payment.amountMinor &&
        read.amountMinor === payment.amountMinor &&
        read.currency === payment.currency
      ) {
        // The wait for a payment table starts here (design §6, #111).
        const heldAt = (await stx.dbNow()).getTime()
        await stx.tx
          .update(payments)
          .set({
            state: 'held',
            queueEndsAt: new Date(heldAt + PAYMENT_QUEUE_MS),
            formValues: null,
            captureBefore: read.captureBefore === null ? null : new Date(read.captureBefore),
            threeDsResult: read.threeDs,
            authorisationCode: read.authorisationCode,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
        await logPayment(stx, payment, 'held')
        await stopHeldWhilePaused(stx, payment, payment)
        return at(command, payment, 'held', true)
      }
      if (read.status === 'released') {
        await release(stx, payment, 'expired')
        return at(command, payment, 'released', true)
      }
      // Not held (yet): the deadlines decide (design §6). While the guest can still act, the
      // confirm deadline stretches to the session's end (#378): the bank asks for a step, or the
      // card form stands open after a refused attempt (a failed authentication, a decline) that
      // the guest has just made and may try again. A payment nobody touched reads neither way and
      // is released at the confirm deadline.
      const guestCanAct = read.needsGuestAction || read.status === 'failed'
      const now = (await stx.dbNow()).getTime()
      const sessionOver = payment.sessionEndsAt !== null && now >= payment.sessionEndsAt.getTime()
      const confirmOver = payment.confirmBy !== null && now >= payment.confirmBy.getTime()
      if (sessionOver || (confirmOver && !guestCanAct)) {
        await stx.tx
          .update(payments)
          .set({
            state: 'cancelling',
            reason: 'expired',
            formValues: null,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
        return at(command, payment, 'cancelling', true)
      }
      if (confirmOver && guestCanAct && payment.sessionEndsAt !== null) {
        await stx.tx
          .update(payments)
          .set({ confirmBy: payment.sessionEndsAt, ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(payments.id, payment.id))
      }
      return at(command, payment, 'awaiting_guest', false)
    },
  })
}

/**
 * `payment.settle`: the worker releases a payment that holds nothing at the provider (any more):
 * a cancel it carried out, or a hold the provider refused. Only from the states named. A payment
 * whose close was attempted is never released (#111), unless a manager or owner answered "No
 * receipt"; one whose lines could not move back settles `stranded`. Its "release refused" alert, open
 * where the provider refused an earlier cancel of a card form with nothing held, closes (#1215).
 */
export function paymentSettle() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.settle'),
      paymentId,
      from: z.enum(['priced', 'cancelling']),
      reason: CodeSchema,
      /** The provider's refusal to make the hold, kept in the Log beside the reason. */
      code: CodeSchema.optional(),
    }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockPayment(stx, { id: command.paymentId }, PAYMENT_RELEASE_REFUSED_KIND)
      if (locked === null) return refused(null, 'payment_missing')
      const { payment, openAlertId } = locked
      if (payment.state !== command.from) return at(command, payment, payment.state, false)
      // Money taken is never released (D202): only a manager's refund gives it back (D148).
      if (payment.capturedMinor !== null) return refused(null, 'payment_captured')
      const reason = payment.reason ?? command.reason
      // `stranded` comes only from `payment.undone`, which keeps the same rule itself;
      // `not_on_till` is a manager's answer that a pay-first sent order is not on the till (#113).
      const answered = reason === 'no_receipt' || reason === 'stranded' || reason === 'not_on_till'
      if (!answered && (await closeAttempted(stx, payment.id))) {
        return refused(null, 'close_attempted')
      }
      // A pay-first sent order entered on the POS, or that may have been: never released on its own.
      if (!answered && (await enterAttempted(stx, payment.id))) {
        return refused(null, 'enter_attempted')
      }
      // A group payment (#543) settles once every hold is let go (`share.hold_settle`).
      if (payment.sharedMinor !== null && (await shareHoldsPending(stx, payment.id))) {
        return refused(null, 'holds_pending')
      }
      const state = reason === 'stranded' ? 'stranded' : 'released'
      await release(stx, payment, reason, state, command.code)
      if (openAlertId !== null) await closePaymentAlert(stx, openAlertId)
      return at(command, payment, state, true)
    },
  })
}

/**
 * `payment.hold_unknown`: the hold's call was made before and its outcome is unknown (a timeout, a
 * server error, a worker that died after recording it, design §5.3, D127 3.15). The key is never
 * sent again: `priced` → `cancelling` with "Try again" (`hold_refused`), and the worker finds
 * whatever the call made by the payment's id and releases it. No card form reached a phone, so a
 * leftover payment at the provider holds nothing.
 */
export function paymentHoldUnknown() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.hold_unknown'), paymentId }),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockPayment(stx, { id: command.paymentId })
      if (locked === null) return refused(null, 'payment_missing')
      const { payment } = locked
      if (payment.sharedMinor !== null) return refused(null, 'group_payment')
      if (payment.state !== 'priced') return at(command, payment, payment.state, false)
      await stx.tx
        .update(payments)
        .set({
          state: 'cancelling',
          reason: 'hold_refused',
          ...stx.provenance,
          updatedAt: sql`now()`,
        })
        .where(eq(payments.id, payment.id))
      await logPayment(stx, payment, 'cancelling', 'hold_refused')
      return at(command, payment, 'cancelling', true)
    },
  })
}

/** The POS and provider writes a payment records (D127 3.9; #111 adds the POS's and capture). */
export const PAYMENT_STEP_NAMES = [
  'createHold',
  'findByPaymentId',
  'release',
  'isolateLines',
  'undoIsolate',
  'payAndClose',
  'capture',
  // Pay-first (#113): the sent order entered on a payment table.
  'addLines',
  // The venue's electronic receipt (#186): the POS issued it, or Restro sent the POS's file.
  // Its answer is a code (`pos_sent`, `file_sent`, `not_issued`, `send_failed`), never an address.
  'receiptEmail',
  // The empty bill an undone payment left on its payment table, closed there (#1465).
  'closePaymentBill',
  // A prepayment's receipt (#585; D175): its sale on the POS, made once.
  'issueReceipt',
  // No call: the lines a `not_charged` payment left on its payment table, as they were read there,
  // kept once (#1290). Its answer is that table's id.
  'linesLeft',
] as const

/** The steps whose `attempting` row may name, as its answer, the POS bill the call is about. */
const BILL_NAMING_STEPS: readonly string[] = ['payAndClose', 'undoIsolate', 'closePaymentBill']

/**
 * The POS writes a payment makes once: a second `attempting` is refused (#113). A payment that left
 * the guests' own table closes once more, on its payment table (D221, `closeTried`).
 */
const ONCE_STEPS: readonly string[] = ['payAndClose', 'addLines', 'issueReceipt']

/**
 * True once a pay-first payment's sent order may be on the POS (#113): its `addLines` landed, or its
 * outcome is not known. A refused `addLines` wrote nothing.
 */
export async function enterAttempted(stx: ServiceTx, id: string): Promise<boolean> {
  const steps = await stx.tx
    .select({ outcome: paymentSteps.outcome })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, id), eq(paymentSteps.step, 'addLines')))
    .orderBy(desc(paymentSteps.seq))
  const [latest] = steps
  return (
    latest?.outcome === 'attempting' ||
    steps.some((step) => step.outcome === 'done' || step.outcome === 'unknown')
  )
}

/**
 * True while a hold of the group payment may still stand at the provider (#543): one not final, or
 * one Restro lost access to before it was let go (`isAccessLostHold`).
 */
export async function shareHoldsPending(stx: ServiceTx, id: string): Promise<boolean> {
  const holds = await stx.tx
    .select({ state: paymentHolds.state })
    .from(paymentHolds)
    .where(eq(paymentHolds.paymentId, id))
  return holds.some(
    ({ state }) => (!isFinalHold(state) && state !== 'requested') || isAccessLostHold(state),
  )
}

/**
 * True once the payment's money is the venue's: `captured`, or taken before a close that is not
 * proven (D202: `unconfirmed` with what was taken), which a manager may refund (D148) as any other.
 */
export function moneyTaken(payment: {
  readonly state: string
  readonly capturedMinor: number | null
}): boolean {
  return (
    payment.state === 'captured' ||
    (payment.state === 'unconfirmed' && payment.capturedMinor !== null)
  )
}

/** `moneyTaken` as a condition on `payments` rows. */
export const moneyTakenSql = () =>
  sql`(${payments.state} = 'captured' or (${payments.state} = 'unconfirmed' and ${payments.capturedMinor} is not null))`

/**
 * True once a capture of the payment, or of one of its holds (#543), was attempted: from then on the
 * last check is never run again (D202: the money is taken between the check and the close).
 */
export async function captureAttempted(stx: ServiceTx, id: string): Promise<boolean> {
  const [step] = await stx.tx
    .select({ seq: paymentSteps.seq })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, id), eq(paymentSteps.step, 'capture')))
    .limit(1)
  return step !== undefined
}

/**
 * `payment.step`: one POS or provider write, recorded `attempting` before the call and with its outcome
 * after (append-only, D127 3.9). The answer is a short code, never the provider's response; the
 * form's values never go here. A move back's `attempting` row carries the lines it moves (#153); a
 * close's `attempting` row carries, as its answer, the POS reference of the bill it closes, so a
 * closed bill can later be told for this close's (D127's third proof, backend only: rule 3). So does a
 * move back's: the bill it empties is the one Restro may close on the payment table (#1465).
 *
 * `linesLeft` is no call (#1290): what a `not_charged` payment left on its payment table, kept once
 * while it is not proven back. The table is kept with it, from the payment itself, because another
 * payment may free it before the lines are back.
 *
 * No lines are moved to a payment table once the payment is past it (`payment_moved_on`, #1510): it is
 * undone, or a manager was asked, and both went by whether its lines may have moved.
 *
 * No capture is attempted while paying is stopped at the card's account (`paying_stopped`, #1290,
 * D214), again under the same key included: a pause that lands between the worker's look at the
 * account and this step lets no charge through. The worker then records the payment as never to be
 * charged, or waits where it may not be (a bill closed on the POS, a booking).
 */
export function paymentStep() {
  return defineCommand({
    schema: z
      .strictObject({
        type: z.literal('payment.step'),
        paymentId,
        /** A group payment's hold the provider step is for (#543): its own provider payment. */
        holdId: idSchema('ph').nullable().default(null),
        step: z.enum(PAYMENT_STEP_NAMES),
        outcome: z.enum(['attempting', 'done', 'refused', 'unknown']),
        answer: PosRefSchema.nullable(),
        idempotencyKey: ProviderRefTextSchema,
        lines: PaymentStepLinesSchema.nullable().default(null),
        /**
         * The provider's own id of the call this step answers (#1290): backend only, for its support.
         * None before the call, and none where no answer came. One in another shape is left out: the
         * step matters more.
         */
        requestId: RefusalRequestIdSchema.nullable().catch(null).default(null),
        /**
         * The provider account the hold is about to be asked at (#1287), kept on the payment, and on
         * the guest's own hold in a group payment (#1290). Backend only (rule 3): no refusal, Log
         * line or answer names it.
         */
        providerAccountRef: ProviderRefTextSchema.nullable().default(null),
      })
      .refine(
        (command) =>
          command.answer === null ||
          CodeSchema.safeParse(command.answer).success ||
          (BILL_NAMING_STEPS.includes(command.step) && command.outcome === 'attempting'),
        {
          message:
            'an answer is a code; only a close or a move back, before the call, names its bill',
        },
      )
      .refine(
        (command) =>
          command.lines === null ||
          (command.step === 'undoIsolate' && command.outcome === 'attempting') ||
          command.step === 'linesLeft',
        { message: 'lines go only on a move back, before the call, or on what was left' },
      )
      .refine(
        (command) =>
          command.step !== 'linesLeft' ||
          (command.outcome === 'done' && command.answer === null && command.lines !== null),
        { message: 'what was left is its lines and nothing else' },
      )
      .refine(
        (command) =>
          command.providerAccountRef === null ||
          (command.step === 'createHold' && command.outcome === 'attempting'),
        { message: 'an account goes only on a hold, before the call' },
      ),
    origins: ['worker'],
    idempotency: 'by_state',
    async handle(stx, command) {
      // Locked: two runs that both try to start a close or an entry are taken one at a time.
      const [payment] = await stx.tx
        .select({
          id: payments.id,
          providerKind: payments.providerKind,
          providerAccountRef: payments.providerAccountRef,
          state: payments.state,
          reason: payments.reason,
          linesBackAt: payments.linesBackAt,
          paymentTableId: payments.paymentTableId,
          kind: payments.kind,
          reservationId: payments.reservationId,
        })
        .from(payments)
        .where(and(eq(payments.id, command.paymentId), eq(payments.venueId, stx.venueId)))
        .for('update')
      if (payment === undefined) return refused(null, 'payment_missing')
      // The attempt and the record that reads whether one was made (`mayHaveMoved`) are under this one
      // lock: once a payment is undone or a manager is asked, no move is sent after all (#1510).
      const moving = command.step === 'isolateLines' && command.outcome === 'attempting'
      if (moving && !linesMayMove(payment)) {
        return refused(null, 'payment_moved_on', { state: payment.state })
      }
      const keepsLeft = command.step === 'linesLeft'
      if (
        keepsLeft &&
        (payment.state !== 'not_charged' ||
          payment.linesBackAt !== null ||
          payment.paymentTableId === null)
      ) {
        return refused(null, 'lines_not_awaited', { state: payment.state })
      }
      // The attempt and the record that forbids it (`payment.stop_capture`) are written under this
      // one lock, so exactly one of them comes first (#1290).
      const charging = command.step === 'capture' && command.outcome === 'attempting'
      if (
        charging &&
        ((await captureStopped(stx, payment.id)) || (await lateChargeStops(stx, payment)))
      ) {
        return refused(null, 'capture_stopped')
      }
      // One payment keeps to one account: a hold asked at another would leave the first out of sight.
      if (
        command.providerAccountRef !== null &&
        payment.providerAccountRef !== null &&
        payment.providerAccountRef !== command.providerAccountRef
      ) {
        return refused(null, 'provider_account_differs')
      }
      // Where the card is held: a group payment keeps each guest's own.
      let cardAccountRef = payment.providerAccountRef
      if (command.holdId !== null) {
        const [hold] = await stx.tx
          .select({
            state: paymentHolds.state,
            providerAccountRef: paymentHolds.providerAccountRef,
          })
          .from(paymentHolds)
          .where(and(eq(paymentHolds.id, command.holdId), eq(paymentHolds.paymentId, payment.id)))
        if (hold === undefined) return refused(null, 'payment_missing', { reason: 'hold_missing' })
        cardAccountRef = hold.providerAccountRef ?? cardAccountRef
        // A hold is asked of the provider only while it is still asked for: a hold withdrawn or
        // let go before the call is never made, so it holds nothing (#543).
        if (
          command.step === 'createHold' &&
          command.outcome === 'attempting' &&
          hold.state !== 'requested'
        ) {
          return refused(null, 'hold_not_requested', { state: hold.state })
        }
      }
      if (
        charging &&
        (await payingStoppedAt(stx, {
          providerKind: payment.providerKind,
          providerAccountRef: cardAccountRef,
        }))
      ) {
        return refused(null, 'paying_stopped')
      }
      if (keepsLeft || (command.outcome === 'attempting' && ONCE_STEPS.includes(command.step))) {
        // A close is sent once, a prepayment's receipt sale once even after a refusal (#585: the
        // till owes it then); an entry once unless the POS refused it (nothing written). A run
        // that finds another's attempt backs off before it calls the POS (#113).
        const [latest] = await stx.tx
          .select({ outcome: paymentSteps.outcome })
          .from(paymentSteps)
          .where(and(eq(paymentSteps.paymentId, payment.id), eq(paymentSteps.step, command.step)))
          .orderBy(desc(paymentSteps.seq))
          .limit(1)
        const over =
          command.step === 'addLines'
            ? latest?.outcome === 'refused'
            : // The POS refused the close on the guests' own table, as the bill had changed, and the
              // payment left it: the close on its payment table is another one (D221).
              command.step === 'payAndClose' && !(await closeTried(stx, payment.id))
        if (latest !== undefined && !over) {
          return refused(null, 'step_attempted', { step: command.step })
        }
      }
      // The first hold's account is the payment's (#1290). A group payment that asked for a card
      // before its account was kept stays without one: nobody can tell where that card is held.
      const keeps =
        command.providerAccountRef !== null &&
        payment.providerAccountRef === null &&
        (command.holdId === null || !(await holdAsked(stx, payment.id)))
      if (command.holdId !== null && command.providerAccountRef !== null) {
        await stx.tx
          .update(paymentHolds)
          .set({
            providerAccountRef: command.providerAccountRef,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(paymentHolds.id, command.holdId))
      }
      if (keeps) {
        await stx.tx
          .update(payments)
          .set({
            providerAccountRef: command.providerAccountRef,
            ...stx.provenance,
            updatedAt: sql`now()`,
          })
          .where(eq(payments.id, payment.id))
      }
      await stx.tx.insert(paymentSteps).values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: payment.id,
        holdId: command.holdId,
        step: command.step,
        outcome: command.outcome,
        answer: keepsLeft ? payment.paymentTableId : command.answer,
        requestId: command.outcome === 'attempting' ? null : command.requestId,
        idempotencyKey: command.idempotencyKey,
        lines: command.lines,
        ...stx.provenance,
      })
      await logLateStep(stx, payment.id, command)
      return accepted(null, { details: { paymentId: payment.id } })
    },
  })
}

/** True while the payment's lines may still be moved to its payment table: nothing ended it. */
const linesMayMove = (payment: Pick<PaymentRow, 'state' | 'reason'>): boolean =>
  payment.state === 'queued' ||
  payment.state === 'checked' ||
  (payment.state === 'isolated' && !UNDONE_REASONS.includes(payment.reason ?? ''))

/** Whether a hold was ever asked for at the provider for this payment, any guest's included. */
async function holdAsked(stx: ServiceTx, id: string): Promise<boolean> {
  const [asked] = await stx.tx
    .select({ seq: paymentSteps.seq })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, id), eq(paymentSteps.step, 'createHold')))
    .limit(1)
  return asked !== undefined
}

/**
 * True when a prepayment's capture may not begin, as an earlier one of its booking was charged after
 * all (#1290). The booking's row is locked as the late answer locks it (`late-answer.ts`), so one of
 * the two comes first: this reads the charge, or the charge finds the capture begun.
 */
async function lateChargeStops(
  stx: ServiceTx,
  payment: {
    readonly id: string
    readonly kind: string
    readonly reservationId: string | null
  },
): Promise<boolean> {
  if (payment.kind !== 'prepayment' || payment.reservationId === null) return false
  await lockReservation(stx, payment.reservationId)
  return chargedBeforeThis(stx.tx, stx.venueId, payment.reservationId, payment.id)
}
