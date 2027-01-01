// Where a payment that takes the guests' whole bill stands (ticket #1465, D221), read from its own
// `wholeBill` steps: the payment has no payment table while it is on the guests' own table, so the
// steps are what says so. Only `payment.whole_bill` and `payment.closed` write them, under the
// payment's lock, so a run that died and an old worker see one truth. What is decided is in
// `whole-bill.ts`.

import { paymentSteps, type ReadTx } from '@restro/db'
import { and, asc, eq, gt } from 'drizzle-orm'

import type { ServiceTx } from './definition'
import { WHOLE_BILL_STEP } from './whole-bill'

/** What this read needs: a command's transaction, or the worker's own read. */
interface StepReads {
  readonly tx: Pick<ReadTx, 'select'>
}

/** The POS's answer that the bill is not as it was read, which makes the payment leave it. */
export const WHOLE_BILL_CHANGED = 'bill_changed'

/**
 * - `none`: the payment never took the guests' bill: it goes over a payment table.
 * - `own`: it closes `bill`, the POS's own id, on the guests' own table.
 * - `left`: it was there, the money is taken, and the bill had changed before the close: the lines
 *   it paid go to a payment table and are closed there. It never goes back.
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
