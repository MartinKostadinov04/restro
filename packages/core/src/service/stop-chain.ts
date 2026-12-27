// The chain of a stop, as people read it (#1290, D213): which payments an entry of the Log ended, and
// which entry ended a payment. Read each time from the links the endings keep (`cause_seq`,
// `stop-cause.ts`), never stored: a payment can end on a later service day than its cause.

import type { ReadTx } from '@restro/db'
import { type SQL, sql } from 'drizzle-orm'

import { PAYING_PAUSED_KIND } from './alert-rules'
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

/** The states a payment ended in by a stop, never one in which its ending is only under way. */
const STOPPED_STATES = ENDED_STATES.filter((state) => !ENDING_STATES.includes(state))
/** Every state that ends a payment: the last of them is how it ended. */
const FINAL_STATES = [...STOPPED_STATES, 'captured', 'taken', 'unconfirmed', 'unresolved']

/** True for an entry that ended a payment, so it may say why. */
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
  /** `charged`: money of it was taken all the same, so it is never told as "not charged". */
  readonly money: 'not_charged' | 'unknown' | 'charged'
}

/** What a stop ended, counted. A payment known to be charged is in the total alone. */
export interface EndedCount {
  readonly total: number
  readonly notCharged: number
  readonly unknown: number
}

const listed = (values: readonly string[]) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )

/**
 * The payments these entries of the venue ended, newest ending first, in one query. Each payment
 * once, by its last ending: one that ended otherwise since (charged after all, or by a person) is
 * nobody's, and one still ending is not yet. `seen` is what the reader may see of the Log's entries,
 * so a count is always the number of payments that can be shown.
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
  const found = await tx.execute<{ seq: string; cause_seq: string; money: string }>(sql`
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
    select l.seq, l.cause_seq,
      case
        when l.to_state = 'outcome_unknown' or p.state = 'outcome_unknown' or exists (
          select 1 from restro.payment_holds h
          where h.payment_id = l.payment_id and h.state = 'outcome_unknown') then 'unknown'
        when p.captured_minor > 0 or exists (
          select 1 from restro.payment_holds h
          where h.payment_id = l.payment_id and h.captured_minor > 0) or exists (
          select 1 from restro.log_entries a
          where a.venue_id = ${venueId} and a.payment_id = l.payment_id
            and a.kind = 'payment.late_answer' and a.to_state = 'charged') then 'charged'
        else 'not_charged'
      end as money
    from last l
    left join restro.payments p on p.id = l.payment_id
    where l.cause_seq in (${causes}) and l.to_state in (${listed(STOPPED_STATES)})
      and l.seq in (select seq from restro.log_entries where ${seen ?? sql`true`})
      and (p.id is null or p.state not in (${listed(ENDING_STATES)}))
    order by l.seq desc`)
  return found.rows.map((row) => ({
    seq: Number(row.seq),
    causeSeq: Number(row.cause_seq),
    money: row.money as EndedPayment['money'],
  }))
}

/** The counts of these endings by the entry that caused them; an entry that ended none is absent. */
export function countEnded(ended: readonly EndedPayment[]): ReadonlyMap<number, EndedCount> {
  const counts = new Map<number, EndedCount>()
  for (const { causeSeq, money } of ended) {
    const so = counts.get(causeSeq) ?? { total: 0, notCharged: 0, unknown: 0 }
    counts.set(causeSeq, {
      total: so.total + 1,
      notCharged: so.notCharged + (money === 'not_charged' ? 1 : 0),
      unknown: so.unknown + (money === 'unknown' ? 1 : 0),
    })
  }
  return counts
}
