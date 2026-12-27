// The chain of a stop, as people read it (#1290, D213): which payments an entry of the Log ended, and
// which entry ended a payment. Read each time from the links the endings keep (`cause_seq`,
// `stop-cause.ts`), never stored: a payment can end on a later service day than its cause.

import { logEntries, paymentHolds, paymentSteps, type ReadTx } from '@restro/db'
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm'

import { PAYING_PAUSED_KIND } from './alert-rules'
import { answersIn } from './capture-state'
import { LATE_ANSWER_KIND, LATE_HOLD_DETAIL } from './late-answer'
import { ACCESS_PAUSE_CAUSES } from './pause-alerts'
import { ENDED_STATES, ENDING_STATES } from './stop-cause'

/** What stopped the payments an entry ended, which its words are chosen by. */
export const STOP_KINDS = [
  'access_removed',
  'account_closed',
  'restricted',
  'access_refused',
  'restro_key',
  'outage',
] as const
export type StopKind = (typeof STOP_KINDS)[number]

/**
 * What an entry says stopped paying; null where it says no such thing. Before a removal had its own
 * entry it was written as `payments_lost` too: with the cause in its details, or with none, so only
 * an entry that names the provider and no cause says a restriction.
 */
export function stopOfEntry(entry: {
  readonly kind: string
  readonly reason: string | null
  readonly details: Readonly<Record<string, unknown>>
}): StopKind | null {
  const { reason, details } = entry
  switch (entry.kind) {
    case 'payment_account.removed':
      return reason === 'access_removed' || reason === 'account_closed' ? reason : null
    case 'settings.changed':
      return reason === 'payments_lost' &&
        typeof details.providerKind === 'string' &&
        details.cause === undefined
        ? 'restricted'
        : null
    case 'paying.stopped':
      return ACCESS_PAUSE_CAUSES.find((cause) => cause === reason) ?? null
    // An outage has no entry of its own: its alert's stands for it (D120).
    case 'alert.raised':
      return reason === PAYING_PAUSED_KIND ? 'outage' : null
    default:
      return null
  }
}

/** The entries that say a payment's own state: a table's, a booking's and a song's. */
export const PAYMENT_ENDING_KINDS = [
  'payment.state',
  'reservation.prepayment',
  'song_request.money',
] as const

/**
 * The states a payment ended in by a stop, never one in which its ending is only under way. A shared
 * bill a stop left `unconfirmed` is one: only that road gives such an entry a cause
 * (`endPartlyCharged`), and nothing here reads an entry without one.
 */
const STOPPED_STATES = [
  ...ENDED_STATES.filter((state) => !ENDING_STATES.includes(state)),
  'unconfirmed',
]
/** Every state that ends a payment: the last of them is how it ended. */
const FINAL_STATES = [...STOPPED_STATES, 'captured', 'taken', 'unresolved']

/** True for an entry that ended a payment, so it may say why where it has a cause. */
export const saysAnEnding = (entry: {
  readonly kind: string
  readonly toState: string | null
}): boolean =>
  (PAYMENT_ENDING_KINDS as readonly string[]).includes(entry.kind) &&
  entry.toState !== null &&
  STOPPED_STATES.includes(entry.toState)

/** One payment a stop ended: its last ending's entry, and what is known of its money. */
export interface EndedPayment {
  readonly causeSeq: number
  /** The entry that ended it. */
  readonly seq: number
  /**
   * By what is known now, which a later answer changes, never by how it was written when it ended.
   * `unknown` while any card of it has no answer; `charged` once one was charged after all.
   */
  readonly money: 'not_charged' | 'unknown' | 'charged'
}

/** What a stop ended, counted: each payment in one part, so the parts add up to the total. */
export interface EndedCount {
  readonly total: number
  readonly notCharged: number
  readonly unknown: number
  /** Charged after all. */
  readonly charged: number
}

const listed = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )

/**
 * The payments these entries of the venue ended, newest ending first, in a fixed number of queries.
 * Each payment once, by its last ending: one that ended otherwise since (its money taken after all,
 * or ended by a person) is nobody's, and one still ending is not yet. `seen` is what the reader may
 * see of the Log's entries, so a count is always the number of payments that can be shown.
 */
export async function endedBy(
  tx: ReadTx,
  venueId: string,
  causeSeqs: readonly number[],
  seen: SQL | undefined,
): Promise<readonly EndedPayment[]> {
  if (causeSeqs.length === 0) return []
  const causes = sql.join(
    [...new Set(causeSeqs)].map((seq) => sql`${seq}::bigint`),
    sql`, `,
  )
  const kinds = listed(PAYMENT_ENDING_KINDS)
  const found = await tx.execute<{
    payment_id: string
    seq: string
    cause_seq: string
    to_state: string
    shared: boolean
  }>(sql`
    with named as (
      select distinct payment_id from restro.log_entries
      where venue_id = ${venueId} and cause_seq in (${causes})
        and kind in (${kinds}) and payment_id is not null
    ), last as (
      select distinct on (e.payment_id) e.payment_id, e.seq, e.cause_seq, e.to_state
      from restro.log_entries e
      join named n on n.payment_id = e.payment_id
      where e.venue_id = ${venueId} and e.kind in (${kinds})
        and e.to_state in (${listed(FINAL_STATES)})
        and e.from_state is distinct from e.to_state
      order by e.payment_id, e.seq desc
    )
    select l.payment_id, l.seq, l.cause_seq, l.to_state,
      coalesce(p.shared_minor is not null, false) as shared
    from last l
    left join restro.payments p on p.id = l.payment_id
    where l.cause_seq in (${causes}) and l.to_state in (${listed(STOPPED_STATES)})
      and l.seq in (select seq from restro.log_entries where ${seen ?? sql`true`})
      and (p.id is null or p.state not in (${listed(ENDING_STATES)}))
    order by l.seq desc`)
  const rows = found.rows
  const late = await lateAnswersOf(
    tx,
    venueId,
    rows.map((row) => row.payment_id),
  )
  const cards = await cardsOf(
    tx,
    venueId,
    rows.filter((row) => row.shared).map((row) => row.payment_id),
    late,
  )
  return rows.map((row) => {
    const said = (late.get(row.payment_id) ?? []).map((entry) => entry.answer)
    const card = cards.get(row.payment_id)
    const money = ((): EndedPayment['money'] => {
      if (card?.missing) return 'unknown'
      if (card?.charged || said.includes('charged')) return 'charged'
      if (row.to_state === 'outcome_unknown' && !said.includes('not_charged')) return 'unknown'
      return 'not_charged'
    })()
    return { seq: Number(row.seq), causeSeq: Number(row.cause_seq), money }
  })
}

interface LateAnswer {
  readonly answer: string | null
  /** The card of a group payment it is about, where it was charged. */
  readonly holdId: string | null
}

/** The rows by the payment they are of. */
function byPayment<Row extends { readonly paymentId: string | null }>(
  rows: readonly Row[],
): ReadonlyMap<string | null, readonly Row[]> {
  const grouped = new Map<string | null, Row[]>()
  for (const row of rows) {
    const its = grouped.get(row.paymentId)
    if (its === undefined) grouped.set(row.paymentId, [row])
    else its.push(row)
  }
  return grouped
}

/** What the provider answered of these payments after they had ended (`logLateAnswer`). */
async function lateAnswersOf(
  tx: ReadTx,
  venueId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string | null, readonly LateAnswer[]>> {
  if (ids.length === 0) return new Map()
  const rows = await tx
    .select({
      paymentId: logEntries.paymentId,
      answer: logEntries.toState,
      holdId: sql<string | null>`${logEntries.details} ->> ${LATE_HOLD_DETAIL}`,
    })
    .from(logEntries)
    .where(
      and(
        eq(logEntries.venueId, venueId),
        inArray(logEntries.paymentId, [...ids]),
        eq(logEntries.kind, LATE_ANSWER_KIND),
      ),
    )
  return byPayment(rows)
}

/**
 * Of these group payments, whether a card was charged, and whether one has no answer yet
 * (`missing`). A card the provider said later it charged is answered, whatever its steps say.
 */
async function cardsOf(
  tx: ReadTx,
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

/** The counts of these endings by the entry that caused them; an entry that ended none is absent. */
export function countEnded(ended: readonly EndedPayment[]): ReadonlyMap<number, EndedCount> {
  const counts = new Map<number, EndedCount>()
  for (const { causeSeq, money } of ended) {
    const so = counts.get(causeSeq) ?? { total: 0, notCharged: 0, unknown: 0, charged: 0 }
    counts.set(causeSeq, {
      total: so.total + 1,
      notCharged: so.notCharged + (money === 'not_charged' ? 1 : 0),
      unknown: so.unknown + (money === 'unknown' ? 1 : 0),
      charged: so.charged + (money === 'charged' ? 1 : 0),
    })
  }
  return counts
}
