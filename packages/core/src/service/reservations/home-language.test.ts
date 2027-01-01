// A guest's phone and the menu's main language (#1373, D218), on a real Postgres as the restro_app
// role. A number typed without its country is read in the venue's home country. Making another
// language the menu's main one must not move that country: the guests saved before the change would
// no longer be found by the numbers people type. Skipped without a database.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../../access/seed-authority'

import { changeVenueLanguages } from '../../apply/languages'
import { hasDatabase } from '../../apply/test-database'
import { DEFAULT_ORDERING_SETTINGS } from '../../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import { requestBooking } from '../booking'
import type { ServiceActor, ServiceContext } from '../context'
import type { ServiceCommand } from '../index'
import { readBookingChecks } from './booking-checks'

/** Tuesday 20 October 2026, 13:00 in Sofia; that week's Friday, and 22:00 of it. */
const NOW = new Date('2026-10-20T10:00:00Z')
const FRIDAY = '2026-10-23'
const TEN_IN_THE_EVENING = '2026-10-23T19:00:00.000Z'

describe.skipIf(!hasDatabase)('a guest’s phone after the menu’s main language changed', () => {
  let world: ServiceWorld
  let actor: ServiceActor

  const accept = async (command: ServiceCommand) => {
    const context: ServiceContext = {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'staff',
      actor,
      jobId: `req-${randomUUID()}`,
      signedInAt: NOW,
      now: NOW,
    }
    const { result } = await applyService(world.app, command, context)
    if (result.status !== 'accepted') {
      throw new Error(`${command.type} refused: ${result.code} ${JSON.stringify(result.details)}`)
    }
    return result.details
  }

  /** A booking the staff type in; the guest it was linked to. */
  const book = async (serviceDate: string, startsAt: string, phone: string, guestName: string) => {
    const { reservationId } = await accept({
      type: 'reservation.create',
      serviceDate,
      startsAt,
      kind: 'booking',
      status: 'reserved',
      partySize: 4,
      spotIds: [],
      phone,
      guestName,
    } as ServiceCommand)
    const { rows } = await world.owner.query<{ guest_id: string | null }>(
      'select guest_id from restro.reservations where id = $1',
      [reservationId],
    )
    return rows[0]?.guest_id
  }

  /** A booking a guest asks for on the booking page. */
  const ask = (phone: string) =>
    requestBooking(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actionId: randomUUID(),
      serviceDate: FRIDAY,
      partySize: 4,
      guestName: 'Mira',
      phone,
      email: 'mira@example.com',
      note: null,
      seenPrepaymentMinor: 0,
      humanToken: 'token',
      humanCheck: async () => 'passed',
      now: NOW,
    })

  const makeMain = (language: 'bg_BG' | 'en_US') =>
    changeVenueLanguages(world.app, seedAuthority(world.tenantId), {
      venueId: world.venueId,
      change: { kind: 'main', language },
    })

  beforeAll(async () => {
    world = await openServiceWorld('home-language')
    actor = {
      kind: 'user',
      userId: await world.addUser('owner'),
      sessionId: `sess-${randomUUID()}`,
    }
    const { rows } = await world.owner.query<{ default_locale: string }>(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb)
        where id = $1 returning default_locale`,
      [
        world.venueId,
        JSON.stringify({
          ...DEFAULT_ORDERING_SETTINGS,
          serviceHours: {
            ...DEFAULT_ORDERING_SETTINGS.serviceHours,
            fri: { opens: '22:00', lastOrders: '04:30', closes: '05:30' },
          },
        }),
      ],
    )
    expect(rows[0]?.default_locale).toBe('bg_BG')
    await accept({ type: 'reservation_settings.set', turnMinutes: 120 } as ServiceCommand)
    await accept({ type: 'reservation_online.set', bookingPage: true })
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  it('finds the guest a number was saved for before the change, however often it changes', async () => {
    const saved = await book(FRIDAY, TEN_IN_THE_EVENING, '0888 123 456', 'Mira Ivanova')
    expect(saved).toBeTruthy()
    await makeMain('en_US')

    expect(await book('2026-10-30', '2026-10-30T20:00:00.000Z', '0888 123 456', 'Mira')).toBe(saved)

    // The hint that this contact is already booked that night, by the number alone.
    const read = await readBookingChecks(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor,
      day: FRIDAY,
      startsAt: new Date(TEN_IN_THE_EVENING),
      endsAt: null,
      partySize: 4,
      name: null,
      phone: '0888 123 456',
      spotIds: [],
    })
    expect(read).toMatchObject({ ok: true, checks: { sameContact: { name: 'Mira Ivanova' } } })

    await makeMain('bg_BG')
    await makeMain('en_US')
    expect(await book('2026-11-06', '2026-11-06T20:00:00.000Z', '0888 123 456', 'Mira')).toBe(saved)
  })

  it('answers a second request for the same night with the first one', async () => {
    await makeMain('bg_BG')
    const first = await ask('0888 123 457')
    if (first.status !== 'accepted') throw new Error(`refused: ${first.code}`)
    await makeMain('en_US')
    expect(await ask('0888 123 457')).toMatchObject({
      status: 'accepted',
      details: { reservationId: first.details.reservationId, repeated: true },
    })
  })
})
