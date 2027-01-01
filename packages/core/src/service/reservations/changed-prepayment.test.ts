// A changed prepayment is confirmed before the booking is taken (#1480, D222 point 6), on a real
// Postgres as the restro_app role. Skipped without a database.
//
// The booking page sends the prepayment it showed, 0 for none. Restro works its own out and only
// compares: any difference writes no reservation, no guest record, no payment and no Log line, and
// answers `price_changed` with both amounts.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import { DEFAULT_ORDERING_SETTINGS, type ServiceHours } from '../../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import { readBookingFile, requestBooking } from '../booking'
import type { ServiceContext } from '../context'
import type { HumanCheck } from '../guest'
import type { ServiceCommand } from '../index'

const HOURS: ServiceHours = {
  ...DEFAULT_ORDERING_SETTINGS.serviceHours,
  fri: { opens: '22:00', lastOrders: '04:30', closes: '05:30' },
}
/** Tuesday 20 October 2026, 13:00 in Sofia, and that week's Friday. */
const NOW = new Date('2026-10-20T10:00:00Z')
const FRIDAY = '2026-10-23'
const passes: HumanCheck = async () => 'passed'

describe.skipIf(!hasDatabase)('a changed prepayment (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerId: string

  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: NOW,
    now: NOW,
  })
  const accept = async (command: ServiceCommand) => {
    const { result } = await applyService(world.app, command, staff())
    expect(result.status, `${command.type}: ${JSON.stringify(result)}`).toBe('accepted')
  }
  const ask = (over: Partial<Parameters<typeof requestBooking>[1]> = {}) =>
    requestBooking(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actionId: randomUUID(),
      serviceDate: FRIDAY,
      partySize: 4,
      guestName: 'Maria',
      phone: `+35988${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
      email: 'maria@example.com',
      note: null,
      humanToken: 'token',
      humanCheck: passes,
      prepaymentsAllowed: true,
      seenPrepaymentMinor: undefined,
      now: NOW,
      ...over,
    })
  const online = (over: Record<string, unknown>) =>
    world.owner.query(
      `update restro.reservation_settings set online = online || $2::jsonb where venue_id = $1`,
      [world.venueId, JSON.stringify(over)],
    )
  const written = async () =>
    (
      await world.owner.query<Record<string, string>>(
        `select
           (select count(*) from restro.reservations where venue_id = $1) as reservations,
           (select count(*) from restro.guests where tenant_id = $2) as guests,
           (select count(*) from restro.payments where venue_id = $1) as payments,
           (select count(*) from restro.log_entries where venue_id = $1) as log`,
        [world.venueId, world.tenantId],
      )
    ).rows[0]
  const refusedAs = async (
    over: Partial<Parameters<typeof requestBooking>[1]>,
    oldMinor: number,
    newMinor: number,
  ) => {
    const before = await written()
    expect(await ask({ ...over, seenPrepaymentMinor: oldMinor })).toMatchObject({
      status: 'refused',
      code: 'price_changed',
      details: { oldMinor, newMinor, currency: 'EUR' },
    })
    expect(await written()).toEqual(before)
  }
  const prepaymentOf = async (reservationId: unknown) =>
    (
      await world.owner.query<{ minor: number | null; state: string | null }>(
        'select prepay_minor::int as minor, prepay_state as state from restro.reservations where id = $1',
        [reservationId],
      )
    ).rows[0]
  const idOf = (result: Awaited<ReturnType<typeof ask>>) => {
    expect(result.status, JSON.stringify(result)).toBe('accepted')
    return (result as { details: Record<string, unknown> }).details.reservationId
  }

  beforeAll(async () => {
    world = await openServiceWorld('changed-prepayment')
    ownerId = await world.addUser('owner')
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [world.venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    await world.owner.query(
      `insert into restro.payment_accounts
         (tenant_id, venue_id, provider_kind, account_ref, state, connected_at,
          source, actor, job_id)
       values ($1, $2, 'sim-pay', $3, 'connected', now(), 'restro', 'system', 'test-seed')`,
      [world.tenantId, world.venueId, `simacct_${randomUUID().replaceAll('-', '')}`],
    )
    await accept({ type: 'reservation_settings.set', turnMinutes: 120 } as ServiceCommand)
    await accept({ type: 'reservation_online.set', bookingPage: true })
  }, 60_000)

  afterAll(async () => {
    if (world === undefined) return
    await world.owner.query('delete from restro.payment_accounts where venue_id = $1', [
      world.venueId,
    ])
    await world.close()
  })

  it('asks again up and down, and takes the booking at the amount confirmed', async () => {
    await online({ prepayment: true, prepaymentMinor: 5000 })
    await refusedAs({}, 4000, 5000)
    await refusedAs({}, 6000, 5000)
    const id = idOf(await ask({ seenPrepaymentMinor: 5000 }))
    expect(await prepaymentOf(id)).toEqual({ minor: 5000, state: 'asked' })
  })

  it('asks when a prepayment appeared, and when it is no longer asked', async () => {
    await online({ prepayment: true, prepaymentMinor: 2500 })
    await refusedAs({}, 0, 2500)
    await online({ prepayment: false })
    await refusedAs({}, 2500, 0)
    const id = idOf(await ask({ seenPrepaymentMinor: 0 }))
    expect((await prepaymentOf(id))?.minor).toBeNull()
  })

  it('answers a repeat of an accepted request as before, and the booking keeps its amount', async () => {
    await online({ prepayment: true, prepaymentMinor: 3000 })
    const request = { actionId: randomUUID(), phone: '+359881234567', seenPrepaymentMinor: 3000 }
    const id = idOf(await ask(request))
    await online({ prepaymentMinor: 9000 })
    const before = await written()
    expect(idOf(await ask(request))).toBe(id)
    expect(await written()).toEqual(before)
    expect(await prepaymentOf(id)).toEqual({ minor: 3000, state: 'asked' })
  })

  it('takes the same page and action id again once the guest confirmed', async () => {
    await online({ prepayment: true, prepaymentMinor: 3500 })
    const request = { actionId: randomUUID(), phone: '+359887654321' }
    await refusedAs(request, 3000, 3500)
    await online({ prepaymentMinor: 4500 })
    await refusedAs(request, 3500, 4500)
    const id = idOf(await ask({ ...request, seenPrepaymentMinor: 4500 }))
    expect((await prepaymentOf(id))?.minor).toBe(4500)
  })

  it('refuses a page that sends no amount, and writes nothing', async () => {
    for (const prepayment of [true, false]) {
      await online({ prepayment, prepaymentMinor: 3000 })
      const before = await written()
      expect(await ask()).toMatchObject({ status: 'refused', code: 'page_outdated' })
      expect(await written()).toEqual(before)
    }
  })

  // The page shows what the published file says; the server compares with what it would ask. The
  // two must read the same conditions, or every guest would be asked about a change nobody made.
  it('agrees with the page on when no prepayment is asked', async () => {
    await online({ prepayment: true, prepaymentMinor: 3000 })
    const shown = async (prepaymentsAllowed: boolean) =>
      (
        await readBookingFile(world.app, world.tenantId, world.venueId, NOW, {
          prepaymentsAllowed,
        })
      )?.prepayment?.amount_minor ?? 0

    expect(await shown(true)).toBe(3000)
    idOf(await ask({ seenPrepaymentMinor: await shown(true) }))

    expect(await shown(false)).toBe(0)
    idOf(await ask({ prepaymentsAllowed: false, seenPrepaymentMinor: await shown(false) }))

    await world.owner.query(
      "update restro.payment_accounts set state = 'disconnected' where venue_id = $1",
      [world.venueId],
    )
    try {
      expect(await shown(true)).toBe(0)
      idOf(await ask({ seenPrepaymentMinor: 0 }))
    } finally {
      await world.owner.query(
        "update restro.payment_accounts set state = 'connected' where venue_id = $1",
        [world.venueId],
      )
    }
  })
})
