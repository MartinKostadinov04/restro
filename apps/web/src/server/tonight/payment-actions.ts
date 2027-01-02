'use server'

// The reads of the payment parts of Tonight that the browser asks again (#115): the night's payments
// ("Show all") and one payment's sheet. Read-only server actions, made with `action()` like
// night-actions.ts: the wrapper checks the input, who is asking and the permission, and the service
// read side checks again. The answer to a payment is `answerPaymentAction` (actions.ts), not here.
import { idSchema } from '@restro/core'
import { getTranslations } from 'next-intl/server'
import { z } from 'zod'

import { READ_FAILED } from '@/service/read-attempt'

import { action } from '../action'
import { getVenue } from '../venues'
import { loadNightPayments, loadPaymentDetail } from './payment-load'
import type { PaymentDetailView, PaymentsView } from './payment-view'
import { answer, REFUSED, type ReadAnswer, scopeOf } from './read-scope'
import { refusedWrite } from './refused'
import type { TonightResult } from './tables'

/** The event a broken read of the night's payments is logged under. */
const PAYMENTS_FAILED = 'tonight_payments_failed'
/** The event a broken read of one payment is logged under. */
const PAYMENT_FAILED = 'tonight_payment_failed'

const venueId = idSchema('vn')
const Payment = z.strictObject({ venueId, paymentId: idSchema('py') })
const Payments = z.strictObject({
  venueId,
  day: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  all: z.int().min(1).max(2000),
})

/** The night's payments, every one of them (the end of the night's "Show all {n}"). */
export const nightPaymentsAction = action(
  {
    permission: 'records.night',
    input: Payments,
    venue: (input) => input.venueId,
    refused: (why): ReadAnswer<{ payments: PaymentsView }> =>
      why.includes('failed') ? READ_FAILED : REFUSED,
    event: PAYMENTS_FAILED,
  },
  ({ input }) =>
    answer<{ payments: PaymentsView }>(PAYMENTS_FAILED, async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      const read = await loadNightPayments(scope, {
        ...(input.day === undefined ? {} : { day: input.day }),
        all: input.all,
      })
      // The list is what this action is for: nobody who may not see it is answered.
      return read.ok && read.payments.unlisted === true ? REFUSED : read
    }),
)

const Evidence = Payment.extend({
  pin: z
    .string()
    .regex(/^\d{4}$/)
    .optional(),
})

/**
 * A dispute's evidence on a shared device (RR-58): the tablet's account can't read it, a PIN of
 * somebody who may does. At their own sign-in nobody types one, and they are asked as they are.
 */
export const paymentEvidenceAction = action(
  {
    permission: 'payments.dispute',
    input: Evidence,
    venue: (input) => input.venueId,
    pin: (input) => input.pin,
    // An off Ordering (D155, #461) is refused like a missing venue: its screens are gone.
    refused: (why, detail) =>
      refusedWrite(why.includes('module_off') ? ['venue_missing'] : why, detail),
    event: 'tonight_payment_evidence_failed',
  },
  async ({
    input,
    person,
    actor,
  }): Promise<
    | { readonly ok: true; readonly detail: PaymentDetailView }
    | Extract<TonightResult, { ok: false }>
  > => {
    const tenantId = person.organization.id
    const venue = await getVenue(tenantId, input.venueId)
    if (!venue) return { ok: false, error: 'venue_missing' }
    const sourceNone = (await getTranslations('tonight'))('source_none')
    const read = await loadPaymentDetail({ tenantId, venue, actor, sourceNone }, input.paymentId)
    if (!read.ok) return { ok: false, error: read.code }
    if (read.detail?.evidence == null) return { ok: false, error: 'permission_denied' }
    return { ok: true, detail: read.detail }
  },
)

/** One payment's sheet. */
export const paymentDetailAction = action(
  {
    permission: 'payments.see',
    input: Payment,
    venue: (input) => input.venueId,
    refused: (why): ReadAnswer<{ detail: PaymentDetailView | null }> =>
      why.includes('failed') ? READ_FAILED : REFUSED,
    event: PAYMENT_FAILED,
  },
  ({ input }) =>
    answer<{ detail: PaymentDetailView | null }>(PAYMENT_FAILED, async () => {
      const scope = await scopeOf(input.venueId)
      if (scope === null) return REFUSED
      return loadPaymentDetail(scope, input.paymentId)
    }),
)
