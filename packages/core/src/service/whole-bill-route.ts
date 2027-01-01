// Where a payment that takes the guests' whole bill stands (ticket #1465, D221), read from its own
// `wholeBill` steps: the payment has no payment table while it is on the guests' own table, so the
// steps are what says so. `payment.whole_bill` writes the taken one and `leaveWholeBill`
// (`pay-route.ts`) the one that leaves, each under the payment's lock, so a run that died and an old
// worker see one truth. What is decided is in `whole-bill.ts`.

import { paymentLines, paymentSteps, payments, type ReadTx, sittings } from '@restro/db'
import { and, asc, eq, exists, gt, gte, isNotNull, isNull, lt, lte, not, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

import type { ServiceTx } from './definition'
import { WHOLE_BILL_STEP } from './whole-bill'

/** What this read needs: a command's transaction, or the worker's own read. */
interface StepReads {
  readonly tx: Pick<ReadTx, 'select'>
}

/** The POS's answer that the bill is not as it was read, which makes the payment leave it. */
export const WHOLE_BILL_CHANGED = 'bill_changed'
/** One card of several is short after another was charged, which makes the payment leave it too. */
export const WHOLE_BILL_SHORT = 'share_short'

/**
 * - `none`: the payment never took the guests' bill: it goes over a payment table.
 * - `own`: it closes `bill`, the POS's own id, on the guests' own table.
 * - `left`: it was there and money is taken, and then the bill had changed before the close, or one
 *   card of several was short: its lines go to a payment table and are closed there. It never goes
 *   back.
 */
export type WholeBillRoute =
  | { readonly route: 'none'; readonly bill: null }
  | { readonly route: 'own'; readonly bill: string }
  /** `leftSeq`: the step it left at. A close recorded after it is the one on the payment table. */
  | { readonly route: 'left'; readonly bill: string; readonly leftSeq: number }

/** The payment's route, from its steps. Read it under the payment's lock where it decides. */
export async function wholeBillRoute(stx: StepReads, paymentId: string): Promise<WholeBillRoute> {
  const steps = await stx.tx
    .select({ seq: paymentSteps.seq, outcome: paymentSteps.outcome, answer: paymentSteps.answer })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, paymentId), eq(paymentSteps.step, WHOLE_BILL_STEP)))
    .orderBy(asc(paymentSteps.seq))
  const bill = steps.find((step) => step.outcome === 'done')?.answer
  if (bill === undefined || bill === null) return { route: 'none', bill: null }
  const left = steps.find((step) => step.outcome === 'refused')
  return left === undefined ? { route: 'own', bill } : { route: 'left', bill, leftSeq: left.seq }
}

/**
 * True once the payment's close was attempted where it now stands: on the payment table for one that
 * left the guests' own table, whose refused close there is over (D221), else anywhere.
 */
export async function closeTried(stx: StepReads, paymentId: string): Promise<boolean> {
  const route = await wholeBillRoute(stx, paymentId)
  const [step] = await stx.tx
    .select({ seq: paymentSteps.seq })
    .from(paymentSteps)
    .where(
      and(
        eq(paymentSteps.paymentId, paymentId),
        eq(paymentSteps.step, 'payAndClose'),
        route.route === 'left' ? gt(paymentSteps.seq, route.leftSeq) : undefined,
      ),
    )
    .limit(1)
  return step !== undefined
}

/** True for a payment that took the guests' whole bill at some time, as a condition on its row. */
export const tookWholeBill = (tx: Pick<ReadTx, 'select'>) =>
  exists(
    tx
      .select({ seq: paymentSteps.seq })
      .from(paymentSteps)
      .where(and(eq(paymentSteps.paymentId, payments.id), eq(paymentSteps.step, WHOLE_BILL_STEP))),
  )

/**
 * True for a payment that left the guests' own table and whose close was tried since: its lines are
 * on the payment table and its close there was asked for, so nothing it paid stands on the guests'
 * bill any more. Moved and not yet tried, they may still be there. One that found no payment table
 * never left.
 */
const closedElsewhere = (tx: Pick<ReadTx, 'select'>) => {
  const left = alias(paymentSteps, 'left_step')
  return exists(
    tx
      .select({ seq: paymentSteps.seq })
      .from(paymentSteps)
      .innerJoin(left, eq(left.paymentId, paymentSteps.paymentId))
      .where(
        and(
          eq(paymentSteps.paymentId, payments.id),
          eq(paymentSteps.step, 'payAndClose'),
          eq(left.step, WHOLE_BILL_STEP),
          eq(left.outcome, 'refused'),
          gt(paymentSteps.seq, left.seq),
        ),
      ),
  )
}

/**
 * How long after a proven close the bill's lines still count as paid in a new visit at any table. A
 * reading taken before the close can still be saved into a visit opened since, and shows them as
 * they were. Reading jobs expire after 60 seconds, so none is that late. Not for longer: a POS may
 * give the same ids to the rows of another bill, as the simulated one does when it starts again.
 */
const CLOSED_LINES_STAND_MS = 5 * 60_000

/** That the POS proved this payment's own close, longer ago than `CLOSED_LINES_STAND_MS`. */
function closedSomeTimeAgo(tx: Pick<ReadTx, 'select'>) {
  return exists(
    tx
      .select({ seq: paymentSteps.seq })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.paymentId, payments.id),
          eq(paymentSteps.step, 'payAndClose'),
          eq(paymentSteps.outcome, 'done'),
          lte(paymentSteps.at, sql`now() - ${CLOSED_LINES_STAND_MS} * interval '1 millisecond'`),
        ),
      ),
  )
}

/**
 * The lines, by the POS's own refs (*backend*), that a payment on the guests' own bill has paid and
 * that may still stand there: its bill closes on the guests' table, so a captured payment's lines
 * are still on it until the next reading, and for longer where a manager said they close it on the
 * till. Nobody pays them again. On a payment table they have left the bill, so nothing is asked of
 * those, nor of a payment that left the guests' own table and was closed there. A payment given
 * back whole takes nothing off the bill.
 *
 * Asked of every open visit, and of every payment of the last service day whatever its visit: a
 * waiter who moves the bill to another table takes the lines with it. That holds only where the
 * POS keeps a line's own id when its bill moves. Once the close is proven the bill stands nowhere,
 * so outside its own visit such a payment counts only for `CLOSED_LINES_STAND_MS`.
 */
export async function linesPaidOnBill(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
): Promise<Set<string>> {
  const paid = and(
    eq(payments.venueId, venueId),
    eq(payments.state, 'captured'),
    lt(payments.refundedMinor, payments.capturedMinor),
    isNotNull(paymentLines.posLineRef),
    tookWholeBill(tx),
    not(closedElsewhere(tx)),
  )
  const openVisits = await tx
    .select({ ref: paymentLines.posLineRef })
    .from(sittings)
    .innerJoin(
      payments,
      and(eq(payments.tableId, sittings.tableId), eq(payments.sittingId, sittings.id)),
    )
    .innerJoin(paymentLines, eq(paymentLines.paymentId, payments.id))
    .where(and(eq(sittings.venueId, venueId), isNull(sittings.endedAt), paid))
  // In every time zone the running service day is at the earliest yesterday's date in UTC.
  const lastDay = await tx
    .select({ ref: paymentLines.posLineRef })
    .from(payments)
    .innerJoin(paymentLines, eq(paymentLines.paymentId, payments.id))
    .where(
      and(
        gte(payments.serviceDate, sql`(now() at time zone 'utc')::date - 1`),
        paid,
        not(closedSomeTimeAgo(tx)),
      ),
    )
  return new Set([...openVisits, ...lastDay].flatMap(({ ref }) => (ref === null ? [] : [ref])))
}

/** Records that the payment takes the guests' bill (`done`), or leaves it (`refused`). */
export async function recordWholeBill(
  stx: ServiceTx,
  paymentId: string,
  step: { readonly outcome: 'done' | 'refused'; readonly answer: string },
): Promise<void> {
  await stx.tx.insert(paymentSteps).values({
    tenantId: stx.tenantId,
    venueId: stx.venueId,
    paymentId,
    step: WHOLE_BILL_STEP,
    outcome: step.outcome,
    answer: step.answer,
    idempotencyKey: `${paymentId}:wholeBill:${step.outcome}`,
    lines: null,
    ...stx.provenance,
  })
}
