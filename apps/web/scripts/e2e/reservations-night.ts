// The reservations fixture of the Tonight test club (#326): one night's book as the service paths
// leave it, a night that has passed, and the Log entries one reservation's history is made of.
// Raw SQL on the reservation tables, so it lives under `e2e/` like the payment fixture does (the
// write-target guard skips such folders); `../seed-tonight-e2e.ts` calls it with its own pool.
//
// It owns its own rows: every run clears the club's reservations and starts the night again, so no
// story inherits another's. Nothing here is a Restro write path — a fixture is not app code.
import { createHash } from 'node:crypto'

import { newId } from '@restro/core'
import type pg from 'pg'

/** What the scene needs of the fixture. */
export interface ReservationsWorld {
  readonly owner: pg.Pool
  readonly tenantId: string
  readonly venueId: string
  /** The venue's current service day, as the fixture's own clock reads it. */
  readonly day: string
  /** The venue's time zone, so a night's hours are the club's own. */
  readonly timezone: string
  /** A staff member of the club, to name in the Log (`sm_`). */
  readonly staffId: string
}

/** The two nights a scene writes, so the spec can ask for them by name. */
export interface SeededNights {
  /** The venue's current service day, the night the book is set for. */
  readonly day: string
  /** The night before it, which holds one finished booking and reads as a record. */
  readonly before: string
}

/**
 * The scenes: a night as it runs, the same with the owner's switch on for the past, the same
 * with the club's pay-first settings set, so the pay rule a party carries has a table's own rule
 * above it (#334), and the night Change tables is tried on (#331): four spots with a Table each,
 * two parties at their tables, one of them with a bill, and a bill on a table nobody holds; the
 * night two linked groups are seen on (#540): Иванова on three tables (two next to each other,
 * one apart) and Петров on two, each table with a bill read, one of Иванова's not read at all;
 * and the requests night (#578): two online requests nobody has answered yet, one to confirm and
 * one to decline; the prepayment night (#583): two bookings whose prepayment is still wanted,
 * one guest with an email and one without, on a venue whose card payments are on; and the
 * prepayment receipt night (#585): a booking whose prepayment was taken and whose receipt the till
 * owes.
 */
export const RESERVATION_SCENES = [
  'book',
  'book-past-open',
  'book-pay-rule',
  'book-change-tables',
  'book-requests',
  'book-linked-groups',
  'book-prepay-receipt',
  'book-prepayment',
] as const
export type ReservationScene = (typeof RESERVATION_SCENES)[number]

/** The tables this fixture writes, cleared newest-dependency-first before each run. */
const OWNED = [
  'log_entries',
  // Only the bookings' prepayments (#585): a table's payments are the night's (`night <name>`).
  'payments',
  'reservation_spots',
  'reservations',
  'reservation_nights',
  'guest_private_notes',
  'guests',
  'spots',
  'floor_plans',
  'venue_spot_kinds',
  'reservation_settings',
] as const

const SEED = ['restro', 'system', 'e2e-seed'] as const

/** The names on the book, so the spec and the fixture say the same thing. */
export const BOOK = {
  late: 'Иванова',
  coming: 'Димитров',
  seated: 'Петров',
  undone: 'Георгиев',
  passed: 'Тодорова',
  spot: 'Маса 7',
  booth: 'Сепаре 1',
  /** The blocked spot of the plan, and the reason it carries (#327). */
  blocked: 'Маса 8',
  blockedReason: 'repair',
  /** A name too long for a spot at 390 px: it clips there and reads whole in the sheet. */
  longName: 'Бар 12 вляво',
  /** A spot that is not a table, so it is never offered a phone code (D134, log 1.68). */
  standing: 'Правостоящи до сцената',
  /** A kind the plan does not offer as a filter, to prove `filters` is honoured. */
  counter: 'Бар плот',
  /** Change tables (#331): the party booked on a spot later tonight, in the way of Димитров. */
  later: 'Колев',
  /** Linked groups (#540): the party's spots, as the plan and Tonight's sheet name them. */
  groupApart: 'Бар 13',
  groupNeighbour: 'Маса 10',
  phone: '+359888123456',
  /** The guest record's key: digits only, as the guests table keeps it (D140). */
  phoneKey: '359888123456',
  note: 'Торта в 01:00',
  /** The online requests of the requests night (#578): one is confirmed, one declined. */
  requested: 'Стоянова',
  requestedToo: 'Николова',
  /** A spot nobody holds tonight, for the request's Confirm. */
  free: 'Маса 9',
  /** The prepayment night (#585): the guest whose prepayment's receipt the till owes. */
  prepaid: 'Колева',
  /** The prepayment night (#583): the guest with an email on record, and the one without. */
  pendingEmail: 'Христова',
  pendingNoEmail: 'Ангелова',
  pendingAddress: 'hristova@example.test',
  /** What the venue's prepayment asks, minor units. */
  prepaymentMinor: 2000,
} as const

/** The job id the prepayment night's paying set-up carries, so every run can take it away again. */
const PREPAY_SEED_JOB = 'e2e-seed-prepayment'
/** The numbers of the hidden payment tables that night adds, one per bar (D122 §8). */
const PREPAY_TABLE_PREFIX = 'E2E-PAY-'

/** The club's one regular on the venue's list (#333): three letters of the name suggest him. */
export const REGULAR = {
  name: 'Стефан Редовен',
  phone: '+359 888 777 100',
  phoneKey: '359888777100',
} as const

/** The club's two plans, so the spec can pick the one it means (D134, log 1.28). */
export const PLANS = { main: 'Основна зала', terrace: 'Тераса' } as const

/**
 * The club's own spot kinds: key, the word staff read, its legend symbol, whether the plan offers
 * it as a filter, its default seats and its place in the list. `Бар` does not filter, so a kind
 * left out of the filter bar is covered too.
 */
export const PLAN_KINDS = [
  ['table', 'Маси', 'table', true, 4, 'a0'],
  ['booth', 'Сепарета', 'booth', true, 6, 'a1'],
  ['stool', 'Бар столове', 'stool', true, 1, 'a2'],
  ['standing', 'Правостоящи', 'standing', true, null, 'a3'],
  ['counter', 'Бар', 'counter', false, null, 'a4'],
] as const satisfies readonly (readonly [string, string, string, boolean, number | null, string])[]

export async function seedReservationsNight(
  world: ReservationsWorld,
  scene: ReservationScene = 'book',
): Promise<SeededNights> {
  const { owner, tenantId, venueId, day, timezone, staffId } = world
  for (const table of OWNED) {
    if (table === 'log_entries') {
      await owner.query(
        `delete from restro.log_entries
         where tenant_id = $1 and (reservation_id is not null or guest_id is not null)`,
        [tenantId],
      )
    } else if (table === 'payments') {
      await owner.query(
        `delete from restro.payments where tenant_id = $1 and kind = 'prepayment'`,
        [tenantId],
      )
    } else {
      await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenantId])
    }
  }

  // The prepayment night's paying set-up (#583), taken away on every run: the account it connected,
  // the venue's legal details it filled in, and the payment tables it added.
  const ours = await owner.query(
    'delete from restro.payment_accounts where venue_id = $1 and job_id = $2',
    [venueId, PREPAY_SEED_JOB],
  )
  if ((ours.rowCount ?? 0) > 0) {
    await owner.query(
      `update restro.venues set settings = settings - 'legalDetails' where id = $1`,
      [venueId],
    )
  }
  await owner.query('delete from restro.tables where venue_id = $1 and number like $2', [
    venueId,
    `${PREPAY_TABLE_PREFIX}%`,
  ])

  // The venue's one turn time (D135), and the owner's switch for correcting a night that passed.
  await owner.query(
    `insert into restro.reservation_settings
       (tenant_id, venue_id, turn_minutes, edit_past_nights, source, actor, job_id)
     values ($1, $2, 120, $3, $4, $5, $6)`,
    [tenantId, venueId, scene === 'book-past-open', ...SEED],
  )

  // The club's floor (#327): two plans, so the picker has something to pick, and the club's own
  // spot kinds, each with its legend symbol, whether the plan filters by it and its default seats
  // — D134 gives a kind those three and no rule beyond them.
  const planId = newId('fp')
  const otherPlanId = newId('fp')
  for (const [id, name, current] of [
    [planId, PLANS.main, true],
    [otherPlanId, PLANS.terrace, false],
  ] as const) {
    await owner.query(
      `insert into restro.floor_plans (id, tenant_id, venue_id, name, is_current, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, tenantId, venueId, name, current, ...SEED],
    )
  }
  for (const [key, label, symbol, filters, seats, sortKey] of PLAN_KINDS) {
    await owner.query(
      `insert into restro.venue_spot_kinds
         (tenant_id, venue_id, key, label, symbol, filters, default_seats, sort_key,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [tenantId, venueId, key, label, symbol, filters, seats, sortKey, ...SEED],
    )
  }

  // A Table for the first spot, so its sheet can say which Table orders go onto (rule 3: our own
  // id, never a code). A club's bar stools have none, which is the point of the pair.
  const clubTables = (
    await owner.query<{ id: string }>(
      `select id from restro.tables where tenant_id = $1 and archived_at is null
       order by number limit 6`,
      [tenantId],
    )
  ).rows.map((row) => row.id)
  const firstTable = clubTables[0]
  // Change tables (#331) needs codes to follow: Маса 9, Сепаре 1 and Бар 13 get Tables 2–4 too.
  const moving = scene === 'book-change-tables'
  // Linked groups (#540) need the same codes, and open sittings to make the groups of.
  const linked = scene === 'book-linked-groups'
  const tableOf = (index: number) => (moving || linked ? (clubTables[index] ?? null) : null)

  // #334: the pay-rule scene gives the club the house rule a club runs on — everything on the
  // bill — and gives the one spot that has a Table a rule of its own, which is what beats the rule
  // a party carries (D122 §5). Every other scene leaves the venue with no pay-first settings at
  // all, which is how every other spec has always found it.
  if (scene === 'book-pay-rule') {
    await owner.query(`update restro.venues set settings = settings || $2::jsonb where id = $1`, [
      venueId,
      JSON.stringify({
        payFirst: {
          itemMode: 'on_bill',
          applies: false,
          groups: {},
          tables: firstTable === undefined ? {} : { [firstTable]: true },
        },
      }),
    ])
  } else {
    await owner.query(`update restro.venues set settings = settings - 'payFirst' where id = $1`, [
      venueId,
    ])
  }

  /** One spot of the plan: a shape out of the folder and whole numbers, as #327 checks them. */
  const spot = async (one: {
    name: string
    kind: string
    shape: string
    x: number
    y: number
    width: number
    height: number
    rotation?: number
    seats?: number | null
    tableId?: string | null
    planId?: string
  }): Promise<string> => {
    const id = newId('sp')
    await owner.query(
      `insert into restro.spots
         (id, tenant_id, venue_id, plan_id, name, kind, shape, x, y, width, height, rotation,
          seats, table_id, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        id,
        tenantId,
        venueId,
        one.planId ?? planId,
        one.name,
        one.kind,
        one.shape,
        one.x,
        one.y,
        one.width,
        one.height,
        one.rotation ?? 0,
        one.seats ?? null,
        one.tableId ?? null,
        ...SEED,
      ],
    )
    return id
  }
  const table7 = await spot({
    name: BOOK.spot,
    kind: 'table',
    shape: 'rect',
    x: 40,
    y: 40,
    width: 80,
    height: 80,
    seats: 4,
    tableId: firstTable ?? null,
  })
  const booth1 = await spot({
    name: BOOK.booth,
    kind: 'booth',
    shape: 'booth',
    x: 160,
    y: 40,
    width: 120,
    height: 80,
    seats: 6,
    tableId: tableOf(2),
  })
  const table8 = await spot({
    name: BOOK.blocked,
    kind: 'table',
    shape: 'circle',
    x: 320,
    y: 40,
    width: 80,
    height: 80,
    seats: 2,
  })
  const table9 = await spot({
    name: 'Маса 9',
    kind: 'table',
    shape: 'rect',
    x: 440,
    y: 40,
    width: 80,
    height: 80,
    rotation: 15,
    tableId: tableOf(1),
  })
  const longStool = await spot({
    name: BOOK.longName,
    kind: 'stool',
    shape: 'circle',
    x: 40,
    y: 180,
    width: 40,
    height: 40,
  })
  const bar13 = await spot({
    name: BOOK.groupApart,
    kind: 'stool',
    shape: 'circle',
    x: 100,
    y: 180,
    width: 40,
    height: 40,
    tableId: tableOf(3),
  })
  await spot({
    name: BOOK.standing,
    kind: 'standing',
    shape: 'pill',
    x: 180,
    y: 170,
    width: 220,
    height: 60,
  })
  await spot({
    name: BOOK.counter,
    kind: 'counter',
    shape: 'pill',
    x: 440,
    y: 180,
    width: 80,
    height: 240,
  })
  // The neighbour of Маса 9, close enough for one outline around both (#540).
  const table10 = linked
    ? await spot({
        name: BOOK.groupNeighbour,
        kind: 'table',
        shape: 'rect',
        x: 560,
        y: 40,
        width: 80,
        height: 80,
        tableId: tableOf(4),
      })
    : null
  // The second plan has a spot of its own, so picking it changes what is drawn.
  await spot({
    name: 'Тераса 1',
    kind: 'table',
    shape: 'rect',
    x: 40,
    y: 40,
    width: 100,
    height: 70,
    planId: otherPlanId,
  })

  // One guest record, because a telephone number lives in exactly one place (D140).
  const guestId = newId('gu')
  await owner.query(
    `insert into restro.guests
       (id, tenant_id, venue_id, phone_key, name, phone, email, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, 'ivanova@example.test', $7, $8, $9)`,
    [guestId, tenantId, venueId, BOOK.phoneKey, BOOK.late, BOOK.phone, ...SEED],
  )
  // One regular, for the booking form's suggestion and the guest's card (#333).
  await owner.query(
    `insert into restro.guests
       (id, tenant_id, venue_id, phone_key, name, phone, is_regular, source, actor, job_id)
     values ($1, $2, $3, $4, $5, $6, true, $7, $8, $9)`,
    [newId('gu'), tenantId, venueId, REGULAR.phoneKey, REGULAR.name, REGULAR.phone, ...SEED],
  )
  // A private list is kept by a staff member signed in as themselves (D140): the owner gets a
  // staff record of their own, with no role here (an owner holds everything anyway).
  const ownerUser = (
    await owner.query<{ id: string }>(
      `select u.id from restro.auth_user u
         join restro.auth_member m on m.user_id = u.id
       where m.organization_id = $1 and m.role = 'owner'
       limit 1`,
      [tenantId],
    )
  ).rows[0]?.id
  if (ownerUser !== undefined) {
    await owner.query(
      `insert into restro.staff_members (id, tenant_id, display_name, user_id, source, actor, job_id)
       select $1, $2, 'Tonight Owner', $3, $4, $5, $6
       where not exists (
         select 1 from restro.staff_members where tenant_id = $2 and user_id = $3
       )`,
      [newId('sm'), tenantId, ownerUser, ...SEED],
    )
  }

  /** One line of the book. `at` is an interval from now, or an hour of the service day. */
  const reservation = async (one: {
    serviceDate: string
    starts: string
    kind: 'booking' | 'walk_in'
    status: string
    partySize: number
    label?: string | null
    guest?: boolean
    note?: string | null
    reason?: string | null
    seated?: string | null
    ended?: string | null
    spots?: readonly string[]
  }): Promise<string> => {
    const id = newId('rv')
    await owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, ends_at, kind, status, party_size,
          guest_id, party_label, note, reason, made_by, seated_at, ended_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, ${one.starts}, ${one.starts} + interval '120 minutes', $5, $6, $7,
               $8, $9, $10, $11, $12, ${one.seated ?? 'null'}, ${one.ended ?? 'null'},
               'staff', $13, 'e2e-seed')`,
      [
        id,
        tenantId,
        venueId,
        one.serviceDate,
        one.kind,
        one.status,
        one.partySize,
        one.guest === true ? guestId : null,
        one.guest === true ? null : (one.label ?? null),
        one.note ?? null,
        one.reason ?? null,
        staffId,
        `staff:${staffId}`,
      ],
    )
    for (const spotId of one.spots ?? []) {
      await owner.query(
        `insert into restro.reservation_spots
           (tenant_id, reservation_id, spot_id, held_from, held_to, source, actor, job_id)
         values ($1, $2, $3, ${one.starts}, ${one.starts} + interval '120 minutes', 'staff', $4,
                 'e2e-seed')`,
        [tenantId, id, spotId, `staff:${staffId}`],
      )
    }
    return id
  }

  /** An hour of the service day in the venue's own zone. */
  const hourOf = (date: string, hour: string) =>
    `(timestamp '${date} ${hour}' at time zone '${timezone}')`

  // Tonight, in arrival order. The late one is past its hour with nobody there (nothing is freed
  // by itself); the cancelled one is the club's own undo of a mis-tapped walk-in (#329).
  const seated = await reservation({
    serviceDate: day,
    starts: `now() - interval '90 minutes'`,
    kind: 'walk_in',
    status: 'seated',
    partySize: 2,
    label: BOOK.seated,
    seated: `now() - interval '85 minutes'`,
    // Linked groups: Петров sits on the two tables at the other end of the room.
    spots: linked && table10 !== null ? [table9, table10] : [booth1],
  })
  // On the Change tables night Иванова is already at her table, with a sent order on its bill.
  const late = await reservation({
    serviceDate: day,
    starts: `now() - interval '40 minutes'`,
    kind: 'booking',
    status: moving || linked ? 'seated' : 'reserved',
    partySize: 4,
    guest: true,
    note: BOOK.note,
    ...(moving || linked ? { seated: `now() - interval '35 minutes'` } : {}),
    // Linked groups: Иванова sits on Маса 7 and Сепаре 1, which touch, and on Бар 13, which stands
    // apart from them.
    spots: linked ? [table7, booth1, bar13] : [table7],
  })
  await reservation({
    serviceDate: day,
    starts: `now() + interval '90 minutes'`,
    kind: 'booking',
    status: 'reserved',
    partySize: 6,
    label: BOOK.coming,
  })
  if (moving) {
    // Колев holds Бар 12 вляво from an hour on, which is in the way of Димитров's stretch.
    await reservation({
      serviceDate: day,
      starts: `now() + interval '60 minutes'`,
      kind: 'booking',
      status: 'reserved',
      partySize: 2,
      label: BOOK.later,
      spots: [longStool],
    })
    // The tables the night left open, as the door would have: Иванова's with a bill on it,
    // Петров's with none, and Бар 13's with a bill and nobody holding the spot (a waiter opened
    // it). `night empty` ran first, so no other sitting is open.
    const open = async (tableId: string | undefined, bill: boolean, sentOrder = false) => {
      if (tableId === undefined) throw new Error('the club has fewer than four tables')
      const sittingId = newId('st')
      await owner.query(
        `insert into restro.sittings
           (id, tenant_id, venue_id, table_id, service_date, opened_how, opened_at,
            had_bill_lines, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'one', now() - interval '35 minutes', $6, $7, $8, $9)`,
        [sittingId, tenantId, venueId, tableId, day, bill, ...SEED],
      )
      // A sent order its phones placed: the one thing that makes the door ask "is it the same party?"
      // (#419). A bill the POS showed (`had_bill_lines`) is the open-bill warning's, not that.
      if (!sentOrder) return
      await owner.query(
        `insert into restro.sent_orders
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, reference, state,
            lines, total_minor, action_id, sent_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 'on_bill', 'R4K9TX', 'added', $7::jsonb, 900, $8,
                 now() - interval '30 minutes', 'guest', 'guest', $9)`,
        [
          newId('so'),
          tenantId,
          venueId,
          tableId,
          sittingId,
          day,
          JSON.stringify([
            {
              id: newId('ol'),
              itemId: newId('nd'),
              optionIds: [],
              qty: 1,
              unitMinor: 900,
              name: 'Mojito',
              optionNames: [],
            },
          ]),
          crypto.randomUUID(),
          SEED[2],
        ],
      )
    }
    await open(clubTables[0], true)
    await open(clubTables[2], false)
    await open(clubTables[3], true, true)
  }
  if (linked) {
    // Linked groups (#540): every table of the two parties is open, and each has a bill read well
    // but Бар 13's Table 4, whose reading failed with no good one before it (rule 6). Иванова's
    // tables are 1, 3 and 4 (€15.00, €7.00 and not known), Петров's 2 and 5 (€2.00 and €3.00).
    const reads: readonly (readonly [number, number | null])[] = [
      [0, 1500],
      [1, 200],
      [2, 700],
      [3, null],
      [4, 300],
    ]
    for (const [index, totalMinor] of reads) {
      const tableId = clubTables[index]
      if (tableId === undefined) throw new Error('the club has fewer than five tables')
      await owner.query(
        `insert into restro.sittings
           (id, tenant_id, venue_id, table_id, service_date, opened_how, opened_at,
            had_bill_lines, source, actor, job_id)
         values ($1, $2, $3, $4, $5, 'one', now() - interval '35 minutes', true, $6, $7, $8)`,
        [newId('st'), tenantId, venueId, tableId, day, ...SEED],
      )
      const bills =
        totalMinor === null
          ? []
          : [
              {
                pos: `B${index + 1}`,
                id: newId('rd'),
                currency: 'EUR',
                totalMinor,
                paidMinor: 0,
                openedAt: new Date().toISOString(),
                openedByRestro: false,
                paymentInFlight: false,
                lines: [
                  {
                    pos: `L${index + 1}`,
                    id: newId('bn'),
                    itemPos: null,
                    itemId: null,
                    name: null,
                    posName: 'Sent order',
                    quantity: '1',
                    amountMinor: totalMinor,
                    enteredBy: 'staff',
                    enteredAt: null,
                    restroRef: null,
                  },
                ],
              },
            ]
      await owner.query(
        `insert into restro.bill_readings
           (tenant_id, venue_id, table_id, read_seq, read_at, complete, bills, source, actor, job_id)
         values ($1, $2, $3, 1, now(), $4, $5::jsonb, 'worker', 'system', 'e2e-seed')
         on conflict (tenant_id, table_id) do update
           set read_at = excluded.read_at, complete = excluded.complete, bills = excluded.bills`,
        [tenantId, venueId, tableId, totalMinor !== null, JSON.stringify(bills)],
      )
    }
  }
  await reservation({
    serviceDate: day,
    starts: `now() - interval '20 minutes'`,
    kind: 'walk_in',
    status: 'cancelled',
    partySize: 3,
    label: BOOK.undone,
    reason: 'arrival_undone',
    ended: `now() - interval '18 minutes'`,
  })

  // Two online requests nobody has answered (#578): the guests asked on the booking page, which is
  // part 2's, so the fixture writes them as that page will. Neither holds a spot yet.
  if (scene === 'book-requests') {
    for (const [label, partySize, minutes] of [
      [BOOK.requested, 3, 120],
      [BOOK.requestedToo, 2, 150],
    ] as const) {
      await reservation({
        serviceDate: day,
        starts: `now() + interval '${minutes} minutes'`,
        kind: 'booking',
        status: 'requested',
        partySize,
        label,
      })
    }
  }

  // A booking's prepayment taken at Confirm whose receipt the POS did not issue (#585): the till
  // owes it, so the to-do waits in "Needs you" from the moment the money was taken, as
  // `prepayment.receipt` leaves it with outcome `due`. No spot: the to-do is the venue's, not a
  // table's.
  if (scene === 'book-prepay-receipt') {
    const guest = newId('gu')
    await owner.query(
      `insert into restro.guests
         (id, tenant_id, venue_id, phone_key, name, phone, source, actor, job_id)
       values ($1, $2, $3, '359888555222', $4, '+359888555222', $5, $6, $7)`,
      [guest, tenantId, venueId, BOOK.prepaid, ...SEED],
    )
    const paymentId = newId('py')
    const booked = await reservation({
      serviceDate: day,
      starts: `now() + interval '90 minutes'`,
      kind: 'booking',
      status: 'reserved',
      partySize: 4,
      // Swapped for the guest record below: `reservation` gives a booking one or the other.
      label: BOOK.prepaid,
    })
    await owner.query(
      `update restro.reservations
         set guest_id = $2, party_label = null, prepay_minor = 5000, prepay_currency = 'EUR',
             prepay_state = 'taken', prepay_payment_id = $3
       where id = $1`,
      [booked, guest, paymentId],
    )
    await owner.query(
      `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          amount_minor, captured_minor, currency, provider_kind, settled_at, receipt_to_bring_at,
          source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'prepayment', 'captured', $6, 5000, 5000, 'EUR', 'sim-pay',
               now() - interval '40 minutes', now() - interval '40 minutes', 'worker', 'system',
               'e2e-seed')`,
      [
        paymentId,
        tenantId,
        venueId,
        booked,
        day,
        createHash('sha256').update(paymentId).digest('hex'),
      ],
    )
    await owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, at, service_date, kind, reservation_id, payment_id, guest_id,
          to_state, details, retention, source, actor, job_id)
       values ($1, $2, now() - interval '40 minutes', $3, 'prepayment.receipt', $4, $5, $6, 'due',
               '{"reason":"refused"}'::jsonb, 'record', 'worker', 'system', 'e2e-seed')`,
      [tenantId, venueId, day, booked, paymentId, guest],
    )
  }
  if (scene === 'book-prepayment') await seedPrepaymentNight(world, staffId)

  // One spot kept out of use (#327, D137): a block of the club's own, with its reason and no end
  // — it stays on until somebody lifts it, which is what the plan's Unblock does.
  const blockId = newId('rv')
  await owner.query(
    `insert into restro.reservations
       (id, tenant_id, venue_id, service_date, starts_at, ends_at, kind, status, party_size,
        reason, made_by, source, actor, job_id)
     values ($1, $2, $3, $4, now() - interval '3 hours', null, 'block', 'reserved', null,
             $5, $6, 'staff', $7, 'e2e-seed')`,
    [blockId, tenantId, venueId, day, BOOK.blockedReason, staffId, `staff:${staffId}`],
  )
  await owner.query(
    `insert into restro.reservation_spots
       (tenant_id, reservation_id, spot_id, held_from, held_to, source, actor, job_id)
     values ($1, $2, $3, now() - interval '3 hours', null, 'staff', $4, 'e2e-seed')`,
    [tenantId, blockId, table8, `staff:${staffId}`],
  )

  // The night before, so the day button has somewhere to go and it reads as a record.
  const before = (await owner.query<{ day: string }>(`select ($1::date - 1)::text as day`, [day]))
    .rows[0]?.day as string
  await reservation({
    serviceDate: before,
    starts: hourOf(before, '22:00'),
    kind: 'booking',
    status: 'finished',
    partySize: 5,
    label: BOOK.passed,
    seated: hourOf(before, '22:05'),
    ended: hourOf(before, '23:50'),
  })

  // One reservation's history, in the one Log (D141): taken, then its spot held, then changed.
  const line = async (
    reservationId: string,
    kind: string,
    fromState: string | null,
    toState: string | null,
    minutesAgo: number,
    details: Record<string, string> = {},
  ) => {
    await owner.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, at, service_date, kind, reservation_id, from_state, to_state,
          details, retention, source, actor, job_id)
       values ($1, $2, now() - make_interval(mins => $3), $4, $5, $6, $7, $8, $9::jsonb, 'record',
               'staff', $10, 'e2e-seed')`,
      [
        tenantId,
        venueId,
        minutesAgo,
        day,
        kind,
        reservationId,
        fromState,
        toState,
        JSON.stringify(details),
        `staff:${staffId}`,
      ],
    )
  }
  await line(late, 'reservation.created', null, 'reserved', 300)
  await line(late, 'reservation.spots', null, 'held', 290, { spots: table7 })
  await line(late, 'reservation.changed', 'reserved', 'reserved', 120)
  await line(seated, 'reservation.created', null, 'seated', 95)
  await line(seated, 'reservation.status', 'waiting', 'seated', 85)
  // The block's own two lines, so a spot's history (#327) has something to show.
  await line(blockId, 'reservation.created', null, 'reserved', 180, {
    spots: table8,
    reason: BOOK.blockedReason,
  })
  await line(blockId, 'reservation.spots', null, 'held', 180, { spots: table8 })

  return { day, before }
}

/**
 * The prepayment night (#583): the venue takes card payments (a connected account of the simulated
 * provider, both ticks, its legal details and a hidden payment table for each bar, which is what
 * paying needs, D125 2.3), its online prepayment asks 20.00, and two confirmed bookings tonight
 * still owe it — Христова with an email on her record, Ангелова with none.
 */
async function seedPrepaymentNight(world: ReservationsWorld, staffId: string): Promise<void> {
  const { owner, tenantId, venueId, day } = world
  const tick = { at: '2026-11-01T00:00:00Z', by: 'system' }
  await owner.query(
    `insert into restro.payment_accounts
       (tenant_id, venue_id, provider_kind, account_ref, state, checks, connected_at, source, actor,
        job_id)
     values ($1, $2, 'sim-pay', $3, 'connected', $4::jsonb, now(), 'restro', 'system', $5)`,
    [
      tenantId,
      venueId,
      `acct_e2e_${venueId.slice(3, 15)}`,
      JSON.stringify({
        cardPayments: true,
        ticks: { cardTypeInTill: tick, receiptEmailsOff: tick },
      }),
      PREPAY_SEED_JOB,
    ],
  )
  await owner.query(`update restro.venues set settings = settings || $2::jsonb where id = $1`, [
    venueId,
    JSON.stringify({
      legalDetails: {
        name: 'Tonight Club EOOD',
        eik: '123456789',
        address: 'Sofia, 1 Vitosha Blvd',
        privacyUrl: 'https://tonight-club.example/privacy',
      },
    }),
  ])
  // A payment table for each bar that serves guest tables: hidden, with no code.
  const queues = (
    await owner.query<{ area_id: string; bar_id: string | null }>(
      `select distinct on (bar_id) area_id, bar_id from restro.tables
        where venue_id = $1 and archived_at is null and not hidden and not is_payment_table
        order by bar_id, id`,
      [venueId],
    )
  ).rows
  for (const [index, queue] of queues.entries()) {
    await owner.query(
      `insert into restro.tables
         (id, tenant_id, venue_id, area_id, number, sort_key, hidden, bar_id, is_payment_table)
       values ($1, $2, $3, $4, $5, $6, true, $7, true)`,
      [
        newId('tb'),
        tenantId,
        venueId,
        queue.area_id,
        `${PREPAY_TABLE_PREFIX}${index + 1}`,
        `zz${index}`,
        queue.bar_id,
      ],
    )
  }
  await owner.query(
    `update restro.reservation_settings set online = $2::jsonb where venue_id = $1`,
    [
      venueId,
      JSON.stringify({
        bookingPage: true,
        prepayment: true,
        prepaymentMinor: BOOK.prepaymentMinor,
      }),
    ],
  )
  const [venue] = (
    await owner.query<{ currency: string }>('select currency from restro.venues where id = $1', [
      venueId,
    ])
  ).rows
  for (const [name, phoneKey, email, minutes] of [
    [BOOK.pendingEmail, '359888555001', BOOK.pendingAddress, 180],
    [BOOK.pendingNoEmail, '359888555002', null, 210],
  ] as const) {
    const guestId = newId('gu')
    await owner.query(
      `insert into restro.guests
         (id, tenant_id, venue_id, phone_key, name, phone, email, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, 'restro', 'system', 'e2e-seed')`,
      [guestId, tenantId, venueId, phoneKey, name, `+${phoneKey}`, email],
    )
    await owner.query(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, ends_at, kind, status, party_size,
          guest_id, made_by, prepay_state, prepay_minor, prepay_currency, source, actor, job_id)
       values ($1, $2, $3, $4, now() + make_interval(mins => $5),
               now() + make_interval(mins => $5 + 120), 'booking', 'reserved', 4, $6, $7, 'asked',
               $8, $9, 'staff', $10, 'e2e-seed')`,
      [
        newId('rv'),
        tenantId,
        venueId,
        day,
        minutes,
        guestId,
        staffId,
        BOOK.prepaymentMinor,
        venue?.currency ?? 'EUR',
        `staff:${staffId}`,
      ],
    )
  }
}
