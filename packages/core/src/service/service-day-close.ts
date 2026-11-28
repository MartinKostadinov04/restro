// The end of a venue's service day (D111, D122 §9; design §4; ticket #84), run by the worker once
// the day has ended. Three things, in one command:
//
//   - the day's sittings and sent orders get their `retain_until`: 18 months from now, the day's
//     end or later (D111). It only ever moves later, so a row an earlier write gave a longer life
//     keeps it, and the purge, which only compares the column, can never cut evidence short;
//   - the phones' action ids on the day's sent orders and payments are cleared, so they don't
//     outlive the night (a repeat of a tap is answered within its service day only);
//   - `service_days` keeps the day's totals ("then only as totals", D111), written once.
//
// The 31-day rows (notes, waiter calls, alerts, pauses, `night` Log entries) carry no column of
// their own: the purge counts their 31 days from their service day (`serviceRetentionCutoffs`).
// This is the only writer of `service_days`, and only for a day that has ended: ending the night
// (`night.end`, the closing hour; `night-end.ts`) does not write it (#571).
// A day is closed once: a repeat finds its `service_days` row and changes nothing (`by_state`).
// A day whose payments or sent orders are still moving waits (`payments_open`, `orders_open`): a
// payment held, cancelling or awaiting the guest at the day's end goes on afterwards, so the
// totals would undercount, and its action id is what answers a repeat of `pay.start`. A payment is
// final once `settled_at` is set (0030's `payments_settled`), a sent order once it is in one of
// `SETTLED_STATES`. A party still Requested, Reserved, Waiting or Seated waits too
// (`reservations_open`), so the door's counts never freeze an unfinished status. The worker tries again on its next run.
//
// The night's open venue alerts are cleared with the close (#162; Martin 10-27): each gets `done_at`
// and one `alert.cleared` Log line, so nobody presses Done on yesterday's alerts and the next night
// starts clean. Not cleared: an alert that ends by itself (a pause, `closesItself`), one only an
// answer closes (the payment questions a card hold waits on, `closesByAnswer`), a money alert, which
// repeats until a person closes it (`untilDone`, D122 §7), and Restro's own (`audience = 'restro'`).
// A close that is refused clears nothing.
//
// Locks, in the fixed order: the day's sittings (by table), its sent orders, the alerts to clear,
// its payments, then the night's reservations and, last, the night's counts (an advisory lock, the
// one a re-roll of the closed night takes too: `lockNightCounts`).

import {
  alerts,
  payments,
  type ReadTx,
  reservations,
  sentOrders,
  serviceDays,
  sittings,
} from '@restro/db'
import { and, eq, inArray, isNotNull, isNull, ne, notInArray, sql } from 'drizzle-orm'

import { ruleOf } from './alert-rules'
import type { ServiceTx } from './definition'
import { appendLogEntry, recordRetainUntil, tableOfAlert } from './log'
import { PAYMENT_UNCONFIRMED_REASONS } from './pay-route'
import { lockNightCounts, reservationCounts } from './reservation-counts'
import { lockNightReservations } from './reservations/rows'
import { accepted, refused, type ServiceResult } from './results'
import { SETTLED_STATES } from './sent-order'

/** What `service_days.totals` holds for a closed day: counts and minor-unit sums only. */
export interface ServiceDayTotals extends FunnelTotals {
  readonly sittings: number
  readonly sentOrders: number
  readonly sentOrdersAdded: number
  readonly sentOrdersNotSent: number
  readonly sentOrdersUnconfirmed: number
  /** The sum of the sent orders that reached the bill (`added`), in minor units. */
  readonly addedMinor: number
  readonly waiterCalls: number
  readonly alerts: number
  readonly pauses: number
  readonly payments: number
  /**
   * What the day's payments captured, tips included, in minor units: the amount at close, before
   * any later refund (`refunded_minor`).
   */
  readonly capturedMinor: number
  readonly tipMinor: number
  /**
   * The day's payments that ended `unconfirmed` and are still unanswered (#115): a settled state,
   * so the close lets the day go while a card hold waits on a manager.
   */
  readonly paymentsUnconfirmed: number
  /** What those hold on the guests' cards, in minor units. */
  readonly unconfirmedMinor: number
  /**
   * The day's payments that carried a tip above zero (D144 §2: tip conversion is this over
   * `payments`). Counted under the same rule as `tipMinor`: a captured payment. With `payments`
   * and `tipMinor` it is money's: `night.view_full` only.
   */
  readonly paymentsTipped: number
}

/**
 * The phone's side of the night (D144 §2), counted from the day's `guest_events` and, for the one
 * timing, from its `sent_order.state` Log entries. Counts of the guest's own taps: they say
 * nothing of what the venue took, so they are `night.view`.
 */
export interface FunnelTotals {
  readonly menusOpened: number
  readonly itemsOpened: number
  readonly linesAdded: number
  readonly linesRemoved: number
  readonly sendsTried: number
  /** `order.send_attempted` with an outcome other than `ok`. */
  readonly sendsRefused: number
  readonly paysStarted: number
  readonly paysFinished: number
  /** `pay.finished` with an outcome other than `ok`. */
  readonly paysFailed: number
  /** Calls opened on a phone; `waiterCalls` counts the service rows, the pair is useful. */
  readonly callsOpened: number
  /** Distinct sittings, so scan-to-send is a rate over sittings and not over taps. */
  readonly sittingsWithMenuOpened: number
  readonly sittingsWithLinesAdded: number
  /** Locale to the number of times it was chosen: `{ bg_BG: 12, en_GB: 3 }`. */
  readonly languageChosen: Readonly<Record<string, number>>
  /**
   * The median seconds the POS took to answer a sent order the phone sent (from `sending` to the
   * answer, whole seconds); null when no sent order of the day was answered by the POS.
   */
  readonly posAnswerSeconds: number | null
}

/** The numbers a night closed before #358 does not hold. */
const FUNNEL_COUNT_KEYS = [
  'menusOpened',
  'itemsOpened',
  'linesAdded',
  'linesRemoved',
  'sendsTried',
  'sendsRefused',
  'paysStarted',
  'paysFinished',
  'paysFailed',
  'callsOpened',
  'sittingsWithMenuOpened',
  'sittingsWithLinesAdded',
] as const satisfies readonly (keyof FunnelTotals)[]

/** What a night's totals may lack: written after the first fourteen (#358). */
type LateKey = keyof FunnelTotals | 'paymentsTipped'

/**
 * A closed day's totals as a reader gets them: the numbers a night closed before #358 never wrote
 * are `null`, which means unknown. They are never 0: a zero would say "nobody opened the menu"
 * about a night nobody counted, and a tip conversion over an unknown count would be a lie.
 * (`posAnswerSeconds` is `null` too when a counted night had no POS answer to take a median of.)
 */
export type ReadServiceDayTotals = Omit<ServiceDayTotals, LateKey> & {
  readonly [K in LateKey]: ServiceDayTotals[K] | null
}

/** The first fourteen numbers: they read 0 where an old close lacks one, as they always did. */
const ORIGINAL_KEYS = [
  'sittings',
  'sentOrders',
  'sentOrdersAdded',
  'sentOrdersNotSent',
  'sentOrdersUnconfirmed',
  'addedMinor',
  'waiterCalls',
  'alerts',
  'pauses',
  'payments',
  'capturedMinor',
  'tipMinor',
  'paymentsUnconfirmed',
  'unconfirmedMinor',
] as const satisfies readonly (keyof ServiceDayTotals)[]

/** A counted number in a stored object: a finite number, else unknown. */
function storedNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Reads what `service_days.totals` holds. The original fourteen read 0 where missing, as before.
 * A key written later (the funnel, `paymentsTipped`) that is absent reads `null`, unknown, and the
 * live count never fills the gap in a closed day (D144: a night is not recomputed from rows that
 * may since have been swept).
 */
export function readStoredTotals(stored: Readonly<Record<string, unknown>>): ReadServiceDayTotals {
  const original = Object.fromEntries(
    ORIGINAL_KEYS.map((key) => [key, storedNumber(stored[key]) ?? 0]),
  ) as unknown as Pick<ServiceDayTotals, (typeof ORIGINAL_KEYS)[number]>
  const counted = Object.fromEntries(
    [...FUNNEL_COUNT_KEYS, 'paymentsTipped', 'posAnswerSeconds'].map((key) => [
      key,
      storedNumber(stored[key]),
    ]),
  ) as unknown as Pick<
    ReadServiceDayTotals,
    (typeof FUNNEL_COUNT_KEYS)[number] | 'paymentsTipped' | 'posAnswerSeconds'
  >
  const language = stored.languageChosen
  const languageChosen =
    typeof language === 'object' && language !== null && !Array.isArray(language)
      ? Object.fromEntries(
          Object.entries(language).flatMap(([locale, n]) => {
            const count = storedNumber(n)
            return count === null ? [] : [[locale, count]]
          }),
        )
      : null
  return { ...original, ...counted, languageChosen }
}

/**
 * The day's totals, read inside a transaction: the close writes them once, and the end-of-night
 * page counts them live while the day is still running (#86).
 */
export async function serviceDayTotals(
  tx: Pick<ReadTx, 'execute'>,
  venueId: string,
  day: string,
): Promise<ServiceDayTotals> {
  // Only a payment still waiting for a person's answer counts as unconfirmed: one answered waits
  // for the worker (its reason is then the answer).
  const unconfirmedReasons = sql.join(
    PAYMENT_UNCONFIRMED_REASONS.map((reason) => sql`${reason}`),
    sql`, `,
  )
  const result = await tx.execute<
    Record<(typeof ORIGINAL_KEYS)[number] | 'paymentsTipped', string>
  >(sql`
    select
      (select count(*) from restro.sittings
        where venue_id = ${venueId} and service_date = ${day}) as "sittings",
      (select count(*) from restro.sent_orders
        where venue_id = ${venueId} and service_date = ${day}) as "sentOrders",
      (select count(*) from restro.sent_orders
        where venue_id = ${venueId} and service_date = ${day} and state = 'added')
        as "sentOrdersAdded",
      (select count(*) from restro.sent_orders
        where venue_id = ${venueId} and service_date = ${day} and state = 'not_sent')
        as "sentOrdersNotSent",
      (select count(*) from restro.sent_orders
        where venue_id = ${venueId} and service_date = ${day} and state = 'unconfirmed')
        as "sentOrdersUnconfirmed",
      (select coalesce(sum(total_minor), 0) from restro.sent_orders
        where venue_id = ${venueId} and service_date = ${day} and state = 'added')
        as "addedMinor",
      (select count(*) from restro.waiter_calls
        where venue_id = ${venueId} and service_date = ${day}) as "waiterCalls",
      (select count(*) from restro.alerts
        where venue_id = ${venueId} and service_date = ${day}) as "alerts",
      (select count(*) from restro.pauses
        where venue_id = ${venueId} and service_date = ${day}) as "pauses",
      (select count(*) from restro.payments
        where venue_id = ${venueId} and service_date = ${day}) as "payments",
      (select coalesce(sum(captured_minor), 0) from restro.payments
        where venue_id = ${venueId} and service_date = ${day}) as "capturedMinor",
      (select coalesce(sum(tip_minor), 0) from restro.payments
        where venue_id = ${venueId} and service_date = ${day} and captured_minor is not null)
        as "tipMinor",
      (select count(*) from restro.payments
        where venue_id = ${venueId} and service_date = ${day} and state = 'unconfirmed'
        and reason in (${unconfirmedReasons})) as "paymentsUnconfirmed",
      (select coalesce(sum(amount_minor), 0) from restro.payments
        where venue_id = ${venueId} and service_date = ${day} and state = 'unconfirmed'
        and reason in (${unconfirmedReasons})) as "unconfirmedMinor",
      (select count(*) from restro.payments
        where venue_id = ${venueId} and service_date = ${day} and captured_minor is not null
        and tip_minor > 0) as "paymentsTipped"`)
  const row = result.rows[0]
  if (row === undefined) throw new Error('the day totals query returned no row')
  const counted = Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, Number(value)]),
  ) as unknown as Omit<ServiceDayTotals, keyof FunnelTotals>
  return { ...counted, ...(await funnelTotals(tx, venueId, day)) }
}

/**
 * The phone's funnel of one day: one pass over the day's `guest_events` (the
 * `(venue_id, service_date, kind)` index serves the day), and one over the day's POS answers. A
 * day with no events gives zeros; the median is `null` where there is nothing to take it of.
 */
export async function funnelTotals(
  tx: Pick<ReadTx, 'execute'>,
  venueId: string,
  day: string,
): Promise<FunnelTotals> {
  const events = await tx.execute<Record<string, unknown>>(sql`
    select
      count(*) filter (where kind = 'menu.opened') as "menusOpened",
      count(*) filter (where kind = 'item.opened') as "itemsOpened",
      count(*) filter (where kind = 'order.line_added') as "linesAdded",
      count(*) filter (where kind = 'order.line_removed') as "linesRemoved",
      count(*) filter (where kind = 'order.send_attempted') as "sendsTried",
      count(*) filter (where kind = 'order.send_attempted' and outcome is distinct from 'ok')
        as "sendsRefused",
      count(*) filter (where kind = 'pay.started') as "paysStarted",
      count(*) filter (where kind = 'pay.finished') as "paysFinished",
      count(*) filter (where kind = 'pay.finished' and outcome is distinct from 'ok')
        as "paysFailed",
      count(*) filter (where kind = 'waiter.call_opened') as "callsOpened",
      count(distinct sitting_id) filter (where kind = 'menu.opened') as "sittingsWithMenuOpened",
      count(distinct sitting_id) filter (where kind = 'order.line_added')
        as "sittingsWithLinesAdded",
      coalesce(
        (select jsonb_object_agg(chosen.locale, chosen.n)
           from (select locale, count(*) as n from restro.guest_events
                  where venue_id = ${venueId} and service_date = ${day}
                    and kind = 'language.chosen' and locale is not null
                  group by locale) chosen),
        '{}'::jsonb) as "languageChosen"
    from restro.guest_events
    where venue_id = ${venueId} and service_date = ${day}`)
  const row = events.rows[0]
  if (row === undefined) throw new Error('the funnel query returned no row')
  // The POS's answer: the time from a sent order entering `sending` to the Log entry that settles
  // it as Added or Not sent from `sending` or `checking`. An answer a person gave later
  // (Unconfirmed to Added) is not the POS's, and a Not sent from `waiting` never reached it.
  const answers = await tx.execute<{ median: string | null }>(sql`
    select round(percentile_cont(0.5) within group (
             order by extract(epoch from entry.at - sent.sent_at)))::text as "median"
      from restro.sent_orders sent
      join restro.log_entries entry on entry.sent_order_id = sent.id
     where sent.venue_id = ${venueId} and sent.service_date = ${day}
       and sent.sent_at is not null
       and entry.kind = 'sent_order.state'
       and entry.from_state in ('sending', 'checking')
       and entry.to_state in ('added', 'not_sent')`)
  const median = answers.rows[0]?.median
  const language = row.languageChosen as Record<string, number | string>
  return {
    ...(Object.fromEntries(
      FUNNEL_COUNT_KEYS.map((key) => [key, Number(row[key])]),
    ) as unknown as Pick<FunnelTotals, (typeof FUNNEL_COUNT_KEYS)[number]>),
    languageChosen: Object.fromEntries(
      Object.entries(language).map(([locale, n]) => [locale, Number(n)]),
    ),
    posAnswerSeconds: median === null || median === undefined ? null : Number(median),
  }
}

/** What an alert's `details.clearedAt` and its Log line's `at` say: the day's close cleared it. */
export const CLEARED_AT_DAY_CLOSE = 'day_close'

/**
 * Locks the day's open venue alerts the close clears: not a pause (it ends by itself), not a
 * question only an answer closes, not Restro's own. The rows are read first, then locked in id
 * order and read again, so a Done pressed in between is not cleared a second time.
 */
async function lockAlertsToClear(stx: ServiceTx, day: string) {
  const open = await stx.tx
    .select({ id: alerts.id, kind: alerts.kind })
    .from(alerts)
    .where(
      and(
        eq(alerts.venueId, stx.venueId),
        eq(alerts.audience, 'venue'),
        eq(alerts.serviceDate, day),
        isNull(alerts.doneAt),
      ),
    )
  const ids = stx.rows.claim(
    'alert',
    open
      .filter((row) => {
        const rule = ruleOf(row.kind, 'venue')
        return !rule.closesItself && !rule.closesByAnswer && rule.untilDone !== true
      })
      .map((row) => row.id),
  )
  if (ids.length === 0) return []
  return stx.tx
    .select({ id: alerts.id, kind: alerts.kind, details: alerts.details })
    .from(alerts)
    .where(and(inArray(alerts.id, ids), isNull(alerts.doneAt)))
    .orderBy(alerts.id)
    .for('update')
}

/**
 * `service_day.close`: closes one ended service day of the venue (see the header). Refused
 * `day_not_ended` for today's service day or a later one, `payments_open` while a payment of the
 * day is not final and `orders_open` while a sent order of the day is not.
 */
export async function closeServiceDay(
  stx: ServiceTx,
  command: { readonly serviceDate: string },
): Promise<ServiceResult> {
  const day = command.serviceDate
  if (day >= stx.serviceDate) return refused(null, 'day_not_ended')
  const [already] = await stx.tx
    .select({ serviceDate: serviceDays.serviceDate })
    .from(serviceDays)
    .where(and(eq(serviceDays.venueId, stx.venueId), eq(serviceDays.serviceDate, day)))
  if (already !== undefined) return accepted(null, { details: { changed: false } })

  const daySittings = await stx.tx
    .select({ tableId: sittings.tableId })
    .from(sittings)
    .where(and(eq(sittings.venueId, stx.venueId), eq(sittings.serviceDate, day)))
  const tableIds = stx.rows.claim(
    'sitting',
    daySittings.map((row) => row.tableId),
  )
  if (tableIds.length > 0) {
    await stx.tx
      .select({ id: sittings.id })
      .from(sittings)
      .where(and(eq(sittings.serviceDate, day), inArray(sittings.tableId, tableIds)))
      .orderBy(sittings.tableId, sittings.id)
      .for('update')
  }
  const sentIds = (
    await stx.tx
      .select({ id: sentOrders.id })
      .from(sentOrders)
      .where(and(eq(sentOrders.venueId, stx.venueId), eq(sentOrders.serviceDate, day)))
  ).map((row) => row.id)
  await stx.rows.sentOrders(sentIds)
  const toClear = await lockAlertsToClear(stx, day)
  const paymentIds = stx.rows.claim(
    'payment',
    (
      await stx.tx
        .select({ id: payments.id })
        .from(payments)
        .where(and(eq(payments.venueId, stx.venueId), eq(payments.serviceDate, day)))
    ).map((row) => row.id),
  )
  if (paymentIds.length > 0) {
    await stx.tx
      .select({ id: payments.id })
      .from(payments)
      .where(inArray(payments.id, paymentIds))
      .orderBy(payments.id)
      .for('update')
  }
  const [livePayment] = await stx.tx
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        eq(payments.serviceDate, day),
        isNull(payments.settledAt),
      ),
    )
    .limit(1)
  if (livePayment !== undefined) return refused(null, 'payments_open')
  const [liveOrder] = await stx.tx
    .select({ id: sentOrders.id })
    .from(sentOrders)
    .where(
      and(
        eq(sentOrders.venueId, stx.venueId),
        eq(sentOrders.serviceDate, day),
        notInArray(sentOrders.state, [...SETTLED_STATES]),
      ),
    )
    .limit(1)
  if (liveOrder !== undefined) return refused(null, 'orders_open')
  // The night's reservations are locked before anything reads them (D144): a door edit in flight
  // lands before the check and the count (or finds the closed night and re-rolls it), and none
  // can slip between the check below and the count. The counts' own lock follows, so a booking
  // written on the night while this runs is counted once it commits, by its own re-roll.
  await lockNightReservations(stx, day)
  await lockNightCounts(stx.tx, stx.venueId, day)
  // A party of the day still Requested, Reserved, Waiting or Seated was not reached by the sweep (it failed,
  // or has not run yet): closing now would freeze unfinished statuses into the door's counts
  // (D144), so the day waits for the next tick. The sweep runs before the close in the same tick.
  const [openParty] = await stx.tx
    .select({ id: reservations.id })
    .from(reservations)
    .where(
      and(
        eq(reservations.venueId, stx.venueId),
        eq(reservations.serviceDate, day),
        isNull(reservations.deletedAt),
        ne(reservations.kind, 'block'),
        inArray(reservations.status, ['requested', 'reserved', 'waiting', 'seated']),
      ),
    )
    .limit(1)
  if (openParty !== undefined) return refused(null, 'reservations_open')

  for (const alert of toClear) {
    await stx.tx
      .update(alerts)
      .set({
        doneAt: sql`now()`,
        doneBy: stx.provenance.actor,
        via: 'worker',
        nextRepeatAt: null,
        // The venue group's message is edited with the end of the night's words, not "Done by".
        details: { ...alert.details, clearedAt: CLEARED_AT_DAY_CLOSE },
        ...stx.provenance,
        updatedAt: sql`now()`,
      })
      .where(eq(alerts.id, alert.id))
    // The line belongs to the night the alert was raised in (not the day the worker runs).
    await appendLogEntry(
      stx.tx,
      {
        tenantId: stx.tenantId,
        venueId: stx.venueId,
        serviceDate: day,
        provenance: stx.provenance,
        via: stx.via,
      },
      {
        kind: 'alert.cleared',
        ...tableOfAlert(alert.details),
        reason: alert.kind,
        details: { alertId: alert.id, at: CLEARED_AT_DAY_CLOSE },
      },
    )
  }

  // 18 months from now: the day has ended, so this is never earlier than 18 months from its end.
  const until = recordRetainUntil(await stx.dbNow())
  const later = (column: typeof sittings.retainUntil | typeof sentOrders.retainUntil) =>
    sql`greatest(coalesce(${column}, ${until}), ${until})`
  const retained = await stx.tx
    .update(sittings)
    .set({ retainUntil: later(sittings.retainUntil), ...stx.provenance, updatedAt: sql`now()` })
    .where(and(eq(sittings.venueId, stx.venueId), eq(sittings.serviceDate, day)))
    .returning({ id: sittings.id })
  const sent = await stx.tx
    .update(sentOrders)
    .set({
      retainUntil: later(sentOrders.retainUntil),
      actionId: null,
      // Matching a late landing stops with the day (#135); the POS ids go with it.
      landingBasis: null,
      ...stx.provenance,
      updatedAt: sql`now()`,
    })
    .where(and(eq(sentOrders.venueId, stx.venueId), eq(sentOrders.serviceDate, day)))
    .returning({ id: sentOrders.id })
  const paid = await stx.tx
    .update(payments)
    .set({ actionId: null, ...stx.provenance, updatedAt: sql`now()` })
    .where(
      and(
        eq(payments.venueId, stx.venueId),
        eq(payments.serviceDate, day),
        isNotNull(payments.actionId),
      ),
    )
    .returning({ id: payments.id })

  const totals = await serviceDayTotals(stx.tx, stx.venueId, day)
  // The door's counts (D144 §3, #408): written with the rest, once, from rows that never expire,
  // read while the night's reservations are locked (above).
  const door = await reservationCounts(stx.tx, stx.venueId, day)
  const closed = await stx.tx
    .insert(serviceDays)
    .values({
      tenantId: stx.tenantId,
      venueId: stx.venueId,
      serviceDate: day,
      totals: { ...totals, ...door },
      ...stx.provenance,
    })
    .onConflictDoNothing()
    .returning({ serviceDate: serviceDays.serviceDate })
  if (closed.length > 0) {
    await stx.log({
      kind: 'service_day.closed',
      details: { closedDate: day, sittings: totals.sittings, sentOrders: totals.sentOrders },
    })
  }
  return accepted(null, {
    details: {
      changed: closed.length > 0,
      sittings: retained.length,
      sentOrders: sent.length,
      payments: paid.length,
      alertsCleared: toClear.length,
    },
  })
}
