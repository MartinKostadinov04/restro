// Closing a bill whose items were all paid from the phones, the database's part (ticket #1465,
// D221). What to do is decided in `emptied-bill.ts`; `reading.record` asks here for the facts under
// its locks and carries the answer out in the same transaction:
//
// - `close`: takes the table's `order_slot` lease, counts the try in the stored bill and records the
//   attempt as a step of the last payment that emptied it. The worker then makes the call outside
//   any transaction and `bill.close_ended` records the answer and gives the lease back. A call that
//   never left, or met a busy POS, gives its try back too.
// - `staff`: one alert each time the bill was emptied, and never two open ones: its subject is the
//   bill's own id. It goes away when a person presses Done, as a stranded payment's does.
//
// The lease is the one a Send and a payment's turn take, so no order and no payment of Restro's
// writes to the table while the call is in the air. Its holder is a payment that is over
// (`payment.turn` refuses a payment that is not moving, and a sweep of the orders' slots frees a
// lease that ran out), so nothing but this module acts on it. It outlasts the call's own time limit
// (`send-timings.ts`). A call that got no answer may still land after the lease is gone, on a bill an
// order has joined meanwhile: that is safe only because the POS never closes a bill that holds a line
// (`closeEmptyBill` in the connector contract).

import {
  alerts,
  billReadings,
  pauses,
  paymentLines,
  paymentSteps,
  payments,
  sentOrders,
} from '@restro/db'
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { idSchema, newId, type PaymentId } from '../ids'
import { BILL_TO_CLOSE_KIND } from './alert-rules'
import { parseStoredBills, type StoredBill } from './bill'
import { isFinalPaymentState } from './capture-state'
import { defineCommand, type ServiceTx } from './definition'
import {
  CLOSE_EMPTY_BILL_STEP,
  decideEmptiedBill,
  type EmptiedBillCloses,
  type EmptiedBillDecision,
  NO_TRY_ANSWERS,
  type PaymentStanding,
  paymentStanding,
} from './emptied-bill'
import { type LeaseKey, releaseLease, takeLease } from './leases'
import { accepted, refused } from './results'
import { closeLeaseSeconds } from './send-timings'
import { ORDER_UNCONFIRMED_CAUSE } from './sent-order'
import { tookWholeBill } from './whole-bill-route'

/** What became of a try, as `bill.close_ended` records it. */
export const BILL_CLOSE_OUTCOMES = ['done', 'refused', 'unknown'] as const

/** A table's write slot: the one a Send and a payment's turn take. */
const slotOf = (tableId: string): LeaseKey => ({ scope: 'order_slot', key: tableId })

/** A visit and its table, as `reading.record` holds them. */
export interface OpenVisit {
  readonly id: string
  readonly openedAt: Date
}

/** One bill of the reading with what decides about it. */
export interface TouchedBill {
  readonly bill: StoredBill
  /** What the row keeps of it for the next reading; undefined where no payment touched it. */
  readonly closing: StoredBill['closing']
  readonly takenBy: readonly PaymentStanding[]
  /** The last payment that took lines from it and was charged: the try is recorded on it. */
  readonly paidBy: PaymentId | null
}

/**
 * Which of the reading's bills payments took lines from, in this visit. The lines are found by the
 * POS's own references: those the bill held at the last complete reading, those it was known to have
 * lost before, and those it holds now. The payment may belong to another table's visit: linked tables
 * are paid together (D160), and `payment_lines.table_id` is the table the line was on.
 */
export async function touchedBills(
  stx: ServiceTx,
  tableId: string,
  visit: OpenVisit,
  before: { readonly readAt: Date; readonly bills: readonly StoredBill[] } | null,
  bills: readonly StoredBill[],
): Promise<TouchedBill[]> {
  // A row older than the visit is about other guests.
  const known = new Map(
    before !== null && before.readAt >= visit.openedAt
      ? before.bills.map((bill) => [bill.id, bill])
      : [],
  )
  const refsOf = (bill: StoredBill): string[] => {
    const last = known.get(bill.id)
    const refs = [
      ...bill.lines.map((line) => line.pos),
      ...(last?.lines.map((line) => line.pos) ?? []),
      ...(last?.closing?.taken ?? []),
    ]
    return [...new Set(refs)]
  }
  const asked = [...new Set(bills.flatMap(refsOf))]
  const rows =
    asked.length === 0
      ? []
      : await stx.tx
          .select({
            ref: paymentLines.posLineRef,
            id: payments.id,
            state: payments.state,
            capturedMinor: payments.capturedMinor,
            linesBackAt: payments.linesBackAt,
            paymentTableId: payments.paymentTableId,
          })
          .from(paymentLines)
          .innerJoin(payments, eq(payments.id, paymentLines.paymentId))
          .where(
            and(
              eq(paymentLines.venueId, stx.venueId),
              eq(paymentLines.tableId, tableId),
              inArray(paymentLines.posLineRef, asked),
              gte(payments.createdAt, visit.openedAt),
            ),
          )
          .orderBy(payments.settledAt, payments.id)
  return bills.map((bill) => {
    // A bill that holds a line again starts over: it is another emptying.
    const kept = bill.lines.length > 0 ? undefined : known.get(bill.id)?.closing
    const refs = new Set(refsOf(bill))
    const mine = rows.filter((row) => row.ref !== null && refs.has(row.ref))
    if (mine.length === 0) return { bill, closing: undefined, takenBy: [], paidBy: null }
    const standings = new Map(mine.map((row) => [row.id, paymentStanding(row)]))
    const paid = mine.filter((row) => standings.get(row.id) === 'paid')
    return {
      bill,
      closing: {
        taken: [...new Set(mine.flatMap((row) => (row.ref === null ? [] : [row.ref])))].sort(),
        tries: kept?.tries ?? 0,
        asked: kept?.asked ?? false,
      },
      takenBy: [...standings.values()],
      paidBy: (paid.at(-1)?.id as PaymentId | undefined) ?? null,
    }
  })
}

/** What the visit's orders say about closing its bills. */
export interface OpenOrders {
  /** One waits or is on its way. */
  readonly orderOpen: boolean
  /** One is unconfirmed and nobody has dealt with it. */
  readonly orderUnconfirmed: boolean
}

/**
 * The orders of this visit that are not settled: one that waits or is on its way, and one that is
 * unconfirmed and nobody has dealt with (its pause still stands and no reading has shown it on a
 * bill). One the POS holds for a waiter's approval is not among them: it reached the POS, its state
 * never changes again, and the POS refuses to close a bill that holds it.
 */
export async function openOrders(
  stx: ServiceTx,
  tableId: string,
  sittingId: string,
): Promise<OpenOrders> {
  const rows = await stx.tx
    .selectDistinct({ unconfirmed: sql<boolean>`${sentOrders.state} = 'unconfirmed'` })
    .from(sentOrders)
    .where(
      and(
        eq(sentOrders.sittingId, sittingId),
        or(
          inArray(sentOrders.state, ['waiting', 'sending', 'checking']),
          and(
            eq(sentOrders.state, 'unconfirmed'),
            isNull(sentOrders.matchedLines),
            sql`exists (select 1 from ${pauses} where ${pauses.scope} = 'table'
              and ${pauses.targetId} = ${tableId} and ${pauses.cause} = ${ORDER_UNCONFIRMED_CAUSE}
              and ${pauses.liftedAt} is null)`,
          ),
        ),
      ),
    )
  return {
    orderOpen: rows.some((row) => !row.unconfirmed),
    orderUnconfirmed: rows.some((row) => row.unconfirmed),
  }
}

/** The tries at closing guests' bills of this table since the visit opened, oldest first. */
async function triesOf(
  stx: ServiceTx,
  tableId: string,
  visit: OpenVisit,
): Promise<
  { readonly paymentId: string; readonly outcome: string; readonly answer: string | null }[]
> {
  return await stx.tx
    .select({
      paymentId: paymentSteps.paymentId,
      outcome: paymentSteps.outcome,
      answer: paymentSteps.answer,
    })
    .from(paymentSteps)
    .where(
      and(
        eq(paymentSteps.venueId, stx.venueId),
        or(
          eq(paymentSteps.step, CLOSE_EMPTY_BILL_STEP),
          // A payment that closed the guests' whole bill on their own table (D221).
          and(
            eq(paymentSteps.step, 'payAndClose'),
            inArray(
              paymentSteps.paymentId,
              stx.tx
                .select({ id: payments.id })
                .from(payments)
                .where(and(eq(payments.tableId, tableId), tookWholeBill(stx.tx))),
            ),
          ),
        ),
        gte(paymentSteps.at, visit.openedAt),
        inArray(
          paymentSteps.paymentId,
          stx.tx
            .select({ id: paymentLines.paymentId })
            .from(paymentLines)
            .innerJoin(payments, eq(payments.id, paymentLines.paymentId))
            .where(
              and(
                eq(paymentLines.venueId, stx.venueId),
                eq(paymentLines.tableId, tableId),
                gte(payments.createdAt, visit.openedAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(paymentSteps.seq)
}

/** What Restro's own tries say of the table's bills in this visit. */
export interface OwnCloses {
  /** Restro asked the POS to close a bill of this table in this visit. */
  readonly any: boolean
  /** The bills whose last try the POS answered with "done", or did not answer. */
  readonly mayHaveClosed: ReadonlySet<string>
}

export async function ownCloses(
  stx: ServiceTx,
  tableId: string,
  visit: OpenVisit,
): Promise<OwnCloses> {
  const last = new Map<string, string>()
  const asking = new Map<string, string>()
  for (const step of await triesOf(stx, tableId, visit)) {
    if (step.outcome === 'attempting') {
      if (step.answer === null) continue
      asking.set(step.paymentId, step.answer)
      last.set(step.answer, 'attempting')
    } else {
      const bill = asking.get(step.paymentId)
      if (bill !== undefined) last.set(bill, step.outcome)
    }
  }
  return {
    any: last.size > 0,
    mayHaveClosed: new Set([...last].filter(([, how]) => how !== 'refused').map(([bill]) => bill)),
  }
}

/** One bill with its decision. */
export interface DecidedBill extends TouchedBill {
  readonly decision: EmptiedBillDecision
}

/** Asks `decideEmptiedBill` for each bill. Only one call is made at a time: the slot is the table's. */
export function decideBills(
  touched: readonly TouchedBill[],
  facts: OpenOrders & { readonly closes: EmptiedBillCloses; readonly slotFree: boolean },
): DecidedBill[] {
  let slotFree = facts.slotFree
  return touched.map((one) => {
    const decision = decideEmptiedBill({
      complete: true,
      lines: one.bill.lines.length,
      takenBy: one.takenBy,
      orderOpen: facts.orderOpen,
      orderUnconfirmed: facts.orderUnconfirmed,
      asked: one.closing?.asked ?? false,
      slotFree,
      closes: facts.closes,
      tries: one.closing?.tries ?? 0,
    })
    if (decision.do === 'close') slotFree = false
    return { ...one, decision }
  })
}

/** A try the worker is to make now, holding the table's slot. */
export interface StartedClose {
  readonly billId: string
  readonly paymentId: string
  readonly fence: number
}

/** Takes the table's slot for one try; null when something else has it after all. */
export async function startClose(
  stx: ServiceTx,
  tableId: string,
  one: DecidedBill,
): Promise<StartedClose | null> {
  if (one.paidBy === null) return null
  const lease = await takeLease(stx, {
    ...slotOf(tableId),
    holder: one.paidBy,
    seconds: closeLeaseSeconds(),
  })
  if (!lease.taken) return null
  return { billId: one.bill.id, paymentId: one.paidBy, fence: lease.fence }
}

/** The step that says a try began: what a later reading and a restarted worker know it by. */
export async function recordTry(stx: ServiceTx, started: StartedClose): Promise<void> {
  await recordStep(stx, started.paymentId, 'attempting', started.billId)
}

/** Uncounts the try the last reading counted for this bill: it was none (`NO_TRY_ANSWERS`). */
async function giveTryBack(stx: ServiceTx, tableId: string, billId: string | null): Promise<void> {
  stx.rows.claim('bill_reading', [tableId])
  const [row] = await stx.tx
    .select({ bills: billReadings.bills })
    .from(billReadings)
    .where(eq(billReadings.tableId, tableId))
    .for('update')
  const bills = parseStoredBills(row?.bills ?? [])
  const counted = (bill: StoredBill) => bill.id === billId && (bill.closing?.tries ?? 0) > 0
  if (!bills.some(counted)) return
  await stx.tx
    .update(billReadings)
    .set({
      bills: bills.map((bill) =>
        bill.closing !== undefined && counted(bill)
          ? { ...bill, closing: { ...bill.closing, tries: bill.closing.tries - 1 } }
          : bill,
      ),
      ...stx.provenance,
    })
    .where(eq(billReadings.tableId, tableId))
}

async function recordStep(
  stx: ServiceTx,
  paymentId: string,
  outcome: 'attempting' | (typeof BILL_CLOSE_OUTCOMES)[number],
  answer: string | null,
): Promise<void> {
  stx.rows.claim('payment', [paymentId])
  await stx.tx.insert(paymentSteps).values({
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    paymentId,
    holdId: null,
    step: CLOSE_EMPTY_BILL_STEP,
    outcome,
    answer,
    lines: null,
    at: sql`clock_timestamp()`,
    ...stx.provenance,
  })
}

/**
 * Asks staff to close this bill at the till. An open task for it stands: there are never two. Whether
 * they were asked before is the caller's to know for a guests' bill (`closing.asked`). `stopped`: it
 * is the empty bill a stopped payment left on its payment table, which has its own words; nothing
 * fills that bill again, so a task of any age means they were asked.
 */
export async function askStaffToClose(
  stx: ServiceTx,
  bill: {
    readonly id: string
    /** The table it stands on: the guests', or the payment table. */
    readonly tableId: string
    readonly sittingId: string | null
    readonly stopped: boolean
  },
): Promise<boolean> {
  stx.rows.claim('alert', [`${BILL_TO_CLOSE_KIND}:${bill.id}`])
  const [earlier] = await stx.tx
    .select({ id: alerts.id })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.kind, BILL_TO_CLOSE_KIND),
        eq(alerts.subjectId, bill.id),
        bill.stopped ? undefined : isNull(alerts.doneAt),
      ),
    )
    .limit(1)
    .for('update')
  if (earlier !== undefined) return false
  const alertId = newId('al')
  await stx.tx.insert(alerts).values({
    id: alertId,
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    serviceDate: stx.serviceDate,
    kind: BILL_TO_CLOSE_KIND,
    audience: 'venue',
    subjectId: bill.id,
    permission: 'alerts.answer',
    details: { tableId: bill.tableId, ...(bill.stopped ? { stopped: true } : {}) },
    ...stx.provenance,
    updatedAt: sql`now()`,
  })
  const at = { tableId: bill.tableId, sittingId: bill.sittingId }
  await stx.log({ kind: 'bill.left_open', ...at, details: { billId: bill.id } })
  await stx.log({
    kind: 'alert.raised',
    ...at,
    reason: BILL_TO_CLOSE_KIND,
    details: { alertId },
  })
  return true
}

/**
 * `payment.bill_left`: the empty bill a stopped payment left on its payment table can't be closed by
 * Restro, so staff are asked to, once for that bill. Only where the payment is over, its items are back
 * on the guests' table and it still has the payment table: the alert says all three. The caller has
 * just read both tables.
 */
export function paymentBillLeft() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.bill_left'),
      paymentId: idSchema('py'),
      billId: idSchema('rd'),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      // Not locked: a payment comes after an alert in the lock order, and a final one changes only by
      // the worker's own step for it, which is the caller.
      const [payment] = await stx.tx
        .select({
          state: payments.state,
          capturedMinor: payments.capturedMinor,
          linesBackAt: payments.linesBackAt,
          paymentTableId: payments.paymentTableId,
          sittingId: payments.sittingId,
        })
        .from(payments)
        .where(and(eq(payments.id, command.paymentId), eq(payments.venueId, stx.venueId)))
      if (payment === undefined) return refused(null, 'payment_missing')
      if (
        payment.paymentTableId === null ||
        !isFinalPaymentState(payment.state) ||
        paymentStanding(payment) !== 'returned'
      ) {
        return refused(null, 'payment_moved_on', { state: payment.state })
      }
      const raised = await askStaffToClose(stx, {
        id: command.billId,
        tableId: payment.paymentTableId,
        sittingId: payment.sittingId,
        stopped: true,
      })
      return accepted(null, { details: { raised } })
    },
  })
}

/**
 * `bill.close_ended`: what the POS said to the try `reading.record` started, and the table's slot is
 * free again. It says nothing about the bill itself: only a reading does. Run after the lease ran out
 * it still records the answer, and leaves whoever holds the slot now, and the count of tries, alone.
 */
export function billCloseEnded() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('bill.close_ended'),
      tableId: idSchema('tb'),
      paymentId: idSchema('py'),
      fence: z.int().positive(),
      outcome: z.enum(BILL_CLOSE_OUTCOMES),
      /** The refusal's code, or why there was no answer. */
      answer: z
        .string()
        .regex(/^[a-z][a-z0-9_]{0,63}$/)
        .nullable(),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const freed = await releaseLease(stx, {
        ...slotOf(command.tableId),
        holder: command.paymentId,
        fence: command.fence,
      })
      const [last] = await stx.tx
        .select({ outcome: paymentSteps.outcome, billId: paymentSteps.answer })
        .from(paymentSteps)
        .where(
          and(
            eq(paymentSteps.paymentId, command.paymentId),
            eq(paymentSteps.step, CLOSE_EMPTY_BILL_STEP),
          ),
        )
        .orderBy(desc(paymentSteps.seq))
        .limit(1)
      // Only an open try gets an answer, once.
      if (last?.outcome === 'attempting') {
        if (freed.released && NO_TRY_ANSWERS.includes(command.answer ?? '')) {
          await giveTryBack(stx, command.tableId, last.billId)
        }
        await recordStep(stx, command.paymentId, command.outcome, command.answer)
      }
      return accepted(null, { details: { freed: freed.released } })
    },
  })
}
