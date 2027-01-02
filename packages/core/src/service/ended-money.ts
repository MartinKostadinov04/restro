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

/**
 * The same with what staff do next: `charged` or `not_charged` of one card; `all`, `some` or `none`
 * of the cards that share a bill. `all` only where they cover the whole bill: a card that left
 * before paying has left its part to be paid.
 */
export type EndedAnswer = 'charged' | 'not_charged' | 'all' | 'some' | 'none'

/** A payment that ended. */
interface Ended {
  readonly id: string
  /** The state it ended in. */
  readonly state: string
  /** True where several cards share the bill. */
  readonly shared: boolean
}

/** What a shared payment's cards say together. */
interface Cards {
  readonly charged: boolean
  /** One has no answer yet. */
  readonly missing: boolean
  /** What the charged ones cover of the bill, without tips. */
  readonly coveredMinor: number
}

/** What is known of the money of each of them, by id: a fixed number of queries however many. */
export async function endedMoneyOf(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  payments: readonly Ended[],
): Promise<ReadonlyMap<string, EndedMoney>> {
  const { moneyOf } = await readEnded(tx, venueId, payments)
  return new Map(payments.map((payment) => [payment.id, moneyOf(payment)]))
}

/** What the provider answered of each of them; a payment with an answer missing is not in it. */
export async function endedAnswersOf(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  payments: readonly {
    readonly id: string
    readonly state: string
    readonly sharedMinor: number | null
  }[],
): Promise<ReadonlyMap<string, EndedAnswer>> {
  const ended = payments.map((payment) => ({ ...payment, shared: payment.sharedMinor !== null }))
  const { moneyOf, cards } = await readEnded(tx, venueId, ended)
  const answers = new Map<string, EndedAnswer>()
  for (const payment of ended) {
    const money = moneyOf(payment)
    if (money === 'unknown') continue
    if (payment.sharedMinor === null) answers.set(payment.id, money)
    else if (money === 'not_charged') answers.set(payment.id, 'none')
    else {
      const covered = cards.get(payment.id)?.coveredMinor ?? 0
      answers.set(payment.id, covered >= payment.sharedMinor ? 'all' : 'some')
    }
  }
  return answers
}

async function readEnded(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  payments: readonly Ended[],
): Promise<{
  readonly moneyOf: (payment: Ended) => EndedMoney
  readonly cards: ReadonlyMap<string, Cards>
}> {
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
  return { moneyOf, cards }
}

/** A card the provider said later it charged is answered, whatever its steps say. */
async function cardsOf(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  ids: readonly string[],
  late: ReadonlyMap<string | null, readonly LateAnswer[]>,
): Promise<ReadonlyMap<string, Cards>> {
  if (ids.length === 0) return new Map()
  const holds = byPayment(
    await tx
      .select({
        paymentId: paymentHolds.paymentId,
        id: paymentHolds.id,
        state: paymentHolds.state,
        capturedMinor: paymentHolds.capturedMinor,
        amountMinor: paymentHolds.amountMinor,
        tipMinor: paymentHolds.tipMinor,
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
          coveredMinor: its
            .filter((hold) => (hold.capturedMinor ?? 0) > 0 || taken.has(hold.id))
            .reduce(
              (sum, hold) => sum + (hold.capturedMinor ?? hold.amountMinor) - hold.tipMinor,
              0,
            ),
        },
      ]
    }),
  )
}
