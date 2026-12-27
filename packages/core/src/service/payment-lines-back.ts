// The items a stopped payment left on its payment table (#1290, D213). A payment that ended
// `not_charged` with its items still there keeps them locked, so nobody pays for them while they are
// away. They are free again only once a reading of the POS shows them back on the guests'
// table: a waiter's "Moved back" proves nothing.
//
// The worker sends what it read; the rule is decided here, under the payment's locks. What was left
// was kept when the payment ended (`payment.step`, `linesLeft`): the POS may give a line a new
// reference as it moves, and what is left of a split line on the guests' table keeps the old one, so
// the references picked for the payment (`payment_lines`) prove nothing.

import { paymentSteps, payments } from '@restro/db'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema } from '../ids'
import { PAYMENT_STRANDED_KIND } from './alert-rules'
import { defineCommand, type ServiceTx } from './definition'
import { touchPaymentTables } from './group-pay'
import { holdsOf } from './group-payment'
import { chargedLate } from './late-answer'
import {
  closePaymentAlert,
  type PAYMENT_STEP_NAMES,
  PaymentStepLineSchema,
  type PaymentStepLines,
  PaymentStepLinesSchema,
  quantityKey,
} from './pay'
import { at, lockRoute, refusedLock } from './pay-route'
import { type LinesReading, logLinesChecked } from './payment-trace'
import { refused } from './results'

const LINES_LEFT: (typeof PAYMENT_STEP_NAMES)[number] = 'linesLeft'

/** What the payment left on its payment table, as it was read there, or null where nothing was kept. */
async function linesLeft(stx: ServiceTx, paymentId: string): Promise<PaymentStepLines | null> {
  const [step] = await stx.tx
    .select({ lines: paymentSteps.lines })
    .from(paymentSteps)
    .where(and(eq(paymentSteps.paymentId, paymentId), eq(paymentSteps.step, LINES_LEFT)))
    .orderBy(desc(paymentSteps.seq))
    .limit(1)
  const lines = PaymentStepLinesSchema.safeParse(step?.lines)
  return lines.success ? lines.data : null
}

/** At least as much as was left; a line below zero (a return) counts the other way round. */
const atLeast = (have: bigint, left: bigint) => (left < 0n ? have <= left : have >= left)

/** True where each line is there by its own POS reference, with at least its quantity and amount. */
function allThere(left: PaymentStepLines, there: readonly PaymentStepLines[number][]): boolean {
  const byRef = new Map(there.map((line) => [line.pos, line]))
  return left.every((line) => {
    const now = byRef.get(line.pos)
    return (
      now !== undefined &&
      atLeast(quantityKey(now.quantity), quantityKey(line.quantity)) &&
      atLeast(BigInt(now.amountMinor), BigInt(line.amountMinor))
    )
  })
}

/**
 * `payment.lines_back`: a reading of the payment table, and then of every table the items came from.
 * The items go free where every line left is on the guests' tables and none is on the payment table
 * any more: the payment stays `not_charged`, its lines close (the `payments_close_lines` trigger) and
 * the advance it held from a reservation is free. An order paid first stays entered on the POS.
 *
 * Refused where any card was charged, one charged after it was let go or found charged after the
 * ending included (stricter than the payment's own ending, `payment-account-gone.ts`), and where
 * nobody knows whether it was. A reading that proves nothing changes nothing and is logged when its
 * result is new.
 */
export function paymentLinesBack() {
  return defineCommand({
    schema: z.strictObject({
      type: z.literal('payment.lines_back'),
      paymentId: idSchema('py'),
      /** Every one of the tables was read, and the POS showed all it has there. */
      complete: z.boolean(),
      onPaymentTable: z.array(PaymentStepLineSchema),
      onGuestTables: z.array(PaymentStepLineSchema),
    }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const locked = await lockRoute(stx, command.paymentId, {
        alertKinds: [PAYMENT_STRANDED_KIND],
      })
      if (refusedLock(locked)) return locked
      const { payment } = locked
      const holds = await holdsOf(stx, payment.id)
      const charged =
        payment.capturedMinor !== null ||
        holds.some((hold) => hold.state === 'captured') ||
        (await chargedLate(stx, payment.id))
      if (charged) return refused(null, 'payment_captured')
      if (payment.state !== 'not_charged') {
        return refused(null, 'payment_not_freed', { state: payment.state })
      }
      if (payment.linesBackAt !== null) return at(payment, payment.state, false)

      const left = await linesLeft(stx, payment.id)
      const reading = readingOf(left, command)
      if (reading === 'back') {
        await stx.tx
          .update(payments)
          .set({ linesBackAt: await stx.dbNow(), ...stx.provenance, updatedAt: sql`now()` })
          .where(eq(payments.id, payment.id))
        await touchPaymentTables(stx, payment)
        const question = locked.alerts.get(PAYMENT_STRANDED_KIND)
        if (question !== undefined && question.doneAt === null) {
          await closePaymentAlert(stx, question.id)
        }
      }
      await logLinesChecked(stx, payment, reading)
      return at(payment, payment.state, reading === 'back', { reading })
    },
  })
}

function readingOf(
  left: PaymentStepLines | null,
  read: {
    readonly complete: boolean
    readonly onPaymentTable: readonly PaymentStepLines[number][]
    readonly onGuestTables: readonly PaymentStepLines[number][]
  },
): LinesReading {
  if (!read.complete) return 'incomplete'
  if (left === null) return 'not_recorded'
  const refs = new Set(left.map((line) => line.pos))
  if (read.onPaymentTable.some((line) => refs.has(line.pos))) return 'not_found'
  return allThere(left, read.onGuestTables) ? 'back' : 'not_found'
}

export const LINES_BACK_COMMANDS = {
  'payment.lines_back': paymentLinesBack(),
} as const
