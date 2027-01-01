// The four alerts to Restro's team that never close by themselves (#1333): an unstable connection,
// unstable paying, a table that edits too fast and a table past the pace. Each is told once per
// service day of the venue: a repeat the same night adds nothing, and the next service day's event
// is a new alert although the old one is still open, whether that one was delivered or dropped (since
// #1332 only the two table kinds are still dropped while the venue is closed). No day is ever
// closed here and the venue has no service hours, so neither is needed for it. Two events at one
// moment still make one alert. On a real Postgres as the restro_app role; skipped without one.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS } from '../ordering-settings'
import { hashTableCode } from '../qr'
import { ORDER_CHANGES_PER_MINUTE } from '../table-order'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { planDelivery, readDelivery } from './alert-delivery'
import {
  CONNECTION_UNSTABLE_KIND,
  ORDER_PACE_KIND,
  ORDER_RATE_KIND,
  PAYING_UNSTABLE_KIND,
} from './alert-rules'
import { applyService } from './apply-service'
import type { ServiceContext } from './context'
import type { SendMenu } from './send-menu'
import { shownAt } from './testing'

// Sofia is UTC+2 in December, and the venue's service day ends at 07:00.
const FRIDAY_NIGHT = new Date('2026-12-04T21:00:00Z') // 23:00 on Friday
const FRIDAY_LATE = new Date('2026-12-05T01:00:00Z') // 03:00 on Saturday: still Friday's day
const SATURDAY_DAYTIME = new Date('2026-12-05T08:00:00Z') // 10:00 on Saturday: Saturday's day
const FRIDAY = '2026-12-04'
const SATURDAY = '2026-12-05'
/** The lowest pace the settings take; one they refuse would read as the defaults, closed all week. */
const PACE = 3

describe.skipIf(!hasDatabase)("the team's alerts, once per service day (#1333)", () => {
  let world: ServiceWorld
  let tableId: string
  let sittingId: string
  let sent = 0
  let codeHash: string
  const integrationId = newId('in')
  const beer = newId('nd')
  const menu: SendMenu = {
    currency: 'EUR',
    items: new Map([
      [
        beer,
        { priceMinor: 450, orderable: true, soldOut: false, name: 'Beer', options: new Map() },
      ],
    ]),
  }

  const guest = (now: Date): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'guest',
    actor: { kind: 'guest' },
    jobId: `guest-${randomUUID()}`,
    now,
    tableCodeHash: codeHash,
    sittingId,
    consentVersion: 'v1',
  })
  const worker = (now: Date): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `jb-${randomUUID()}`,
    now,
  })

  const run = async (command: Record<string, unknown>, context: ServiceContext) =>
    (await applyService(world.app, command, context, { sendMenu: menu })).result

  const addBeer = (now: Date) =>
    run(
      {
        type: 'order.add',
        tableId,
        actionId: randomUUID(),
        ageMs: 50,
        itemId: beer,
        optionIds: [],
        qty: 1,
        note: '',
      },
      guest(now),
    )

  const liftPauses = () =>
    world.owner.query(
      'update restro.pauses set lifted_at = now() where tenant_id = $1 and lifted_at is null',
      [world.tenantId],
    )

  /** One of the four kinds: how its event is made ready and then happens. */
  interface Case {
    readonly kind: string
    readonly subject: () => string
    /** Brings the venue to where the event can happen (again). */
    readonly ready: () => Promise<unknown>
    readonly event: (now: Date) => Promise<{ readonly status: string }>
    /** What every event answers. */
    readonly status: string
  }

  const cases: readonly Case[] = [
    {
      kind: CONNECTION_UNSTABLE_KIND,
      subject: () => integrationId,
      ready: liftPauses,
      event: (now) =>
        run(
          {
            type: 'connection.pause',
            integrationId,
            cause: 'pos_unreachable',
            unstable: true,
            nextProbeAt: new Date(now.getTime() + 15_000).toISOString(),
            breaker: { open: { since: 1 } },
          },
          worker(now),
        ),
      status: 'accepted',
    },
    {
      kind: PAYING_UNSTABLE_KIND,
      subject: () => world.venueId,
      ready: () =>
        world.owner.query(
          'update restro.payment_accounts set paying_paused_at = null where venue_id = $1',
          [world.venueId],
        ),
      event: (now) =>
        run(
          { type: 'paying.breaker', action: 'pause', cause: null, breaker: {}, unstable: true },
          worker(now),
        ),
      status: 'accepted',
    },
    {
      kind: ORDER_RATE_KIND,
      subject: () => tableId,
      // The order's last minute already holds every change it may have (never remembered: a trip).
      ready: async () => {
        await world.owner.query(
          `update restro.table_orders set recent_actions = '[]'::jsonb where sitting_id = $1`,
          [sittingId],
        )
        expect((await addBeer(FRIDAY_NIGHT)).status).toBe('accepted')
        const { rows } = await world.owner.query<{ entry: Record<string, unknown> }>(
          'select recent_actions -> 0 as entry from restro.table_orders where sitting_id = $1',
          [sittingId],
        )
        const at = new Date(Date.now() + 60_000).toISOString()
        const full = Array.from({ length: ORDER_CHANGES_PER_MINUTE }, () => ({
          ...rows[0]?.entry,
          actionId: randomUUID(),
          at,
        }))
        await world.owner.query(
          'update restro.table_orders set recent_actions = $2::jsonb where sitting_id = $1',
          [sittingId, JSON.stringify(full)],
        )
      },
      event: addBeer,
      status: 'refused',
    },
    {
      kind: ORDER_PACE_KIND,
      subject: () => tableId,
      ready: liftPauses,
      event: (now) =>
        run(
          {
            type: 'order.send',
            tableId,
            actionId: randomUUID(),
            ageMs: 50,
            lines: shownAt(menu, [{ itemId: beer, optionIds: [], qty: 1, note: '' }]),
          },
          guest(now),
        ),
      status: 'refused',
    },
  ]

  /** Every alert of the kind about the subject, oldest service day first. */
  async function alertsOf({ kind, subject }: Case) {
    const { rows } = await world.owner.query<{
      id: string
      day: string
      open: boolean
      details: Record<string, unknown>
    }>(
      `select id, service_date::text as day, done_at is null as open, details
         from restro.alerts where kind = $1 and subject_id = $2 order by service_date, id`,
      [kind, subject()],
    )
    return rows
  }
  const daysOf = async (of: Case) => (await alertsOf(of)).map(({ day, open }) => ({ day, open }))

  async function happens(of: Case, now: Date) {
    await of.ready()
    expect((await of.event(now)).status).toBe(of.status)
  }

  beforeAll(async () => {
    world = await openServiceWorld('team-alerts-per-day')
    tableId = world.tables[0] as string
    const code = `code${randomUUID().replaceAll('-', '')}`
    codeHash = await hashTableCode(code)
    await world.owner.query(
      'update restro.tables set qr_token = $2, qr_code_hash = $3 where id = $1',
      [tableId, code, codeHash],
    )
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [
        world.venueId,
        JSON.stringify({
          ...DEFAULT_ORDERING_SETTINGS,
          locationCheck: false,
          capMinor: null,
          pacePer15Minutes: PACE,
        }),
      ],
    )
    // Open at every hour these tests act at; the service day still ends at 07:00.
    await world.openAroundTheClock(FRIDAY_NIGHT)
    await world.declareCapabilities({ notesReachTicket: false, firstItemsOpenBill: true })
    await world.owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'sim', $3)`,
      [integrationId, world.tenantId, `${integrationId.toLowerCase()}.team-alerts.test`],
    )
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at, source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `acct_${randomUUID().replaceAll('-', '')}`],
    )
  }, 120_000)

  afterAll(async () => {
    await world?.close()
  }, 60_000)

  beforeEach(async () => {
    await liftPauses()
    await world.owner.query('delete from restro.alerts where tenant_id = $1', [world.tenantId])
    await world.owner.query(
      'update restro.sittings set ended_at = now(), end_reason = $2 where table_id = $1 and ended_at is null',
      [tableId, 'staff_closed'],
    )
    sittingId = await world.openSitting(tableId, FRIDAY)
    // These sent orders fill the pace, and one beer waits on the order to be sent past it.
    for (let filled = 0; filled < PACE; filled++) {
      sent += 1
      await world.addSentOrder({
        tableId,
        sittingId,
        actionId: randomUUID(),
        reference: `P${String(sent).padStart(3, '0')}`,
        serviceDate: FRIDAY,
      })
    }
    expect((await addBeer(FRIDAY_NIGHT)).status).toBe('accepted')
  })

  describe.each(cases)('$kind', (of) => {
    it('stays quiet for a repeat on the same service day, past midnight too', async () => {
      await happens(of, FRIDAY_NIGHT)
      await happens(of, FRIDAY_LATE)
      expect(await daysOf(of)).toEqual([{ day: FRIDAY, open: true }])
    })

    it('raises a new alert on a later service day although the old one is still open', async () => {
      await happens(of, FRIDAY_NIGHT)
      await happens(of, SATURDAY_DAYTIME)
      await happens(of, SATURDAY_DAYTIME)
      expect(await daysOf(of)).toEqual([
        { day: FRIDAY, open: true },
        { day: SATURDAY, open: true },
      ])
    })

    it('raises it after a dropped alert too, and the team is told of the new one alone', async () => {
      await happens(of, FRIDAY_NIGHT)
      await world.owner.query(
        `update restro.alerts set details = details || '{"delivery":{"suppressed":true}}'::jsonb
          where kind = $1 and subject_id = $2`,
        [of.kind, of.subject()],
      )
      await happens(of, SATURDAY_DAYTIME)
      const found = await alertsOf(of)
      expect(found.map(({ day }) => day)).toEqual([FRIDAY, SATURDAY])

      // Within the service hours of Saturday, once the team's digest is due.
      const raisedAt = SATURDAY_DAYTIME
      const plan = planDelivery({
        now: new Date(raisedAt.getTime() + 60 * 60_000),
        window: {
          date: SATURDAY,
          opensAt: raisedAt,
          closesAt: new Date(raisedAt.getTime() + 12 * 60 * 60_000),
          inService: true,
        },
        alerts: found.map((alert) => ({
          id: alert.id,
          kind: of.kind,
          audience: 'restro' as const,
          raisedAt: alert.day === FRIDAY ? FRIDAY_NIGHT : raisedAt,
          doneAt: null,
          delivery: readDelivery(alert.details),
          telegramRef: null,
        })),
        reachable: { push: true, venueTelegram: true, team: true },
      })
      expect(plan.steps).toEqual([
        { receiver: 'team', step: 'new', alertIds: [found[1]?.id], ownersOnly: false },
      ])
    })

    // For order_rate this proves the lock on the table's order. For connection_unstable that lock or
    // the one active pause a connection may have (`pauses_active_unique`) is enough; without both,
    // each event makes its own alert.
    it('makes one alert of two events at the same moment on the later day', async () => {
      await happens(of, FRIDAY_NIGHT)
      await of.ready()
      await world.saveTogether([() => of.event(SATURDAY_DAYTIME), () => of.event(SATURDAY_DAYTIME)])
      expect(await daysOf(of)).toEqual([
        { day: FRIDAY, open: true },
        { day: SATURDAY, open: true },
      ])
    }, 30_000)
  })
})
