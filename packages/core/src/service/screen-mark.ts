// The mark of what a staff screen reads (#1203): a short hash that Postgres makes of the rows
// behind the screen, so a timed refresh can ask "did anything change?" and read the page only when
// the answer is yes. One tenant-scoped statement; it returns the hash and never the rows.
//
// The hash is of the rows themselves, not of a counter: Log numbers are handed out before commit,
// so the highest number can stand still while an entry with a lower one lands, and not every write
// leaves a Log entry. A new column of a listed table is in the mark by itself.
//
// What is listed here must cover what the screen's reads take: `screen-mark.test.ts` records the
// statements of those reads and fails on a table that is neither listed for the screen nor in
// `SCREEN_MARK_SLOW_TABLES` with a reason. A slow table is picked up by the screen's full refresh.
import { type DbPool, withTenant } from '@restro/db'
import { type SQL, sql } from 'drizzle-orm'

import { COVERED_VENUES_KEY } from './pause-scope'
import { OPEN_SENT_ORDER_STATES, TONIGHT_LOG_LIMIT } from './read'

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
  readonly table: string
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

const venue: MarkTable = { table: 'venues', rows: ({ venueId }) => sql`t.id = ${venueId}` }
const venueTables: MarkTable = { table: 'tables', rows: inVenue }
const areas: MarkTable = { table: 'areas', rows: inVenue }

const sittings: MarkTable = {
  table: 'sittings',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.ended_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN],
}

const sentOrders: MarkTable = {
  table: 'sent_orders',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.service_date = ${day} or t.state in (${indexedOpenStates})
        or t.state = 'awaiting_approval' or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN],
}

const payments: MarkTable = {
  table: 'payments',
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
  table: 'payment_refunds',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.storno_at is null or t.service_date = ${day} or t.updated_at > ${lately}
        or t.failed_at > now() - interval '4 days')`,
  without: [...PROVENANCE_RUN, 'updated_at'],
}

const paymentLines: MarkTable = {
  table: 'payment_lines',
  rows: ({ venueId }) => sql`t.venue_id = ${venueId} and (t.open or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN, 'updated_at'],
}

const paymentHolds: MarkTable = {
  table: 'payment_holds',
  rows: ({ venueId }) =>
    sql`t.venue_id = ${venueId} and (t.settled_at is null or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN, 'updated_at'],
}

const paymentAccounts: MarkTable = {
  table: 'payment_accounts',
  rows: inVenue,
  // The breaker's state is written on the worker's schedule, and no screen reads it. `checks` stays
  // in: it is written only on a change, and Tonight says from it what paying still needs.
  without: ['checked_at', 'breaker', 'updated_at', 'source', 'actor', ...PROVENANCE_RUN],
}

const logEntries: MarkTable = {
  table: 'log_entries',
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
  table: 'reservations',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.service_date = ${day} or t.updated_at > ${lately} or t.status = 'requested'
        or (t.prepay_method is not null and t.prepay_return = 'none'
          and (t.deleted_at is not null or t.status = 'cancelled')))`,
  without: [...PROVENANCE_RUN],
}

const guests: MarkTable = {
  table: 'guests',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and (t.updated_at > ${lately} or t.id in (select r.guest_id from restro.reservations r
        where r.venue_id = ${venueId} and r.service_date = ${day}))`,
  without: [...PROVENANCE_RUN],
}

const reservationNights: MarkTable = {
  table: 'reservation_nights',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId} and (t.service_date = ${day} or t.updated_at > ${lately})`,
  without: [...PROVENANCE_RUN],
}

/** The closed day's totals, which the end of the night shows. */
const serviceDays: MarkTable = {
  table: 'service_days',
  rows: ({ venueId, day }) => sql`t.venue_id = ${venueId} and t.service_date = ${day}`,
  without: [...PROVENANCE_RUN],
}

const reservationSettings: MarkTable = { table: 'reservation_settings', rows: inVenue }

const spots: MarkTable = { table: 'spots', rows: inVenue }

const reservationSpots: MarkTable = {
  table: 'reservation_spots',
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
  table: 'sittings',
  rows: ({ venueId }) => sql`t.venue_id = ${venueId} and t.ended_at is null`,
  without: [...PROVENANCE_RUN],
}

/**
 * The plan reads only which open sittings have a sent order. The date bound narrows nothing the
 * plan shows: it lets the (venue_id, service_date) index serve this, with a day to spare for a
 * changed day end.
 */
const openSittingsWithAnOrder: MarkTable = {
  table: 'sent_orders',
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
  table: 'payments',
  rows: ({ venueId, day }) =>
    sql`t.venue_id = ${venueId}
      and t.id in (select r.prepay_payment_id from restro.reservations r
        where r.venue_id = ${venueId} and r.service_date = ${day})`,
  without: payments.without,
}

const SCREEN_TABLES: Record<MarkScreen, readonly MarkTable[]> = {
  tonight: [
    venue,
    venueTables,
    areas,
    { table: 'bars', rows: inVenue },
    serviceDays,
    { table: 'menu_routes', rows: inVenue },
    sittings,
    sentOrders,
    {
      table: 'alerts',
      rows: ({ venueId, day }) =>
        sql`t.venue_id = ${venueId}
          and (t.done_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
      // When to ring again, and the Telegram message that rang: delivery, not the screen.
      without: ['next_repeat_at', 'telegram_message_ref', 'updated_at', ...PROVENANCE_RUN],
    },
    {
      table: 'waiter_calls',
      rows: ({ venueId, day }) =>
        sql`t.venue_id = ${venueId} and (t.done_at is null or t.service_date = ${day})`,
      without: [...PROVENANCE_RUN],
    },
    {
      table: 'pauses',
      // The rows `pausesOfVenue` takes: the venue's own, and a connection pause stored under
      // another venue that lists this one as covered.
      rows: ({ venueId, day }) =>
        sql`(t.venue_id = ${venueId} or (t.scope = 'connection'
            and coalesce(t.details -> ${COVERED_VENUES_KEY}::text, '[]'::jsonb) ? ${venueId}::text))
          and (t.lifted_at is null or t.service_date = ${day} or t.updated_at > ${lately})`,
      // A paused connection is probed every few seconds: the count, the next probe, `details`
      // (the breaker's state and the diagnosis: the integration status card reads it, and has no
      // mark; no screen with a mark does) and who wrote the probe.
      without: [
        'details',
        'probe_count',
        'next_probe_at',
        'updated_at',
        'source',
        'actor',
        ...PROVENANCE_RUN,
      ],
    },
    payments,
    paymentRefunds,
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
      table: 'song_requests',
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
      table: 'table_orders',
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
    { table: 'floor_plans', rows: inVenue },
    { table: 'venue_spot_kinds', rows: inVenue },
    reservationSettings,
    reservationNights,
    nightPrepayments,
  ],
  alerts: [
    venue,
    {
      table: 'staff_members',
      rows: ({ venueId }) =>
        sql`t.id in (select a.staff_member_id from restro.staff_assignments a
          where a.venue_id = ${venueId})`,
    },
    { table: 'staff_assignments', rows: inVenue },
    {
      table: 'push_subscriptions',
      rows: ({ venueId }) =>
        sql`t.user_id in (select m.user_id from restro.staff_members m
          join restro.staff_assignments a on a.staff_member_id = m.id
          where a.venue_id = ${venueId})`,
      // Which devices can ring: a use of one changes nothing the list shows.
      take: sql`jsonb_build_array(t.user_id, t.endpoint_hash, t.revoked_at is null)`,
    },
    {
      table: 'log_entries',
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
  MARK_SCREENS.map((screen) => [screen, SCREEN_TABLES[screen].map((entry) => entry.table)]),
) as unknown as Record<MarkScreen, readonly string[]>

/** The columns left out of each screen's mark, for the test that they are real columns. */
export const SCREEN_MARK_LEFT_COLUMNS = MARK_SCREENS.flatMap((screen) =>
  SCREEN_TABLES[screen].flatMap((entry) =>
    (entry.without ?? []).map((column) => ({ table: entry.table, column })),
  ),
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
  staff_assignments: 'who may see what',
  venue_roles: 'who may see what',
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

function rowsOf(entry: MarkTable, scope: MarkScope): SQL {
  const table = sql.raw(`restro.${entry.table} as t`)
  const left = [...(entry.without ?? [])].map((column) => `'${column}'`).join(', ')
  const whole =
    left === '' ? sql`to_jsonb(t)` : sql`(to_jsonb(t) - array[${sql.raw(left)}]::text[])`
  const taken = entry.take ?? whole
  // Sorted by the value itself, so the order never depends on how the rows were found. JSON keeps
  // null, "" and a missing value apart.
  return sql`(select md5(coalesce(jsonb_agg(x.r order by x.r)::text, ''))
    from (select ${taken} as r from ${table} where ${entry.rows(scope)}) as x)`
}

/** The screen's mark. Two calls agree exactly when the rows the screen reads are the same. */
export async function readScreenMark(pool: DbPool, input: ScreenMarkInput): Promise<string> {
  const scope = { venueId: input.venueId, day: input.day }
  const parts = SCREEN_TABLES[input.screen].map((entry) => rowsOf(entry, scope))
  return withTenant(pool, input.tenantId, async (tx) => {
    const { rows } = await tx.execute<{ mark: string }>(
      sql`select md5(jsonb_build_array(${input.day}::text, ${sql.join(parts, sql`, `)})::text)
        as mark`,
    )
    const mark = rows[0]?.mark
    if (mark === undefined) throw new Error('screen mark: no answer')
    return mark
  })
}
