// The mark of what a staff screen reads (#1203) on a real Postgres, as the restro_app role: each
// kind of change moves it, what is only a heartbeat does not, another venue's or organisation's
// change does not, and the lists of tables cover what the screens' reads take. Skipped without a
// database.

import { createHash, randomUUID } from 'node:crypto'
import { createPool, withTenant } from '@restro/db'
import { sql } from 'drizzle-orm'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { createArea, createTable } from '../apply/tables'
import { hasDatabase, testSlug } from '../apply/test-database'
import { type Id, newId } from '../ids'
import { serviceDate as serviceDateOf } from '../service-day'
import { prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceActor, ServiceContext } from './context'
import type { ServiceCommand } from './index'
import { readNightPayments } from './night-payments'
import { readLog, readNight, readSentOrders } from './night-read'
import { readTonight } from './read'
import { readFloorPlan } from './reservations/plan-read'
import { HOLD_LAPSED_REASON } from './reservations/prepayment-life'
import { readReservationNight } from './reservations/read'
import {
  hashOfRows,
  MARK_SCREENS,
  type MarkScreen,
  readScreenMark,
  SCREEN_MARK_COLUMNS,
  SCREEN_MARK_LEFT_COLUMNS,
  SCREEN_MARK_SLOW_TABLES,
  SCREEN_MARK_TABLES,
} from './screen-mark'

const SEED = ['worker', 'system', 'test-seed'] as const

// Left out of the mark like the slow tables: the guest phones' counts at the end of the night, where
// every tap adds one. Named here because core/service's own files may not name the table (D103).
const COUNTED_SLOWLY = 'guest_events'

describe.skipIf(!hasDatabase)("the mark of a staff screen's rows", () => {
  let world: ServiceWorld
  let elsewhere: ServiceWorld
  let neighbourId: string
  let ownerId: string
  let operatorId: string
  let day: string
  let sittingId: string

  const markOf = (screen: MarkScreen = 'tonight', venueId = world.venueId) =>
    readScreenMark(world.app, { tenantId: world.tenantId, venueId, screen, day })

  /** Says that `change` moves the mark, and that nothing else does between the two reads. */
  async function moves(
    change: () => Promise<unknown>,
    screen: MarkScreen = 'tonight',
    venueId = world.venueId,
  ) {
    const before = await markOf(screen, venueId)
    expect(await markOf(screen, venueId)).toBe(before)
    await change()
    expect(await markOf(screen, venueId)).not.toBe(before)
  }

  async function stays(
    change: () => Promise<unknown>,
    screen: MarkScreen = 'tonight',
    venueId = world.venueId,
  ) {
    const before = await markOf(screen, venueId)
    await change()
    expect(await markOf(screen, venueId)).toBe(before)
  }

  const run = (sql: string, values: readonly unknown[] = []) => world.owner.query(sql, [...values])

  const tableId = (index: number) => world.tables[index] as string

  async function addPayment(input: {
    readonly state: string
    readonly settled?: boolean
    /** Over with nothing charged that Restro knows of. */
    readonly ended?: boolean
    readonly shared?: boolean
    readonly receipt?: boolean
    readonly disputed?: boolean
    readonly serviceDate?: string
    /** Another venue of the organisation, with its table; the world's own without it. */
    readonly at?: { readonly venueId: string; readonly tableId: string; readonly sittingId: string }
  }) {
    const id = newId('py')
    const at = input.at ?? { venueId: world.venueId, tableId: tableId(0), sittingId }
    await run(
      `insert into restro.payments
         (id, tenant_id, venue_id, table_id, sitting_id, service_date, kind, state, handle_hash,
          action_id, amount_minor, captured_minor, currency, provider_kind, shared_minor,
          settled_at, receipt_to_bring_at, dispute, dispute_opened_at, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'on_bill', $7, $8, $9, 1200, $10, 'EUR', 'sim', $11,
               case when $12 then now() end, case when $13 then now() end, $14,
               case when $14 = 'open' then now() end, 'guest', 'guest', 'test-seed')`,
      [
        id,
        world.tenantId,
        at.venueId,
        at.tableId,
        at.sittingId,
        input.serviceDate ?? day,
        input.state,
        createHash('sha256').update(randomUUID()).digest('hex'),
        randomUUID(),
        input.settled === true ? 1200 : null,
        input.shared === true ? 1200 : null,
        input.settled === true || input.ended === true,
        input.receipt === true,
        input.disputed === true ? 'open' : null,
      ],
    )
    return id
  }

  async function addAlert(venueId: string, details: Record<string, unknown> = {}) {
    const id = newId('al')
    await run(
      `insert into restro.alerts
         (id, tenant_id, venue_id, service_date, kind, audience, subject_id, details,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'send_failed', 'venue', $5, $6::jsonb, $7, $8, $9)`,
      [id, world.tenantId, venueId, day, tableId(0), JSON.stringify(details), ...SEED],
    )
    return id
  }

  /**
   * A booking of one night whose prepayment was made and settled long ago. The list draws it
   * released, or lapsed once the payment says the hold ran out: the booking's row says neither.
   */
  async function addPrepaid(serviceDate = day) {
    const reservationId = newId('rv')
    const paymentId = newId('py')
    await run(
      `insert into restro.reservations
         (id, tenant_id, venue_id, service_date, starts_at, kind, status, party_size, party_label,
          prepay_state, prepay_minor, prepay_currency, prepay_payment_id, source, actor, job_id)
       values ($1, $2, $3, $4, now(), 'booking', 'reserved', 2, 'Made up', 'released', 1000, 'EUR',
               $5, $6, $7, $8)`,
      [reservationId, world.tenantId, world.venueId, serviceDate, paymentId, ...SEED],
    )
    await run(
      `insert into restro.payments
         (id, tenant_id, venue_id, reservation_id, service_date, kind, state, handle_hash,
          action_id, amount_minor, currency, provider_kind, settled_at, source, actor, job_id,
          updated_at)
       values ($1, $2, $3, $4, '2020-01-01', 'prepayment', 'released', $5, $6, 1000, 'EUR', 'sim',
               now() - interval '7 days', 'guest', 'guest', 'test-seed',
               now() - interval '7 days')`,
      [
        paymentId,
        world.tenantId,
        world.venueId,
        reservationId,
        createHash('sha256').update(randomUUID()).digest('hex'),
        randomUUID(),
      ],
    )
    return { reservationId, paymentId }
  }

  /** The provider's word on a prepayment changes; the booking's own row does not. */
  const lapse = (paymentId: string) =>
    run(`update restro.payments set reason = $2, updated_at = now() where id = $1`, [
      paymentId,
      HOLD_LAPSED_REASON,
    ])

  const logEntry = (client: Pick<pg.Pool, 'query'>) =>
    client.query(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, table_id, via, retention, source, actor, job_id)
       values ($1, $2, $3, 'waiter_call.called', $4, 'guest_page', 'night', 'guest', 'guest',
               'test-seed')`,
      [world.tenantId, world.venueId, day, tableId(0)],
    )

  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })

  async function accept(command: ServiceCommand, venueId = world.venueId) {
    const { result } = await applyService(world.app, command, { ...staff(), venueId })
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }

  /** A command of the worker's, at one venue. */
  async function work(command: ServiceCommand, venueId = world.venueId) {
    const { result } = await applyService(world.app, command, {
      tenantId: world.tenantId,
      venueId,
      origin: 'worker',
      actor: { kind: 'system' },
      jobId: `jb-${randomUUID()}`,
    })
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }

  /** A table of the organisation's other venue, with guests at it. */
  async function neighbourTable() {
    const hall = `Hall ${randomUUID()}`
    const area = await createArea(world.app, seedAuthority(world.tenantId), neighbourId, hall)
    if (!area.ok) throw new Error('area refused')
    const table = { areaId: area.area.id, name: null, number: '1' }
    const made = await createTable(world.app, seedAuthority(world.tenantId), table)
    if (!made.ok) throw new Error('table refused')
    const at = { venueId: neighbourId, tableId: made.table.id, sittingId: newId('st') }
    await run(
      `insert into restro.sittings
         (id, tenant_id, venue_id, table_id, service_date, opened_how, source, actor, job_id)
       values ($1, $2, $3, $4, $5, 'one', 'worker', 'system', 'test-seed')`,
      [at.sittingId, world.tenantId, at.venueId, at.tableId, day],
    )
    return at
  }

  const provisionNeighbour = async (name: string) =>
    (
      await prepareVenue(world.app, world.tenantId, {
        name,
        slug: testSlug('mark-next'),
      })
    ).id

  const pauseConnection = (integrationId: string) =>
    ({
      type: 'connection.pause',
      integrationId,
      cause: 'pos_unreachable',
      unstable: false,
      nextProbeAt: new Date(Date.now() + 15_000).toISOString(),
      breaker: { open: { since: 1 } },
    }) as ServiceCommand

  const probe = (pauseId: string, lift: boolean) => {
    const at = new Date().toISOString()
    return {
      type: 'pause.transition',
      pauseId,
      probeCount: 1,
      nextProbeAt: lift ? null : new Date(Date.now() + 30_000).toISOString(),
      breaker: { open: { since: 1, attempt: Math.random() } },
      lift,
      diagnosis: {
        lastGood: { at, ms: 120 },
        lastFailure: { at, source: 'probe', class: 'timeout', ms: 3000 },
        recent: [{ at, outcome: 'bad', class: 'timeout', ms: 3000 }],
      },
    } as ServiceCommand
  }

  beforeAll(async () => {
    world = await openServiceWorld('mark')
    elsewhere = await openServiceWorld('mark-else')
    ownerId = await world.addUser('owner')
    operatorId = await world.addUser()
    await world.addOperator(operatorId)
    neighbourId = (
      await prepareVenue(world.app, world.tenantId, {
        name: 'Next door',
        slug: testSlug('mark-next'),
      })
    ).id
    await run(
      `update restro.venues set settings = jsonb_set(settings, '{modules}',
         '{"ordering": true, "reservations": true, "song_requests": false}'::jsonb)
       where id = $1`,
      [world.venueId],
    )
    const venue = (
      await world.owner.query<{ timezone: string; ends_at: string }>(
        'select timezone, service_day_ends_at::text as ends_at from restro.venues where id = $1',
        [world.venueId],
      )
    ).rows[0]
    day = serviceDateOf(new Date(), venue?.timezone ?? 'UTC', venue?.ends_at ?? '07:00:00')
    sittingId = await world.openSitting(tableId(0), day)
  }, 60_000)

  afterAll(async () => {
    await world?.close()
    await elsewhere?.close()
  })

  it('moves when an order is sent, and when its state moves', async () => {
    let sentOrderId = ''
    await moves(async () => {
      sentOrderId = await world.addSentOrder({
        tableId: tableId(0),
        sittingId,
        actionId: randomUUID(),
        reference: 'AC3',
        serviceDate: day,
      })
    })
    await moves(() =>
      run(`update restro.sent_orders set state = 'unconfirmed', updated_at = now() where id = $1`, [
        sentOrderId,
      ]),
    )
  })

  it('holds a sent order of an earlier service day that waits for approval, however old', async () => {
    const sentOrderId = await world.addSentOrder({
      tableId: tableId(0),
      sittingId,
      actionId: randomUUID(),
      reference: 'AC4',
      serviceDate: '2020-01-02',
    })
    // Neither the night nor the last day holds it: its state alone does. The table's trigger would
    // write now into `updated_at`, so this one writes with the triggers off.
    const write = async (state: string, totalMinor: number) => {
      const client = await world.owner.connect()
      try {
        await client.query('begin')
        await client.query('set local session_replication_role = replica')
        await client.query(
          `update restro.sent_orders
              set state = $2, total_minor = $3, updated_at = '2020-01-03T00:00:00Z'
            where id = $1`,
          [sentOrderId, state, totalMinor],
        )
        await client.query('commit')
      } finally {
        client.release()
      }
    }
    await write('added', 500)
    await stays(() => write('added', 600))
    await moves(() => write('awaiting_approval', 600))
    await moves(() => write('awaiting_approval', 700))
    await moves(() => write('added', 700))
  })

  it('moves when a waiter is called, and when the call is answered', async () => {
    const id = newId('wc')
    await moves(() =>
      run(
        `insert into restro.waiter_calls
           (id, tenant_id, venue_id, table_id, sitting_id, service_date, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 'guest', 'guest', 'test-seed')`,
        [id, world.tenantId, world.venueId, tableId(0), sittingId, day],
      ),
    )
    await moves(() =>
      run(
        `update restro.waiter_calls set state = 'done', done_at = now(), done_by = 'system',
                via = 'tonight' where id = $1`,
        [id],
      ),
    )
  })

  it('moves when an alert is raised, and when it is answered', async () => {
    let id = ''
    await moves(async () => {
      id = await addAlert(world.venueId)
    })
    await moves(() =>
      run(
        `update restro.alerts set done_at = now(), done_by = 'system', via = 'tonight',
                updated_at = now() where id = $1`,
        [id],
      ),
    )
  })

  it('moves when something is paused, and not while the pause is probed', async () => {
    const id = newId('pa')
    await moves(() =>
      run(
        `insert into restro.pauses
           (id, tenant_id, venue_id, service_date, scope, target_id, cause, restro_started, details,
            source, actor, job_id)
         values ($1, $2, $3, $4, 'table', $5, 'staff', false, '{"breaker": {"n": 1}}'::jsonb, $6, $7, $8)`,
        [id, world.tenantId, world.venueId, day, tableId(1), ...SEED],
      ),
    )
    await stays(() =>
      run(
        `update restro.pauses set probe_count = probe_count + 1, next_probe_at = now(),
                details = '{"breaker": {"n": 2}}'::jsonb, job_id = 'probe', updated_at = now()
          where id = $1`,
        [id],
      ),
    )
    await moves(() =>
      run(
        `update restro.pauses set lifted_at = now(), lifted_by = 'system',
                lift_reason = 'lifted' where id = $1`,
        [id],
      ),
    )
  })

  it('moves at a venue that a connection pause of another venue covers, and only there', async () => {
    const covered = await provisionNeighbour('Covered')
    const outside = await provisionNeighbour('Outside')
    const paused = await work(pauseConnection(newId('in')))
    const pauseId = paused.pauseId as string
    const beforeOutside = await markOf('tonight', outside)

    // The venue added to the list, by the row alone: it enters what that venue reads.
    await moves(
      () =>
        run(
          `update restro.pauses
              set details = jsonb_set(details, '{venueIds}', details -> 'venueIds' || to_jsonb($2::text)),
                  updated_at = now()
            where id = $1`,
          [pauseId, covered],
        ),
      'tonight',
      covered,
    )
    // Lifted by the venue it is stored under: nothing is written at the covered one.
    await moves(() => work(probe(pauseId, true)), 'tonight', covered)

    expect(await markOf('tonight', outside)).toBe(beforeOutside)
  })

  it('stays while a paused connection is probed, the diagnosis and all', async () => {
    const paused = await work(pauseConnection(newId('in')))
    const pauseId = paused.pauseId as string
    await stays(() => work(probe(pauseId, false)))
    await stays(() => work(probe(pauseId, false)))
    await work(probe(pauseId, true))
  })

  it('moves when the provider says something new of the payment account, and only then', async () => {
    // A venue with nobody sitting: no table is touched for the phones, so the row alone says it.
    const empty = await provisionNeighbour('Not open yet')
    await accept(
      { type: 'payment_account.connect', providerKind: 'sim-pay' } as ServiceCommand,
      empty,
    )
    await work(
      {
        type: 'payment_account.started',
        accountRef: 'acct_mark_1',
        guestHost: null,
      } as ServiceCommand,
      empty,
    )
    const reading = (canTakePayments: boolean) =>
      ({
        type: 'payment_account.observed',
        accountRef: 'acct_mark_1',
        canTakePayments,
        missing: canTakePayments ? [] : ['bank account'],
        afterReturn: true,
        guestHost: null,
        displayName: null,
      }) as ServiceCommand
    await work(reading(false), empty)
    // A second change first: the first one rewrites `connected_at` at a lower precision, which
    // would move the mark whatever else it said.
    await work({ ...reading(false), missing: ['business details'] } as ServiceCommand, empty)
    // Connected already: the state stands, only what the account can do changes.
    await moves(() => work(reading(true), empty), 'tonight', empty)
    await stays(() => work(reading(true), empty), 'tonight', empty)
  })

  it('moves the Alerts screen on news of the Telegram group, not on the rest of the Log', async () => {
    await stays(() => logEntry(world.owner), 'alerts')
    await moves(
      () =>
        run(
          `insert into restro.log_entries
             (tenant_id, venue_id, service_date, kind, reason, via, retention, source, actor, job_id)
           values ($1, $2, $3, 'settings.changed', 'telegram_left', 'telegram', 'record', $4, $5, $6)`,
          [world.tenantId, world.venueId, day, ...SEED],
        ),
      'alerts',
    )
  })

  it('moves when a payment is made and when it moves on, a week old one too', async () => {
    let id = ''
    await moves(async () => {
      id = await addPayment({ state: 'held' })
    })
    await moves(() =>
      run(
        `update restro.payments set state = 'captured', captured_minor = 1200, settled_at = now()
          where id = $1`,
        [id],
      ),
    )
    const old = await addPayment({ state: 'captured', settled: true, serviceDate: '2020-01-01' })
    await run(`update restro.payments set updated_at = now() - interval '7 days' where id = $1`, [
      old,
    ])
    await moves(() =>
      run(
        `update restro.payments set dispute = 'open', dispute_opened_at = now(), updated_at = now()
          where id = $1`,
        [old],
      ),
    )
  })

  it('moves when a refund begins to wait for access, and not at every refused call', async () => {
    const paymentId = await addPayment({ state: 'captured', settled: true })
    const refundId = newId('rf')
    await run(
      `insert into restro.payment_refunds
         (id, tenant_id, venue_id, payment_id, origin, line_position, amount_minor, service_date,
          source, actor, job_id)
       values ($1, $2, $3, $4, 'line', 1, 500, $5, 'staff', 'system', 'test-seed')`,
      [refundId, world.tenantId, world.venueId, paymentId, day],
    )
    const called = (key: string, outcome: string) =>
      run(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
            source, actor, job_id)
         values ($1, $2, $3, 'refundLine', $4, $5, $6, 'worker', 'system', 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          paymentId,
          outcome,
          outcome === 'refused' ? 'access_lost' : null,
          key,
        ],
      )
    // Put on record before the first call: nothing is known of it yet.
    await stays(() => called(refundId, 'attempting'))
    await moves(() => called(refundId, 'refused'))
    await stays(() => called(`${refundId}:2`, 'refused'))
    await moves(() => called(`${refundId}:3`, 'unknown'))
  })

  it('moves when the provider refuses the money, and not at every such refusal', async () => {
    const paymentId = await addPayment({ state: 'closed' })
    const called = (step: string, outcome: string) =>
      run(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
            source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, $7, 'worker', 'system', 'test-seed')`,
        [
          world.tenantId,
          world.venueId,
          paymentId,
          step,
          outcome,
          outcome === 'refused' ? 'access_lost' : null,
          `${paymentId}:${randomUUID()}`,
        ],
      )
    await stays(() => called('capture', 'attempting'))
    await moves(() => called('capture', 'refused'))
    await stays(() => called('capture', 'refused'))
    await moves(() => called('stopCapture', 'done'))
  })

  it('moves when the provider answers after a payment has ended, and once', async () => {
    const id = await addPayment({ state: 'outcome_unknown', ended: true })
    const late = () =>
      work({
        type: 'payment.step',
        paymentId: id,
        step: 'capture',
        outcome: 'done',
        answer: null,
        idempotencyKey: `restro:${id}:capture`,
      } as ServiceCommand)
    await moves(late)
    // Told again it says nothing new.
    await stays(late)
  })

  describe('a shared bill that ended not known', () => {
    /** One card of the payment: charged, or asked for with no answer yet. */
    async function addCard(paymentId: string, charged: boolean, venueId = world.venueId) {
      const id = newId('ph')
      await run(
        `insert into restro.payment_holds
           (id, tenant_id, venue_id, payment_id, state, handle_hash, amount_minor, tip_minor,
            captured_minor, currency, provider_kind, settled_at, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 600, 0, $7, 'EUR', 'sim', now(), $8, $9, $10)`,
        [
          id,
          world.tenantId,
          venueId,
          paymentId,
          charged ? 'captured' : 'outcome_unknown',
          createHash('sha256').update(id).digest('hex'),
          charged ? 600 : null,
          ...SEED,
        ],
      )
      if (!charged) await says(paymentId, id, 'capture', 'attempting', null, venueId)()
      return id
    }
    /** One step of a card (or of a payment of one card), as the worker records it. */
    const says =
      (
        paymentId: string,
        holdId: string | null,
        step: 'capture' | 'release',
        outcome: string,
        answer: string | null = null,
        venueId = world.venueId,
      ) =>
      () =>
        work(
          {
            type: 'payment.step',
            paymentId,
            ...(holdId === null ? {} : { holdId }),
            step,
            outcome,
            answer,
            idempotencyKey: `restro:${holdId ?? paymentId}:${step}`,
          } as ServiceCommand,
          venueId,
        )
    const lateInLog = async (paymentId: string) => {
      const { rows } = await run(
        "select seq from restro.log_entries where payment_id = $1 and kind = 'payment.late_answer'",
        [paymentId],
      )
      return rows
    }

    it('moves when a card is answered, though the Log says nothing', async () => {
      const id = await addPayment({ state: 'outcome_unknown', ended: true, shared: true })
      await addCard(id, true)
      const open = await addCard(id, false)
      const other = await addCard(id, false)
      // Asked about with no answer, or the same answer read again, it says nothing new.
      await stays(says(id, open, 'capture', 'unknown'))
      await moves(says(id, open, 'capture', 'unknown', 'gone'))
      await stays(says(id, open, 'capture', 'unknown', 'gone'))
      await moves(says(id, other, 'capture', 'unknown', 'gone'))
      expect(await lateInLog(id)).toEqual([])
    })

    it('moves when the last try of a card is refused for the reason of an earlier one', async () => {
      const id = await addPayment({ state: 'closed', shared: true })
      await addCard(id, true)
      const card = await addCard(id, false)
      await says(id, card, 'capture', 'refused', 'access_lost')()
      await says(id, card, 'capture', 'attempting')()
      await run(
        `update restro.payments set state = 'outcome_unknown', settled_at = now() where id = $1`,
        [id],
      )
      await moves(says(id, card, 'capture', 'refused', 'access_lost'))
      expect(await lateInLog(id)).toEqual([])
    })

    // A stop leaves a bill like this where one card was charged (`endPartlyCharged`).
    it('moves for a bill left not confirmed too', async () => {
      const id = await addPayment({ state: 'unconfirmed', ended: true, shared: true })
      await addCard(id, true)
      const card = await addCard(id, false)
      await moves(says(id, card, 'capture', 'refused', 'card_declined'))
      expect(await lateInLog(id)).toEqual([])
    })

    it.each([
      ['capture', 'refused', 'card_declined', 'moves'],
      ['capture', 'unknown', 'gone', 'moves'],
      ['release', 'done', null, 'moves'],
      ['release', 'unknown', 'landed', 'moves'],
      ['capture', 'unknown', 'not_landed', 'stays'],
      // Asked again for as long as it is refused, which must not read the screen each time.
      ['release', 'refused', 'access_lost', 'stays'],
    ] as const)('%s %s, %s: %s', async (step, outcome, answer, mark) => {
      const id = await addPayment({ state: 'outcome_unknown', ended: true, shared: true })
      await addCard(id, true)
      const said = says(id, await addCard(id, false), step, outcome, answer)
      await (mark === 'moves' ? moves : stays)(said)
      expect(await lateInLog(id)).toEqual([])
    })

    it.each([
      [
        "a bill of the organisation's other venue",
        async () => {
          const at = await neighbourTable()
          const id = await addPayment({ state: 'outcome_unknown', ended: true, shared: true, at })
          await addCard(id, true, neighbourId)
          const card = await addCard(id, false, neighbourId)
          return says(id, card, 'capture', 'refused', 'card_declined', neighbourId)
        },
      ],
      [
        'a bill that ended known',
        async () => {
          const id = await addPayment({ state: 'not_charged', ended: true, shared: true })
          return says(id, await addCard(id, false), 'capture', 'refused', 'card_declined')
        },
      ],
      [
        'a payment of one card, once the Log has its answer',
        async () => {
          const id = await addPayment({ state: 'outcome_unknown', ended: true })
          await says(id, null, 'capture', 'refused', 'card_declined')()
          return says(id, null, 'capture', 'refused', 'card_declined')
        },
      ],
    ])('stays when the answer is of %s', async (_what, arrange) => {
      await stays(await arrange())
    })
  })

  it('moves for the reservations when the answer is of a prepayment of that night', async () => {
    const answered = (paymentId: string) => () =>
      work({
        type: 'payment.step',
        paymentId,
        step: 'capture',
        outcome: 'done',
        answer: null,
        idempotencyKey: `restro:${paymentId}:capture`,
      } as ServiceCommand)
    const notKnown = async (serviceDate?: string) => {
      const { paymentId } = await addPrepaid(serviceDate)
      await run(`update restro.payments set state = 'outcome_unknown' where id = $1`, [paymentId])
      return paymentId
    }
    const tonight = await notKnown()
    const longAgo = await notKnown('2020-01-02')
    await moves(answered(tonight), 'reservations')
    await stays(answered(longAgo), 'reservations')
  })

  it("stays when the provider refuses the money of the organisation's other venue", async () => {
    const at = await neighbourTable()
    const paymentId = await addPayment({ state: 'closed', at })
    const refused = () =>
      run(
        `insert into restro.payment_steps
           (tenant_id, venue_id, payment_id, step, outcome, answer, idempotency_key,
            source, actor, job_id)
         values ($1, $2, $3, 'capture', 'refused', 'access_lost', $4,
                 'worker', 'system', 'test-seed')`,
        [world.tenantId, neighbourId, paymentId, `${paymentId}:${randomUUID()}`],
      )
    // The same row moves the mark of its own venue, and not of this one.
    await stays(() => moves(refused, 'tonight', neighbourId))
  })

  it('moves the reservations screen when card payments stop, and when they work again', async () => {
    const account = `simacct_${randomUUID().replaceAll('-', '')}`
    await run(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, account],
    )
    try {
      const paused = (at: string) =>
        run(`update restro.payment_accounts set paying_paused_at = ${at} where venue_id = $1`, [
          world.venueId,
        ])
      await moves(() => paused('now()'), 'reservations')
      await moves(() => paused('null'), 'reservations')
    } finally {
      await run('delete from restro.payment_accounts where account_ref = $1', [account])
    }
  })

  it('moves when a table is renamed', async () => {
    await moves(() => run(`update restro.tables set name = 'Terrace' where id = $1`, [tableId(2)]))
    await moves(
      () => run(`update restro.tables set name = 'Window' where id = $1`, [tableId(2)]),
      'reservations',
    )
  })

  it('tells an empty value from a missing one', async () => {
    const id = await addAlert(world.venueId, { note: null })
    await moves(() =>
      run(`update restro.alerts set details = '{"note": ""}'::jsonb where id = $1`, [id]),
    )
  })

  it('moves for a Log entry that commits after one with a higher number', async () => {
    const slow = await world.owner.connect()
    try {
      await slow.query('begin')
      // Takes its number now and commits last.
      await logEntry(slow)
      await logEntry(world.owner)
      await moves(() => slow.query('commit'))
    } finally {
      slow.release()
    }
  })

  it('moves with the service day, on the same rows', async () => {
    const tonight = await markOf()
    const another = await readScreenMark(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      screen: 'tonight',
      day: '2020-01-01',
    })
    expect(another).not.toBe(tonight)
  })

  it('stays for a change at another venue of the organisation, or in another organisation', async () => {
    for (const screen of MARK_SCREENS) {
      await stays(async () => {
        await addAlert(neighbourId)
        await run(`update restro.venues set name = $2 where id = $1`, [
          neighbourId,
          `Next door ${randomUUID()}`,
        ])
        await elsewhere.openSitting(elsewhere.tables[MARK_SCREENS.indexOf(screen)] as string, day)
        await elsewhere.owner.query(`update restro.tables set name = $2 where id = $1`, [
          elsewhere.tables[0],
          `Else ${randomUUID().slice(0, 8)}`,
        ])
      }, screen)
    }
  })

  it('reads nothing of a venue for the wrong organisation', async () => {
    const asElsewhere = () =>
      readScreenMark(world.app, {
        tenantId: elsewhere.tenantId,
        venueId: world.venueId,
        screen: 'tonight',
        day,
      })
    const before = await asElsewhere()
    await addAlert(world.venueId)
    expect(await asElsewhere()).toBe(before)
  })

  describe('the reservations check', () => {
    let spotId = ''

    const order = (table: number, sitting: string, reference: string, serviceDate = day) =>
      world.addSentOrder({
        tableId: tableId(table),
        sittingId: sitting,
        actionId: randomUUID(),
        reference,
        serviceDate,
      })

    const end = (sitting: string) =>
      run(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed', updated_at = now()
          where id = $1`,
        [sitting],
      )

    const billLines = (sitting: string) =>
      run(`update restro.sittings set had_bill_lines = true, updated_at = now() where id = $1`, [
        sitting,
      ])

    /** What the list and the floor plan draw of tonight, read by the screen's own reads. */
    async function drawn(now: Date) {
      const input = {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: { kind: 'user', userId: ownerId, sessionId: 'sess-drawn' } as const,
        now,
      }
      const list = await readReservationNight(world.app, input)
      const plan = await readFloorPlan(world.app, input)
      if (!list.ok || !plan.ok) throw new Error('the screen was refused')
      return { list: list.night, plan: plan.plan }
    }

    /** `change` alters what the screen draws, and moves its mark. */
    async function redraws(change: () => Promise<unknown>) {
      const now = new Date()
      const before = await drawn(now)
      expect(await drawn(now)).toEqual(before)
      await moves(change, 'reservations')
      expect(await drawn(now)).not.toEqual(before)
    }

    /** `change` alters nothing the screen draws, and leaves its mark. */
    async function unseen(change: () => Promise<unknown>) {
      const now = new Date()
      const before = await drawn(now)
      await stays(change, 'reservations')
      expect(await drawn(now)).toEqual(before)
    }

    beforeAll(async () => {
      await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
      const planId = (await accept({ type: 'plan.save', name: 'Terrace', makeCurrent: true }))
        .planId as string
      await accept({ type: 'spot_kind.save', key: 'table', label: 'Table', defaultSeats: 4 })
      const save = async (name: string, table: number | null, x: number) =>
        (
          await accept({
            type: 'spot.save',
            planId,
            name,
            kind: 'table',
            shape: 'rect',
            x,
            y: 0,
            width: 80,
            height: 80,
            ...(table === null ? {} : { tableId: tableId(table) as Id<'tb'> }),
          } as ServiceCommand)
        ).spotId as string
      await save('B2', 2, 0)
      await save('B3', 3, 100)
      spotId = await save('B1', null, 200)
    }, 60_000)

    it('moves when a table is opened, gets its first sent order or a bill, and is freed', async () => {
      let sitting = ''
      await redraws(async () => {
        sitting = await world.openSitting(tableId(2), day)
      })
      let first = ''
      await redraws(async () => {
        first = await order(2, sitting, 'RA1')
      })
      // The plan says only that the table has a sent order.
      await unseen(() => order(2, sitting, 'RA2'))
      await unseen(() =>
        run(
          `update restro.sent_orders set state = 'unconfirmed', updated_at = now() where id = $1`,
          [first],
        ),
      )
      // Neither read draws this today; the sitting's row is in the mark all the same.
      await moves(() => billLines(sitting), 'reservations')
      await redraws(() => end(sitting))
    })

    it('moves for a table left open from an earlier service day', async () => {
      let sitting = ''
      await redraws(async () => {
        sitting = await world.openSitting(tableId(3), '2020-01-02')
      })
      // Dated a day before its sitting, as after a changed day end: inside the date bound's margin.
      await redraws(() => order(3, sitting, 'RB1', '2020-01-01'))
      await moves(() => billLines(sitting), 'reservations')
      await redraws(() => end(sitting))
    })

    it("moves when a prepayment of tonight's booking changes, made long ago", async () => {
      const { paymentId } = await addPrepaid()
      await redraws(() => lapse(paymentId))
    })

    it('moves when the prepayment of a booking in the bin changes', async () => {
      const { reservationId, paymentId } = await addPrepaid()
      await run(`update restro.reservations set deleted_at = now() where id = $1`, [reservationId])
      await redraws(() => lapse(paymentId))
    })

    it('stays for a payment that is no prepayment of a booking of tonight', async () => {
      // Another night's booking: its own new row is in the mark already, its payment never is.
      const other = await addPrepaid('2020-01-02')
      let id = ''
      await unseen(async () => {
        id = await addPayment({ state: 'held' })
      })
      await unseen(() =>
        run(
          `update restro.payments set state = 'captured', captured_minor = 1200,
                  settled_at = now(), updated_at = now() where id = $1`,
          [id],
        ),
      )
      await unseen(() => lapse(other.paymentId))
    })

    it('moves when a block kept on from an earlier night is lifted', async () => {
      const block = (
        await accept({
          type: 'block.save',
          serviceDate: day,
          startsAt: new Date().toISOString(),
          spotIds: [spotId],
          reason: 'broken',
        } as ServiceCommand)
      ).reservationId as string
      await run(
        `update restro.reservations set service_date = '2020-01-01',
                starts_at = now() - interval '7 days', updated_at = now() - interval '7 days'
          where id = $1`,
        [block],
      )
      await run(
        `update restro.reservation_spots set held_from = now() - interval '7 days',
                updated_at = now() - interval '7 days'
          where reservation_id = $1`,
        [block],
      )
      await redraws(() => accept({ type: 'block.remove', reservationId: block } as ServiceCommand))
    })
  })

  it('leaves out only columns that exist', async () => {
    const { rows } = await world.owner.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns where table_schema = 'restro'`,
    )
    const real = new Set(rows.map((row) => `${row.table_name}.${row.column_name}`))
    for (const { table, column } of SCREEN_MARK_LEFT_COLUMNS) {
      expect(real).toContain(`${table}.${column}`)
    }
  })

  it('takes every column the database has, but those left out by name', async () => {
    const { rows } = await world.owner.query<{ table_name: string; column_name: string }>(
      `select table_name, column_name from information_schema.columns where table_schema = 'restro'`,
    )
    expect(SCREEN_MARK_COLUMNS.map((entry) => entry.table)).toContain('sent_orders')
    for (const { screen, table, taken, left } of SCREEN_MARK_COLUMNS) {
      const real = rows.filter((row) => row.table_name === table).map((row) => row.column_name)
      expect([...taken, ...left].sort(), `${screen}: ${table}`).toEqual(real.sort())
    }
  })

  describe('the hash of a set of rows', () => {
    type Pair = readonly [string | null, string | null]

    /** The hash of rows of two text columns, found in the order given. */
    const hashOf = (pairs: readonly Pair[]) =>
      withTenant(world.app, world.tenantId, async (tx) => {
        const values = pairs.map(([a, b]) => sql`(${a}::text, ${b}::text)`)
        const from =
          pairs.length === 0
            ? sql`(select null::text as a, null::text as b where false) as t`
            : sql`(values ${sql.join(values, sql`, `)}) as t(a, b)`
        const { rows } = await tx.execute<{ hash: string }>(
          sql`select ${hashOfRows(sql`t.a, t.b`, from)} as hash`,
        )
        return rows[0]?.hash as string
      })

    it('differs for any two different sets of rows', async () => {
      const sets: readonly (readonly Pair[])[] = [
        [],
        [[null, null]],
        [
          [null, null],
          [null, null],
        ],
        [['', '']],
        [[null, '']],
        [['', null]],
        [['null', null]],
        [['NULL', null]],
        [[null, 'null']],
        [['null', 'null']],
        // One value's end is the next one's beginning.
        [['a,b', 'c']],
        [['a', 'b,c']],
        [['a","b', 'c']],
        [['a', 'b","c']],
        [['a\nb', 'c']],
        [['a', 'b\nc']],
        [['a\\', ',b']],
        [['a\\,', 'b']],
        [['ab', '']],
        [['a', 'b']],
        [['', 'ab']],
        // One row that reads like two, and the same values in other rows.
        [['a),(b', 'c']],
        [['a,b),(c,d', '']],
        [
          ['a', 'b'],
          ['c', 'd'],
        ],
        [
          ['a', 'd'],
          ['c', 'b'],
        ],
        [
          ['a', 'b'],
          ['a', 'b'],
        ],
        [['{"a":null}', '[]']],
        [['{"a":"null"}', '[]']],
      ]
      const hashes = await Promise.all(sets.map(hashOf))
      const first = new Map<string, readonly Pair[]>()
      for (const [index, hash] of hashes.entries()) {
        expect([first.get(hash), sets[index]]).toEqual([undefined, sets[index]])
        first.set(hash, sets[index] as readonly Pair[])
      }
    })

    it('is the same in whatever order the rows are found', async () => {
      // Capitals, accents and Cyrillic, which a language's own order and the bytes sort differently.
      const pairs: Pair[] = [
        ['b', '1'],
        ['B', '1'],
        ['a', null],
        ['Ä', '2'],
        ['я', '3'],
        ['Б', ''],
        ['-a', ' '],
      ]
      const hash = await hashOf(pairs)
      expect(await hashOf([...pairs].reverse())).toBe(hash)
      expect(await hashOf([...pairs.slice(3), ...pairs.slice(0, 3)])).toBe(hash)
    })
  })

  it("tells a guest's missing value from an empty one and from its neighbour's", async () => {
    const id = newId('gu')
    await run(
      `insert into restro.guests (id, tenant_id, venue_id, phone_key, source, actor, job_id)
       values ($1, $2, $3, '359880001122', $4, $5, $6)`,
      [id, world.tenantId, world.venueId, ...SEED],
    )
    /** Writes the two alone: the trigger that sets `updated_at` would move the mark by itself. */
    async function write(email: string | null, note: string | null) {
      const owner = await world.owner.connect()
      try {
        await owner.query('begin')
        await owner.query('set local session_replication_role = replica')
        await owner.query('update restro.guests set email = $2, note = $3 where id = $1', [
          id,
          email,
          note,
        ])
        await owner.query('commit')
      } finally {
        owner.release()
      }
    }
    const before = await markOf()
    const marks = [before]
    for (const [email, note] of [
      ['', null],
      [null, ''],
      ['', ''],
      ['null', null],
      [null, 'null'],
      ['a,', 'b'],
      ['a', ',b'],
    ] as const) {
      await write(email, note)
      marks.push(await markOf())
    }
    expect(new Set(marks).size).toBe(marks.length)
    await write(null, null)
    expect(await markOf()).toBe(before)
  })

  it('is the same in a session with another time zone, date style and float digits', async () => {
    const url = new URL(process.env.DATABASE_URL as string)
    url.searchParams.set(
      'options',
      '-c TimeZone=Asia/Tokyo -c DateStyle=German -c extra_float_digits=-5',
    )
    const other = createPool(url.href)
    try {
      const { rows } = await withTenant(other, world.tenantId, (tx) =>
        tx.execute<{ now: string }>(sql`select '2026-12-23 20:00Z'::timestamptz::text as now`),
      )
      expect(rows).toEqual([{ now: '24.12.2026 05:00:00 JST' }])
      for (const screen of MARK_SCREENS) {
        const input = { tenantId: world.tenantId, venueId: world.venueId, screen, day }
        expect(await readScreenMark(other, input)).toBe(await markOf(screen))
      }
    } finally {
      await other.end()
    }
  })

  describe('the list of tables', () => {
    beforeAll(async () => {
      await world.addSentOrder({
        tableId: tableId(1),
        sittingId: await world.openSitting(tableId(1), day),
        actionId: randomUUID(),
        reference: 'DE4',
        serviceDate: day,
      })
      await accept({ type: 'reservation_settings.set', turnMinutes: 90 } as ServiceCommand)
      const planId = (await accept({ type: 'plan.save', name: 'Floor', makeCurrent: true }))
        .planId as string
      await accept({ type: 'spot_kind.save', key: 'table', label: 'Table', defaultSeats: 4 })
      await accept({
        type: 'spot.save',
        planId,
        name: 'D1',
        kind: 'table',
        shape: 'rect',
        x: 0,
        y: 0,
        width: 80,
        height: 80,
        tableId: tableId(1) as Id<'tb'>,
      } as ServiceCommand)
      const booked = await accept({
        type: 'reservation.create',
        serviceDate: day,
        startsAt: new Date().toISOString(),
        kind: 'booking',
        status: 'reserved',
        partySize: 2,
        guestName: 'Petrov',
        phone: '+359881234567',
      } as ServiceCommand)
      await addAlert(world.venueId, { reservationId: booked.reservationId })
      await addPayment({ state: 'awaiting_guest', shared: true })
      await addPayment({ state: 'captured', settled: true, receipt: true, disputed: true })
      await addPrepaid()
    }, 60_000)

    /** The tables the statements of `reads` name, as Postgres was sent them. */
    async function tablesRead(reads: () => Promise<unknown>): Promise<Set<string>> {
      const spy = vi.spyOn(pg.Client.prototype, 'query')
      try {
        await reads()
        const names = new Set<string>()
        for (const [first] of spy.mock.calls as readonly unknown[][]) {
          const text = typeof first === 'string' ? first : (first as { text: string }).text
          for (const found of text.matchAll(/(?:"restro"\."|\brestro\.)([a-z_]+)/g)) {
            names.add(found[1] as string)
          }
        }
        return names
      } finally {
        spy.mockRestore()
      }
    }

    const reader = (actor: ServiceActor) => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
    })
    const asOwner = () =>
      reader({ kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` })

    async function expectCovered(screen: MarkScreen, read: ReadonlySet<string>) {
      const listed = new Set(SCREEN_MARK_TABLES[screen])
      const missing = [...read].filter(
        (table) =>
          !listed.has(table) && !(table in SCREEN_MARK_SLOW_TABLES) && table !== COUNTED_SLOWLY,
      )
      expect(missing.sort()).toEqual([])
    }

    it('covers Tonight, Sent orders, the Log and the end of the night', async () => {
      const read = await tablesRead(async () => {
        const operator = {
          kind: 'operator',
          userId: operatorId,
          sessionId: 'sess-operator',
        } as const
        for (const actor of [asOwner(), reader(operator)]) {
          expect((await readTonight(world.app, actor)).ok).toBe(true)
          expect((await readSentOrders(world.app, actor)).ok).toBe(true)
          expect((await readLog(world.app, actor)).ok).toBe(true)
        }
        expect((await readNight(world.app, asOwner())).ok).toBe(true)
        expect((await readNightPayments(world.app, asOwner())).ok).toBe(true)
      })
      expect(read).toContain('sent_orders')
      expect(read).toContain('payments')
      await expectCovered('tonight', read)
    })

    it('covers the reservations list and the floor plan', async () => {
      const read = await tablesRead(async () => {
        expect((await readReservationNight(world.app, asOwner())).ok).toBe(true)
        expect((await readFloorPlan(world.app, asOwner())).ok).toBe(true)
      })
      expect(read).toContain('reservations')
      expect(read).toContain('spots')
      // A spot's table is open with an order on it, so the plan asks what is on it.
      expect(read).toContain('table_orders')
      // The list joins each booking's prepayment; refunds are only a single booking's own sheet's.
      expect(read).toContain('payments')
      expect(read).not.toContain('payment_refunds')
      await expectCovered('reservations', read)
    })
  })
})
