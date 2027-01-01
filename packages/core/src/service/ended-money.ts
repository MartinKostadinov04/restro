// What is known of the guests' money of payments that ended (#1290, D213). One rule, for "Card
// payment needs a look" (`payment-look.ts`) and for the counts of what a stop ended
// (`stop-chain.ts`), so the two never say different things of one payment.

import { paymentHolds, paymentSteps, type ReadTx } from '@restro/db'
import { and, eq, inArray } from 'drizzle-orm'

import { answersIn } from './capture-state'
import { byPayment, type LateAnswer, lateAnswersOf } from './late-answer'

/**
 * By what is known now, which a later answer changes, never by how it was written when it ended.
 * `unknown` while any card of it has no answer; `charged` once one was charged after all.
 */
export type EndedMoney = 'not_charged' | 'unknown' | 'charged'

/** A payment that ended. */
interface Ended {
  readonly id: string
  /** The state it ended in. */
  readonly state: string
  /** True where several cards share the bill. */
  readonly shared: boolean
}

/** What is known of the money of each of them, by id: a fixed number of queries however many. */
export async function endedMoneyOf(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  payments: readonly Ended[],
): Promise<ReadonlyMap<string, EndedMoney>> {
  const late = await lateAnswersOf(
    tx,
    venueId,
    payments.map((payment) => payment.id),
  )
  const cards = await cardsOf(
    tx,
    venueId,
    payments.filter((payment) => payment.shared).map((payment) => payment.id),
    late,
  )
  const moneyOf = ({ id, state }: Ended): EndedMoney => {
    const said = (late.get(id) ?? []).map((entry) => entry.answer)
    const card = cards.get(id)
    if (card?.missing) return 'unknown'
    if (card?.charged || said.includes('charged')) return 'charged'
    if (state === 'outcome_unknown' && !said.includes('not_charged')) return 'unknown'
    return 'not_charged'
  }
  return new Map(payments.map((payment) => [payment.id, moneyOf(payment)]))
}

/**
 * Of these group payments, whether a card was charged, and whether one has no answer yet
 * (`missing`). A card the provider said later it charged is answered, whatever its steps say.
 */
async function cardsOf(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  ids: readonly string[],
  late: ReadonlyMap<string | null, readonly LateAnswer[]>,
): Promise<ReadonlyMap<string, { readonly charged: boolean; readonly missing: boolean }>> {
  if (ids.length === 0) return new Map()
  const holds = byPayment(
    await tx
      .select({
        paymentId: paymentHolds.paymentId,
        id: paymentHolds.id,
        state: paymentHolds.state,
        capturedMinor: paymentHolds.capturedMinor,
      })
      .from(paymentHolds)
      .where(and(eq(paymentHolds.venueId, venueId), inArray(paymentHolds.paymentId, [...ids]))),
  )
  const steps = byPayment(
    await tx
      .select({
        paymentId: paymentSteps.paymentId,
        holdId: paymentSteps.holdId,
        step: paymentSteps.step,
        outcome: paymentSteps.outcome,
        answer: paymentSteps.answer,
      })
      .from(paymentSteps)
      .where(
        and(
          eq(paymentSteps.venueId, venueId),
          inArray(paymentSteps.paymentId, [...ids]),
          inArray(paymentSteps.step, ['capture', 'release']),
        ),
      ),
  )
  return new Map(
    ids.map((id) => {
      const its = holds.get(id) ?? []
      const taken = new Set(
        (late.get(id) ?? []).filter((said) => said.answer === 'charged').map((said) => said.holdId),
      )
      const recorded = steps.get(id) ?? []
      const { unanswered } = answersIn({
        captures: recorded.filter((row) => row.step === 'capture'),
        releases: recorded.filter((row) => row.step === 'release'),
        holds: its,
      })
      return [
        id,
        {
          charged: its.some((hold) => (hold.capturedMinor ?? 0) > 0),
          missing: [...unanswered].some((holdId) => !taken.has(holdId)),
        },
      ]
    }),
  )
}
