// "Restro will never charge this payment" (#1290): one row in the payment's own steps. A stub for
// now: it writes the row and nothing reads it, so the tests that come with it fail for what the
// next commit builds.

import { paymentSteps, payments } from '@restro/db'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'

import { idSchema } from '../ids'
import { defineCommand } from './definition'
import { at } from './pay-route'
import { refused } from './results'

/** `payment.stop_capture`: the payment is never charged again. */
function paymentStopCapture() {
  return defineCommand({
    schema: z.strictObject({ type: z.literal('payment.stop_capture'), paymentId: idSchema('py') }),
    origins: ['worker'],
    permission: null,
    idempotency: 'by_state',
    async handle(stx, command) {
      const [payment] = await stx.tx
        .select({ id: payments.id, state: payments.state })
        .from(payments)
        .where(and(eq(payments.id, command.paymentId), eq(payments.venueId, stx.venueId)))
        .for('update')
      if (payment === undefined) return refused(null, 'payment_missing')
      await stx.tx.insert(paymentSteps).values({
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        paymentId: payment.id,
        step: 'stopCapture',
        outcome: 'done',
        ...stx.provenance,
      })
      return at(payment, payment.state, true)
    },
  })
}

/** The record that a payment is never charged again (#1290), registered in `./commands.ts`. */
export const CAPTURE_STOPPED_COMMANDS = {
  'payment.stop_capture': paymentStopCapture(),
} as const
