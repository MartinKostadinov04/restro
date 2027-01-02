// The mark of what a staff screen reads (#1203): a short hash that Postgres makes of the rows
// behind the screen, so a timed refresh can ask "did anything change?" and read the page only when
// the answer is yes. One tenant-scoped statement; it returns the hash and never the rows.
//
// The hash is of the rows themselves, not of a counter: Log numbers are handed out before commit,
// so the highest number can stand still while an entry with a lower one lands, and not every write
// leaves a Log entry. The columns are taken from `schema.ts`, so a new column of a listed table is
// in the mark by itself; the test holds `schema.ts` to the database's own columns.
//
// What is listed here must cover what the screen's reads take: `screen-mark.test.ts` records the
// statements of those reads and fails on a table that is neither listed for the screen nor in
// `SCREEN_MARK_SLOW_TABLES` with a reason. A slow table is picked up by the screen's full refresh.
import * as db from '@restro/db'
import { getTableColumns, getTableName, type SQL, sql } from 'drizzle-orm'
import type { PgTable } from 'drizzle-orm/pg-core'

import { CAPTURE_STOPPED_STEP } from './capture-state'
import { LATE_ANSWER_KIND, LATE_CHARGE_RETURNED_KIND } from './late-charge'
import { COVERED_VENUES_KEY } from './pause-scope'
import { OPEN_SENT_ORDER_STATES, TONIGHT_LOG_LIMIT } from './read'
import { REFUND_LINE_STEP } from './refund-steps'

/** The screens with a mark. 'tonight' is Tonight's four views: actions, sent, Log and night. */
export const MARK_SCREENS = ['tonight', 'reservations', 'alerts'] as const
export type MarkScreen = (typeof MARK_SCREENS)[number]

export interface ScreenMarkInput {
  readonly tenantId: string
  readonly venueId: string
  readonly screen: MarkScreen
  /** The service day the screen shows (`YYYY-MM-DD`). The mark moves when it does. */
  readonly day: string
}

interface MarkScope {
  readonly venueId: string
  readonly day: string
}

interface MarkTable {
  readonly table: PgTable
  /** Which of its rows the screen can show (`t` is the table), with `order by … limit` if needed. */
  readonly rows: (scope: MarkScope) => SQL
  /**
   * Columns that change while the screen stays the same (leases, heartbeats, probe counts), so
   * they must not move the mark. Each has its reason beside it.
   */
  readonly without?: readonly string[]
  /** Set where the screen takes less than the row: what to hash of `t` instead of the whole row. */
  readonly take?: SQL
}

/** The columns of the table that are in the mark: all but `without`. */
const columnsOf = ({ table, without = [] }: MarkTable): string[] =>
  Object.values(getTableColumns(table))
    .map((column) => column.name)
    .filter((name) => !without.includes(name))

/**
 * A row that changed lately is taken whatever its day or state: a change to an old row (a refund of
 * last week's payment) brings it into the mark. It leaves again a day later, at the cost of one
 * refresh.
 */
const lately = sql.raw(`now() - interval '1 day'`)

const inVenue = ({ venueId }: MarkScope): SQL => sql`t.venue_id = ${venueId}`

/**
 * The open states `sent_orders_open_idx` holds. A sent order that waits for approval is open too,
 * but not in that index, so it is an arm of its own below: one list of all five could use no index.
 */
const indexedOpenStates = sql.raw(
  OPEN_SENT_ORDER_STATES.filter((state) => state !== 'awaiting_approval')
    .map((state) => `'${state}'`)
    .join(', '),
)

/** `job_id` is the run or request that wrote the row last: it moves when a write changes nothing. */
const PROVENANCE_RUN = ['job_id'] as const

const venue: MarkTable = { table: db.venues, rows: ({ venueId }) => sql`t.id = ${venueId}` }
const venueTables: MarkTable = { table: db.venueTables, rows: inVenue }
const areas: MarkTable = { table: db.areas, rows: inVenue }

const sittings: MarkTable = {
  table: db.sittings,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.ended_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN],
}

const sentOrders: MarkTable = {
  table: db.sentOrders,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.service_date = ${day} or t.state in (${indexedOpenStates})
        or t.state = 'awaiting_approval' or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN],
}

const payments: MarkTable = {
  table: db.payments,
  // The refunds whose storno is open are read first, as an array: `in (select …)` inside an `or`
  // makes Postgres test every payment of the venue.
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.settled_at is null or t.service_date = ${day} or t.updated_at > ${lately}
        or (t.receipt_to_bring_at is not null and t.receipt_brought_at is null)
        or t.id = any(array(select r.payment_id from restro.payment_refunds r
          where r.venue_id = ${venueId} and r.storno_at is null)))`,
  // The worker rewrites both at every check of a payment that is still open.
  without: [...PROVENANCE_RUN, 'updated_at'],
}

const paymentRefunds: MarkTable = {
  table: db.paymentRefunds,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.storno_at is null or t.service_date = ${day} or t.updated_at > ${lately}
        or t.failed_at > now() - interval '4 days')`,
  without: [...PROVENANCE_RUN, 'updated_at'],
}

/**
 * The end of the night says that a refund waits for the provider's access (#1290): the last call of
 * each refund that is neither sent nor failed. A waiting refund is asked again every minute, so only
 * how that call ended is taken: the mark moves when a wait begins or ends, not at every call, nor
 * when the first one is about to be made (`attempting`), which nothing on the screen says.
 */
const refundCalls: MarkTable = {
  table: db.paymentSteps,
  rows: ({ venueId }) =>
    sql`t.seq = any(array(select max(s.seq) from restro.payment_steps s
      where s.payment_id = any(array(select r.payment_id from restro.payment_refunds r
          where r.venue_id = ${venueId} and r.provider_refund_ref is null and r.failed_at is null))
        and s.step = ${REFUND_LINE_STEP} and s.outcome <> 'attempting'
      group by split_part(s.idempotency_key, ':', 1)))`,
  take: sql`jsonb_build_array(split_part(t.idempotency_key, ':', 1), t.outcome)`,
}

const paymentLines: MarkTable = {
  table: db.paymentLines,
  rows: ({ venueId }) => sql`t.venue_id = ${venueId} and (t.open or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN, 'updated_at'],
}

const paymentHolds: MarkTable = {
  table: db.paymentHolds,
  rows: ({ venueId }) =>
    sql`t.venue_id = ${venueId} and (t.settled_at is null or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN, 'updated_at'],
}

const paymentAccounts: MarkTable = {
  table: db.paymentAccounts,
  rows: inVenue,
  // The breaker's state is written on the worker's schedule, and no screen reads it. `checks` stays
  // in: it is written only on a change, and Tonight says from it what paying still needs.
  without: ['checked_at', 'breaker', 'updated_at', 'source', 'actor', ...PROVENANCE_RUN],
}

const logEntries: MarkTable = {
  table: db.logEntries,
  // The Log only grows, so the numbers of the newest entries say all. An entry that commits after
  // one with a higher number is still a number the mark did not have.
  // `nulls last` changes no result (`at` is never null) and is how the venue's index is sorted:
  // without it every poll reads and sorts the venue's whole Log.
  rows: ({ venueId }) =>
    sql`t.venue_id = ${venueId}
      order by t.at desc nulls last, t.seq desc limit ${sql.raw(String(TONIGHT_LOG_LIMIT))}`,
  take: sql`t.seq`,
}

const reservations: MarkTable = {
  table: db.reservations,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.service_date = ${day} or t.updated_at > ${lately} or t.status = 'requested'
        or (t.prepay_method is not null and t.prepay_return = 'none'
          and (t.deleted_at is not null or t.status = 'cancelled')))`,
  without: [...PROVENANCE_RUN],
}

const guests: MarkTable = {
  table: db.guests,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.updated_at > ${lately} or t.id in (select r.guest_id from restro.reservations r
        where r.venue_id = ${venueId} and r.service_date = ${day}))`,
  without: [...PROVENANCE_RUN],
}

const reservationNights: MarkTable = {
  table: db.reservationNights,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId} and (t.service_date = ${day} or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN],
}

/** The closed day's totals, which the end of the night shows. */
const serviceDays: MarkTable = {
  table: db.serviceDays,
  rows: ({ venueId, day }) => sql`t.venue_id = ${venueId} and t.service_date = ${day}`,
  without: [...PROVENANCE_RUN],
}

const reservationSettings: MarkTable = { table: db.reservationSettings, rows: inVenue }

const spots: MarkTable = { table: db.spots, rows: inVenue }

const reservationSpots: MarkTable = {
  table: db.reservationSpots,
  rows: ({ venueId, day }) =>
    sql`t.reservation_id in (select r.id from restro.reservations r
      where r.venue_id = ${venueId}
        and (r.service_date = ${day} or r.updated_at > ${lately}))`,
  without: [...PROVENANCE_RUN],
}

// The reservations list and floor plan take far less of three tables than Tonight does.

const openSittingsOf = (venueId: string, column: 'id' | 'service_date'): SQL =>
  sql`select s.${sql.raw(column)} from restro.sittings s
    where s.venue_id = ${venueId} and s.ended_at is null`

/** The plan reads which tables are open: a sitting that ends drops out, which moves the mark. */
const openSittings: MarkTable = {
  table: db.sittings,
  rows: ({ venueId }) => sql`t.venue_id = ${venueId} and t.ended_at is null`,
  without: [...PROVENANCE_RUN],
}

/**
 * The plan reads only which open sittings have a sent order. The date bound narrows nothing the
 * plan shows: it lets the (venue_id, service_date) index serve this, with a day to spare for a
 * changed day end.
 */
const openSittingsWithAnOrder: MarkTable = {
  table: db.sentOrders,
  rows: ({ venueId }) =>
    sql`t.venue_id = ${venueId}
      and t.sitting_id in (${openSittingsOf(venueId, 'id')})
      and t.service_date >= (select min(o.service_date) - 1
        from (${openSittingsOf(venueId, 'service_date')}) as o)
      group by t.sitting_id`,
  take: sql`to_jsonb(t.sitting_id)`,
}

/** The list reads each booking's own prepayment, the bin's too; the plan reads no payment. */
const nightPrepayments: MarkTable = {
  table: db.payments,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and t.id in (select r.prepay_payment_id from restro.reservations r
        where r.venue_id = ${venueId} and r.service_date = ${day})`,
  without: payments.without,
}

/** What the provider said of one of them after it had ended: the list's look at it reads that (#1435). */
const nightLateAnswers: MarkTable = {
  table: db.logEntries,
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId} and t.kind in (${LATE_ANSWER_KIND}, ${LATE_CHARGE_RETURNED_KIND})
      and t.reservation_id in (select r.id from restro.reservations r
        where r.venue_id = ${venueId} and r.service_date = ${day})`,
  take: sql`t.seq`,
}

/**
 * A table's mark that its card payment needs a look (#1290): how the last call for the money of each
 * open payment ended, and whether Restro recorded that it stopped asking. A call is repeated until it
 * is answered, so only its ending is taken.
 */
const captureCalls: MarkTable = {
  table: db.paymentSteps,
  rows: ({ venueId }) =>
    sql`t.seq = any(array(select max(s.seq) from restro.payment_steps s
      where s.payment_id = any(array(select p.id from restro.payments p
          where p.venue_id = ${venueId} and p.settled_at is null))
        and ((s.step = 'capture' and s.outcome in ('done', 'refused'))
          or s.step = ${CAPTURE_STOPPED_STEP})
      group by s.payment_id, s.step))`,
  take: sql`jsonb_build_array(t.payment_id, t.step, t.outcome, t.answer)`,
}

/**
 * The same mark of a shared bill that ended not known, or was left not confirmed: what the provider
 * has said of its cards. The mark goes once every card is answered (`answersIn`), and an answer may
 * leave no other trace: the Log says nothing of a card that was not charged where another was.
 * Once a card is charged, let go
 * or gone, that is its answer for good, so only the first such step is taken. Each refused capture
 * is taken, as it answers its own try: a card tried twice has its answer only with the second. A
 * refused release answers nothing, and is asked again for as long as it is refused, so it is left
 * out.
 */
const sharedCardAnswers: MarkTable = {
  table: db.paymentSteps,
  rows: ({ venueId, day }) =>
    sql`t.seq = any(array(select min(s.seq) from restro.payment_steps s
      where s.payment_id = any(array(select p.id from restro.payments p
          where p.venue_id = ${venueId} and p.service_date = ${day}
            and p.state in ('outcome_unknown', 'unconfirmed') and p.shared_minor is not null))
        and s.step in ('capture', 'release')
        and (s.outcome = 'done' or s.answer in ('landed', 'gone')
          or (s.step = 'capture' and s.outcome = 'refused'))
      group by s.payment_id, s.hold_id, case when s.outcome = 'refused' then s.seq end))`,
  take: sql`t.seq`,
}

const pauses: MarkTable = {
  table: db.pauses,
  // The rows `pausesOfVenue` takes: the venue's own, and a connection pause stored under
  // another venue that lists this one as covered.
  rows: ({ venueId, day }) =>
    sql`(t.venue_id = ${venueId} or (t.scope = 'connection'
        and coalesce(t.details -> ${COVERED_VENUES_KEY}::text, '[]'::jsonb) ? ${venueId}::text))
      and (t.lifted_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
  // A paused connection is probed every few seconds: the count, the next probe, `details`
  // (the breaker's state and the diagnosis: the integration status card reads it, and has no
  // mark; no screen with a mark does) and who wrote the probe. Tonight does show `actor`, as
  // who paused, but only of a pause a person started (`restro_started` is false). The writes
  // that leave a pause active (a probe, a venue that joins) are of connection pauses, which
  // Restro starts. Every other write lifts the pause, and `lifted_at` is in the mark.
  without: [
    'details',
    'probe_count',
    'next_probe_at',
    'updated_at',
    'source',
    'actor',
    ...PROVENANCE_RUN,
  ],
}

const SCREEN_TABLES: Record<MarkScreen, readonly MarkTable[]> = {
  tonight: [
    venue,
    venueTables,
    areas,
    { table: db.bars, rows: inVenue },
    serviceDays,
    { table: db.menuRoutes, rows: inVenue },
    sittings,
    sentOrders,
    {
      table: db.alerts,
      rows: ({ venueId, day }) =>
        sql`t.venue_id = ${venueId}
          and (t.done_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
      // When to ring again, and the Telegram message that rang: delivery, not the screen.
      without: ['next_repeat_at', 'telegram_message_ref', 'updated_at', ...PROVENANCE_RUN],
    },
    {
      table: db.waiterCalls,
      rows: ({ venueId, day }) =>
        sql`t.venue_id = ${venueId} and (t.done_at is null or t.service_date = ${day})`,
      without: [...PROVENANCE_RUN],
    },
    pauses,
    payments,
    paymentRefunds,
    refundCalls,
    captureCalls,
    sharedCardAnswers,
    paymentLines,
    paymentHolds,
    paymentAccounts,
    logEntries,
    reservations,
    guests,
    reservationNights,
    reservationSettings,
    reservationSpots,
    spots,
    {
      table: db.songRequests,
      rows: ({ venueId, day }) =>
        sql`t.venue_id = ${venueId}
          and (t.settled_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
      without: [...PROVENANCE_RUN],
    },
  ],
  reservations: [
    venue,
    venueTables,
    areas,
    openSittings,
    openSittingsWithAnOrder,
    {
      table: db.tableOrders,
      rows: ({ venueId }) =>
        sql`t.venue_id = ${venueId} and t.sitting_id in (select s.id from restro.sittings s
          where s.venue_id = ${venueId} and s.ended_at is null)`,
      // The plan shows only whether the table has something on it, not what a guest is picking.
      take: sql`jsonb_build_array(t.sitting_id, jsonb_array_length(t.lines) > 0)`,
    },
    reservations,
    guests,
    reservationSpots,
    spots,
    { table: db.floorPlans, rows: inVenue },
    { table: db.venueSpotKinds, rows: inVenue },
    reservationSettings,
    reservationNights,
    nightPrepayments,
    nightLateAnswers,
    paymentAccounts,
    pauses,
  ],
  alerts: [
    venue,
    {
      table: db.staffMembers,
      rows: ({ venueId }) =>
        sql`t.id in (select a.staff_member_id from restro.role_assignments a
          where a.venue_id = ${venueId} or a.venue_id is null)`,
    },
    {
      table: db.roleAssignments,
      rows: ({ venueId }) => sql`(t.venue_id = ${venueId} or t.venue_id is null)`,
    },
    {
      table: db.pushSubscriptions,
      rows: ({ venueId }) =>
        sql`t.user_id in (select m.user_id from restro.staff_members m
          join restro.role_assignments a on a.staff_member_id = m.id
          where a.venue_id = ${venueId} or a.venue_id is null)`,
      // Which devices can ring: a use of one changes nothing the list shows.
      take: sql`jsonb_build_array(t.user_id, t.endpoint_hash, t.revoked_at is null)`,
    },
    {
      table: db.logEntries,
      // The Telegram group's news is a new entry, so the last day's say it, and the venue's index
      // reaches them without reading the whole Log for a kind it holds few of.
      rows: ({ venueId }) =>
        sql`t.venue_id = ${venueId} and t.at > ${lately} and t.kind = 'settings.changed'`,
      take: sql`t.seq`,
    },
  ],
}

/** The tables in each screen's mark, for the test that keeps the lists honest. */
export const SCREEN_MARK_TABLES = Object.fromEntries(
  MARK_SCREENS.map((screen) => [
    screen,
    SCREEN_TABLES[screen].map((entry) => getTableName(entry.table)),
  ]),
) as unknown as Record<MarkScreen, readonly string[]>

/** The columns left out of each screen's mark, for the test that they are real columns. */
export const SCREEN_MARK_LEFT_COLUMNS = MARK_SCREENS.flatMap((screen) =>
  SCREEN_TABLES[screen].flatMap((entry) =>
    (entry.without ?? []).map((column) => ({ table: getTableName(entry.table), column })),
  ),
)

/**
 * What each screen's mark takes of its tables, for the test that every real column is either in
 * the mark or left out by name. A table with a `take` is not here: it says itself what it takes.
 */
export const SCREEN_MARK_COLUMNS = MARK_SCREENS.flatMap((screen) =>
  SCREEN_TABLES[screen]
    .filter((entry) => entry.take === undefined)
    .map((entry) => ({
      screen,
      table: getTableName(entry.table),
      taken: columnsOf(entry),
      left: entry.without ?? [],
    })),
)

/**
 * The tables the screens' reads take that are in no mark, or not in the mark of every screen that
 * reads them. A change to one shows at the screen's full refresh (once a minute), not at the next
 * tick.
 */
export const SCREEN_MARK_SLOW_TABLES: Readonly<Record<string, string>> = {
  auth_user: 'account names; a person renames themselves rarely',
  auth_session: 'whether a shared device is signed in; renewed all the time',
  auth_member: 'who may see what',
  auth_organization: 'the organisation, who may see what',
  operators: 'who may see what',
  staff_members: 'names of staff beside past actions',
  role_assignments: 'who may see what',
  roles: 'who may see what',
  shared_devices: 'device names beside past actions',
  menus: 'the menu, edited by someone else and not from these screens',
  nodes: 'the menu',
  placements: 'the menu',
  field_values: 'the menu, item names included',
  source_links: 'the menu',
  integrations: 'the connection; its trouble reaches the screens as a pause or an alert',
  places: "the POS's tables, matched to ours by the worker's table reading",
  publish_pointers: 'which menu is published, changed from the Studio',
  songs: "a song's title, which does not change once asked for",
  tenants: 'the organisation itself',
}

/**
 * One hash of a set of rows, whatever order they are found in. `values` is what to take of a row,
 * `from` where the rows come from.
 *
 * `record_send` gives a row's values as Postgres sends them to a client in binary: how many there
 * are, then each with its length, null having a length of its own. So null, "" and "null" stay
 * apart, and no value can run into the next. Unlike the text of a row it does not depend on the
 * session's time zone, date style or float digits, and it is cheaper than text or JSON to make.
 *
 * Each row becomes a hash of a fixed length, so rows cannot run into each other either, and what is
 * sorted is short and compared by bytes. The collation belongs inside: named at the `order by` it
 * makes a second expression, and Postgres then hashes every row twice.
 */
export function hashOfRows(values: SQL, from: SQL): SQL {
  return sql`(select md5(coalesce(string_agg(x.r, '' order by x.r), ''))
    from (select md5(record_send(row(${values}))) collate "C" as r from ${from}) as x)`
}

function rowsOf(entry: MarkTable, scope: MarkScope): SQL {
  const columns = columnsOf(entry).map((name) => `t."${name}"`)
  return hashOfRows(
    entry.take ?? sql.raw(columns.join(', ')),
    sql`${sql.raw(`restro.${getTableName(entry.table)} as t`)} where ${entry.rows(scope)}`,
  )
}

/** The screen's mark. Two calls agree exactly when the rows the screen reads are the same. */
export async function readScreenMark(pool: db.DbPool, input: ScreenMarkInput): Promise<string> {
  const scope = { venueId: input.venueId, day: input.day }
  const parts = SCREEN_TABLES[input.screen].map((entry) => rowsOf(entry, scope))
  return db.withTenant(pool, input.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ mark: string }>(
      sql`select md5(jsonb_build_array(${input.day}::text, ${sql.join(parts, sql`, `)})::text)
        as mark`,
    )
    const mark = rows[0]?.mark
    if (mark === undefined) throw new Error('screen mark: no answer')
    return mark
  })
}
