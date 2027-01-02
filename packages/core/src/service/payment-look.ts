// "Card payment needs a look" (#1290): which card payments a person has to look at. Read from the
// payment's own rows at each read, never kept as a flag. `paymentLook` is the one rule, for a table,
// a song request and a booking; the reads below only gather its facts, in a fixed number of queries
// for the venue.
//
// A payment that is only slow is not marked: with no recorded stop and no refusal it goes on by
// itself. The mark says no amount, name or reason, so whoever may see the thing may see it.

import {
  type DbPool,
  logEntries,
  paymentAccounts,
  paymentHolds,
  paymentSteps,
  payments,
  type ReadTx,
  TABLE_PAYMENT_KINDS,
  withTenant,
} from '@restro/db'
import { and, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm'

import type { Can } from '../access'
import { isAccountRefusal } from '../account-refusals'
import { placeOf } from '../apply/place-check'
import { CAPTURE_STOPPED_STEP, isFinalPaymentState } from './capture-state'
import type { AccountRow } from './capture-stop-rule'
import { type EndedAnswer, endedAnswersOf } from './ended-money'
import { accountStopOf, BEFORE_THE_CARD, billClosed } from './guest-stopped'
import { lateChargesOf } from './late-answer'
import { type CardsStopped, readPayingNow } from './paying-problem'
import type { PrepaymentLife } from './reservations/prepayment-life'
import type { KeptAt } from './stop-cause'

/**
 * What is true of a marked payment, so the screen can say the one line that fits:
 * - `open`: it is not over, and it cannot go on because of the provider;
 * - `unknown`: it is over, and nobody knows if the card was charged, or one of a shared bill's;
 * - `unknown_answered`: it ended that way, and the provider has said since of every card of it if
 *   it was charged;
 * - `locked`: the card was not charged, and its items are still set aside for it;
 * - `locked_charged`: the same items, but a card was charged: one of a shared bill's, or any that
 *   the provider said later it charged;
 * - `locked_order`: the card was not charged, and the order it paid for may be at the POS. Its
 *   items were never on the guests' bill, so what `locked` says of them is not true;
 * - `locked_order_charged`: the same order, but the provider said later that the card was charged.
 */
export type PaymentLookKind =
  | 'open'
  | 'unknown'
  | 'unknown_answered'
  | 'locked'
  | 'locked_charged'
  | 'locked_order'
  | 'locked_order_charged'

/** One thing a person has to look at: the same truth at the same provider is said once. */
export interface PaymentLook {
  readonly look: PaymentLookKind
  /** The kind of the provider the payment was made at, for its name. Never an account. */
  readonly providerKind: string
  /**
   * Of an `unknown_answered` table payment only: what the provider answered, for its words. A song
   * request's is left out, as they may not be true of it.
   */
  readonly answer?: EndedAnswer
}

/** The order the lines are said in, where a table has more than one. */
const LOOK_ORDER: readonly PaymentLookKind[] = [
  'open',
  'unknown',
  'unknown_answered',
  'locked',
  'locked_charged',
  'locked_order',
  'locked_order_charged',
]

/** What the rule reads of a table's or a song request's payment. */
interface CardPaymentFacts {
  /** `order`: an order of a table, paid before it goes to the POS. */
  readonly kind: 'table' | 'order' | 'song'
  readonly state: string
  readonly reason: string | null
  readonly capturedMinor: number | null
  /** Set where the bill is shared by several cards. */
  readonly sharedMinor: number | null
  /** When its items went back to the guests' bill. */
  readonly linesBackAt: Date | null
  /** Restro recorded that it will never charge it. */
  readonly stopRecorded: boolean
  /** Its account, or that of one of its open cards, is stopped or ended for Restro. */
  readonly accountStopped: boolean
  /** The provider's last definite answer to asking for the money refused Restro itself. */
  readonly accessRefused: boolean
  /** A card was charged: one of a shared bill's, or any that the provider said later it charged. */
  readonly cardCharged: boolean
  /** It ended not known, and the provider has said since, of every card of it, if it was charged. */
  readonly answeredLate: boolean
}

/** What it reads of a booking's prepayment: where it stands for staff, and the payment's state. */
interface PrepaymentLookFacts {
  readonly kind: 'prepayment'
  readonly life: PrepaymentLife
  readonly state: string | null
  /** The provider said, after it had ended, if the card was charged. */
  readonly answeredLate: boolean
}

/** A look of a payment that ended with its items still set aside, or its order maybe at the POS. */
export type LockedLook = Extract<PaymentLookKind, `locked${string}`>

/** The look of a table's payment that ended `not_charged`; null once its items are back. */
export function lockedLook(
  payment: Pick<CardPaymentFacts, 'linesBackAt' | 'cardCharged'> & {
    readonly kind: 'table' | 'order'
  },
): LockedLook | null {
  if (payment.linesBackAt !== null) return null
  if (payment.kind === 'order') {
    return payment.cardCharged ? 'locked_order_charged' : 'locked_order'
  }
  return payment.cardCharged ? 'locked_charged' : 'locked'
}

/** Whether a card of the payment was charged, by its own record or by what the provider said later. */
export const cardChargedSql = sql<boolean>`(exists (select 1 from ${paymentHolds}
    where ${paymentHolds.tenantId} = ${payments.tenantId}
      and ${paymentHolds.paymentId} = ${payments.id} and ${paymentHolds.state} = 'captured')
  or exists (select 1 from ${logEntries} where ${lateChargesOf(payments)}))`

/** Whether a person has to look at the payment, and what is true of it; null where nobody has to. */
export function paymentLook(
  payment: CardPaymentFacts | PrepaymentLookFacts,
): PaymentLookKind | null {
  if (payment.kind === 'prepayment') {
    if (payment.life === 'checking') return 'open'
    // One a person closed as unresolved also reads `unknown`: they looked at it already.
    if (payment.state !== 'outcome_unknown') return null
    if (payment.life !== 'unknown' && payment.life !== 'charged_late') return null
    return payment.answeredLate ? 'unknown_answered' : 'unknown'
  }
  if (payment.state === 'outcome_unknown') {
    return payment.answeredLate ? 'unknown_answered' : 'unknown'
  }
  if (payment.state === 'not_charged') {
    return payment.kind === 'song' ? null : lockedLook({ ...payment, kind: payment.kind })
  }
  if (isFinalPaymentState(payment.state)) return null
  const recorded = payment.stopRecorded && !billClosed(payment)
  // An answered capture only has its own ending left; a shared bill may still wait for other cards.
  if (payment.capturedMinor !== null && !(recorded && payment.sharedMinor !== null)) return null
  const stopped = payment.accountStopped && !BEFORE_THE_CARD.includes(payment.state)
  return recorded || stopped || payment.accessRefused ? 'open' : null
}

/** The payments `paymentLook` could mark, with its facts: a fixed number of statements. */
async function looksWhere(tx: Pick<ReadTx, 'select'>, venueId: string, which: SQL | undefined) {
  const step = sql`${paymentSteps.tenantId} = ${payments.tenantId} and ${paymentSteps.paymentId} = ${payments.id}`
  const hold = sql`${paymentHolds.tenantId} = ${payments.tenantId} and ${paymentHolds.paymentId} = ${payments.id}`
  const rows = await tx
    .select({
      id: payments.id,
      kind: payments.kind,
      tableId: payments.tableId,
      songRequestId: payments.songRequestId,
      state: payments.state,
      reason: payments.reason,
      capturedMinor: payments.capturedMinor,
      sharedMinor: payments.sharedMinor,
      linesBackAt: payments.linesBackAt,
      providerKind: payments.providerKind,
      providerAccountRef: payments.providerAccountRef,
      account: {
        providerKind: paymentAccounts.providerKind,
        accountRef: paymentAccounts.accountRef,
        state: paymentAccounts.state,
        payingPausedAt: paymentAccounts.payingPausedAt,
        checks: paymentAccounts.checks,
      },
      stopRecorded: sql<boolean>`exists (select 1 from ${paymentSteps}
        where ${step} and ${paymentSteps.step} = ${CAPTURE_STOPPED_STEP})`,
      // The refusal's code where the last definite answer refused, else null.
      refusedWith: sql<string | null>`(select case when ${paymentSteps.outcome} = 'refused'
          then ${paymentSteps.answer} end from ${paymentSteps}
        where ${step} and ${paymentSteps.step} = 'capture'
          and ${paymentSteps.outcome} in ('done', 'refused')
        order by ${paymentSteps.seq} desc limit 1)`,
      cardCharged: cardChargedSql,
      openCards: sql<readonly KeptAt[] | null>`(select json_agg(distinct jsonb_build_object(
          'providerKind', ${paymentHolds.providerKind},
          'providerAccountRef', ${paymentHolds.providerAccountRef})) from ${paymentHolds}
        where ${hold} and ${paymentHolds.settledAt} is null)`,
    })
    .from(payments)
    .leftJoin(paymentAccounts, eq(paymentAccounts.venueId, payments.venueId))
    .where(and(eq(payments.venueId, venueId), which))
  const answers = await endedAnswersOf(
    tx,
    venueId,
    rows.filter((row) => row.state === 'outcome_unknown'),
  )
  return rows.flatMap((row) => {
    const account: AccountRow | null = row.account
    const kept: readonly KeptAt[] = [row, ...(row.openCards ?? [])]
    const kind = row.songRequestId !== null ? 'song' : row.kind === 'pay_first' ? 'order' : 'table'
    const answer = answers.get(row.id)
    const look = paymentLook({
      ...row,
      kind,
      accountStopped: kept.some((at) => accountStopOf(account, at) !== 'works'),
      accessRefused: row.refusedWith !== null && isAccountRefusal(row.refusedWith),
      answeredLate: answer !== undefined,
    })
    if (look === null) return []
    const said = look === 'unknown_answered' && kind !== 'song' ? answer : undefined
    return [
      {
        row,
        look: {
          look,
          providerKind: row.providerKind,
          ...(said === undefined ? {} : { answer: said }),
        },
      },
    ]
  })
}

/** The looks of each thing, each said once, in one order. */
function byThing(
  found: readonly { readonly id: string | null; readonly look: PaymentLook }[],
): ReadonlyMap<string, readonly PaymentLook[]> {
  const things = new Map<string, PaymentLook[]>()
  for (const { id, look } of found) {
    if (id === null) continue
    const looks = things.get(id) ?? []
    const said = looks.some(
      (other) =>
        other.look === look.look &&
        other.providerKind === look.providerKind &&
        other.answer === look.answer,
    )
    if (!said) things.set(id, [...looks, look])
  }
  for (const looks of things.values()) {
    looks.sort(
      (a, b) =>
        LOOK_ORDER.indexOf(a.look) - LOOK_ORDER.indexOf(b.look) ||
        (a.providerKind < b.providerKind ? -1 : 1),
    )
  }
  return things
}

/**
 * The guests' tables of the venue whose card payment needs a look. An open payment marks its table
 * on any day; one that ended marks it only during its own service day (`today`), and stays on the end
 * of that night.
 */
export async function readTableLooks(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  today: string,
): Promise<ReadonlyMap<string, readonly PaymentLook[]>> {
  const found = await looksWhere(
    tx,
    venueId,
    and(
      inArray(payments.kind, [...TABLE_PAYMENT_KINDS]),
      isNotNull(payments.tableId),
      or(
        isNull(payments.settledAt),
        and(
          eq(payments.serviceDate, today),
          inArray(payments.state, ['outcome_unknown', 'not_charged']),
        ),
      ),
    ),
  )
  return byThing(found.map(({ row, look }) => ({ id: row.tableId, look })))
}

/** The same for the song requests a screen lists. */
export async function readSongLooks(
  tx: Pick<ReadTx, 'select'>,
  venueId: string,
  songRequestIds: readonly string[],
): Promise<ReadonlyMap<string, readonly PaymentLook[]>> {
  if (songRequestIds.length === 0) return new Map()
  const found = await looksWhere(
    tx,
    venueId,
    and(
      inArray(payments.songRequestId, [...songRequestIds]),
      or(isNull(payments.settledAt), eq(payments.state, 'outcome_unknown')),
    ),
  )
  return byThing(found.map(({ row, look }) => ({ id: row.songRequestId, look })))
}

/** The card payments of the Tables screen: whether they are stopped, and the tables to look at. */
export interface TablesPaying {
  readonly cardsStopped: CardsStopped | null
  readonly looks: ReadonlyMap<string, readonly PaymentLook[]>
}

/** What Tables reads of the proof's venue where it has a payment account. */
export async function readTablesPaying(
  pool: DbPool,
  can: Can<'tables.see'>,
  now: Date = new Date(),
): Promise<TablesPaying> {
  const { tenantId, venueId } = placeOf(can, 'tables.see')
  return withTenant(pool, tenantId, async (tx) => {
    const paying = await readPayingNow(tx, venueId, now)
    if (paying === null) return { cardsStopped: null, looks: new Map() }
    return {
      cardsStopped: paying.cardsStopped,
      looks: await readTableLooks(tx, venueId, paying.today),
    }
  })
}
