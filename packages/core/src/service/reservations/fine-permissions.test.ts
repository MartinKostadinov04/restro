// Each reservation and song command asks for its own permission (D212): a person who holds exactly
// one is let through the commands of that one and refused every other, by `applyService` itself.
// A command that gets past the check may still be refused for what it names (no such party): only
// the permission answer is read. Skipped without a database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { PermissionKey } from '../../access'
import { hasDatabase } from '../../apply/test-database'
import { newId } from '../../ids'
import { addDaysToDay, serviceDate } from '../../service-day'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import type { ServiceCommand } from '../index'
import { SONG_COMMANDS } from '../songs/commands'
import { readBookingChecks } from './booking-checks'
import { RESERVATION_COMMANDS } from './commands'
import { readGuestList } from './guests-read'
import { readReservationAccess, readReservationNight } from './read'

const { publicKey } = generateKeyPairSync('x25519')
const OPTIONS = {
  sealPublicKey: publicKey,
  pinPepper: 'a-test-pepper-of-at-least-32-characters',
}
const NIGHT = addDaysToDay(serviceDate(new Date(), 'UTC', '07:00'), 40)
const startsAt = `${NIGHT}T21:00:00Z`

const rv = newId('rv')
const sp = newId('sp')
const sq = newId('sq')

/** One command of every kind a person sends, and the keys any one of which lets it through. */
const ASKED: readonly (readonly [Record<string, unknown>, readonly PermissionKey[]])[] = [
  [{ type: 'plan.remove', planId: newId('fp') }, ['booking_settings.plan']],
  [{ type: 'reservation_closed_date.add', date: NIGHT }, ['booking_settings.closed']],
  [{ type: 'reservation_settings.set', turnMinutes: 90 }, ['booking_settings.rules']],
  [{ type: 'reservation_settings.set', pinActions: { copy: 'pin' } }, ['booking_settings.pin']],
  [{ type: 'reservation_online.set', bookingPage: false }, ['booking_settings.online']],
  [{ type: 'reservation_prepayment_off_bill.set', on: false }, ['booking_settings.prepay']],
  [{ type: 'guest.save', guestId: newId('gu'), name: 'Guest' }, ['guests.edit']],
  [{ type: 'guest.private_note', guestId: newId('gu'), note: 'A note' }, ['guests.notes_edit']],
  [{ type: 'guest.erase', guestId: newId('gu') }, ['guests.erase']],
  [
    {
      type: 'reservation.create',
      serviceDate: NIGHT,
      startsAt,
      kind: 'booking',
      status: 'reserved',
      partySize: 2,
      partyLabel: 'A party',
      phone: '+359888000111',
    },
    ['bookings.take'],
  ],
  [{ type: 'reservation.edit', reservationId: rv, partySize: 3 }, ['bookings.edit']],
  [{ type: 'reservation.cancel', reservationId: rv }, ['bookings.cancel']],
  [{ type: 'reservation.confirm', reservationId: rv }, ['bookings.online']],
  [{ type: 'reservation.delete', reservationId: rv }, ['bookings.take', 'bookings.delete_any']],
  [{ type: 'reservation.restore', reservationId: rv }, ['bookings.delete_any']],
  [{ type: 'reservation.set_status', reservationId: rv, status: 'no_show' }, ['bookings.no_show']],
  [{ type: 'reservation.set_status', reservationId: rv, status: 'finished' }, ['bookings.arrive']],
  [{ type: 'reservation.set_guests', reservationId: rv, partySize: 3 }, ['bookings.arrive']],
  [{ type: 'reservation.put_back', reservationId: rv }, ['bookings.no_show', 'bookings.put_back']],
  [{ type: 'reservation.undo_put_back', reservationId: rv }, ['bookings.put_back']],
  [{ type: 'reservation.release_spots', reservationId: rv }, ['bookings.tables']],
  [{ type: 'waiting.reorder', reservationId: rv }, ['bookings.waiting']],
  [{ type: 'block.remove', reservationId: rv }, ['bookings.block']],
  [{ type: 'block.save', serviceDate: NIGHT, startsAt, spotIds: [sp] }, ['bookings.block']],
  [{ type: 'night.end' }, ['bookings.end_night']],
  [{ type: 'reservation.deducted_at_pos', reservationId: rv }, ['booking_money.till']],
  [
    { type: 'songs.mark_not_played', songRequestId: sq, reason: 'not_in_library' },
    ['songs.refuse', 'songs.greeting'],
  ],
  [{ type: 'songs.mark_played', songRequestId: sq }, ['songs.play', 'songs.greeting']],
  [{ type: 'songs.set_awaiting_size', awaitingSetSize: 3 }, ['songs.waiting_size']],
  [{ type: 'songs.open_door' }, ['songs.door']],
  [{ type: 'plan.save', name: 'Floor' }, ['booking_settings.plan']],
  [
    {
      type: 'spot.save',
      planId: newId('fp'),
      name: 'T1',
      kind: 'table',
      shape: 'rect',
      x: 0,
      y: 0,
      width: 4,
      height: 4,
    },
    ['booking_settings.plan'],
  ],
  [{ type: 'spot.remove', spotId: sp }, ['booking_settings.plan']],
  [{ type: 'spot.set_seats', spotId: sp, seats: 4 }, ['booking_settings.plan']],
  [{ type: 'spot_kind.save', key: 'booth', label: 'Booth' }, ['booking_settings.plan']],
  [{ type: 'spot_kind.remove', key: 'booth' }, ['booking_settings.plan']],
  [{ type: 'reservation_closed_date.remove', date: NIGHT }, ['booking_settings.closed']],
  [{ type: 'reservation_online_guests.set', autoConfirm: false }, ['booking_settings.online']],
  [{ type: 'reservation_website.add', origin: 'https://example.com' }, ['booking_settings.online']],
  [
    { type: 'reservation_website.remove', origin: 'https://example.com' },
    ['booking_settings.online'],
  ],
  [
    { type: 'reservation_online_prepayment.set', prepayment: false, providerMinimumMinor: 50 },
    ['booking_settings.prepay'],
  ],
  [{ type: 'reservation.decline', reservationId: rv }, ['bookings.online']],
  [
    { type: 'reservation.copy', reservationId: rv, serviceDate: NIGHT, startsAt },
    ['bookings.take'],
  ],
  [{ type: 'reservation.set_pay_rule', reservationId: rv, rule: null }, ['booking_money.rule']],
  [
    {
      type: 'reservation.prepayment_amount',
      reservationId: rv,
      amountMinor: 1000,
      providerMinimumMinor: 50,
    },
    ['booking_money.rule'],
  ],
  [
    { type: 'reservation.record_money', reservationId: rv, amountMinor: 1000, method: 'cash' },
    ['booking_money.record'],
  ],
  [{ type: 'reservation.prepayment_close_unresolved', reservationId: rv }, ['booking_money.close']],
  [
    {
      type: 'reservation.send_payment_link',
      reservationId: rv,
      tokenHash: 'a'.repeat(64),
    },
    ['booking_money.link'],
  ],
  [
    { type: 'reservation.paid_in_cash', reservationId: rv, amountMinor: 1000 },
    ['booking_money.cash'],
  ],
  [{ type: 'reservation.arrive', reservationId: rv }, ['bookings.arrive']],
  [
    {
      type: 'reservation.seat_walk_in',
      serviceDate: NIGHT,
      spotIds: [sp],
      partySize: 2,
      partyLabel: 'Walk-in',
    },
    ['bookings.arrive'],
  ],
  [{ type: 'reservation.undo_arrival', reservationId: rv }, ['bookings.arrive']],
  [{ type: 'reservation.hold_spots', reservationId: rv, spotIds: [sp] }, ['bookings.tables']],
  [
    { type: 'reservation.change_tables', reservationId: rv, from: [sp], spotIds: [newId('sp')] },
    ['bookings.tables'],
  ],
  [
    { type: 'waiting.add', serviceDate: NIGHT, partySize: 2, partyLabel: 'Waiting' },
    ['bookings.waiting'],
  ],
]

describe.skipIf(!hasDatabase)('one fine permission at a time', () => {
  let world: ServiceWorld
  const people = new Map<PermissionKey, string>()
  const keys = [...new Set(ASKED.flatMap(([, allowed]) => allowed))]

  /** A member of the venue's staff whose one role holds exactly these. */
  const holding = async (userId: string, permissions: readonly PermissionKey[]) => {
    const staffMemberId = await world.addStaff([], userId)
    await world.owner.query(
      `update restro.roles set permissions = $3
        where tenant_id = $1 and id in (select role_id from restro.role_assignments
                                         where tenant_id = $1 and staff_member_id = $2)`,
      [world.tenantId, staffMemberId, permissions],
    )
  }

  beforeAll(async () => {
    world = await openServiceWorld('fine-permissions')
    await world.switchSongRequestsOn()
    for (const key of keys) {
      const userId = await world.addUser('member')
      // The role holds this one permission, and seeing the night where it is a booking's.
      await holding(userId, /^booking(s|_money)\./.test(key) ? ['bookings.see', key] : [key])
      people.set(key, userId)
    }
  })

  afterAll(async () => {
    await world?.close()
  })

  const run = async (
    command: Record<string, unknown>,
    userId: string,
    sessionId = `sess-${randomUUID()}`,
  ) =>
    (
      await applyService(
        world.app,
        command as ServiceCommand,
        {
          tenantId: world.tenantId,
          venueId: world.venueId,
          origin: 'staff',
          actor: { kind: 'user', userId, sessionId },
          jobId: `req-${randomUUID()}`,
          signedInAt: new Date(),
        },
        OPTIONS,
      )
    ).result

  it('lets each command through for its own permission and no other', {
    timeout: 60_000,
  }, async () => {
    const wrong: string[] = []
    for (const [command, allowed] of ASKED) {
      for (const key of keys) {
        const result = await run(command, people.get(key) ?? '')
        const code = result.status === 'accepted' ? null : result.code
        if (code === 'invalid_command') wrong.push(`${command.type}: the test's command is not one`)
        else if ((code === 'permission_denied') === allowed.includes(key)) {
          wrong.push(`${command.type} with ${key}: ${code ?? 'accepted'}`)
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('has a row for every command a person sends', () => {
    const asked = new Set(ASKED.map(([command]) => command.type))
    const missing = Object.entries(RESERVATION_COMMANDS)
      .filter(([, command]) => (command.origins as readonly string[]).includes('staff'))
      .map(([type]) => type)
      .filter((type) => !asked.has(type))
    expect(missing).toEqual([])
  })

  it('takes the "save to the regulars" tick only from who may edit guests too', async () => {
    const booking = {
      type: 'reservation.create',
      serviceDate: NIGHT,
      startsAt,
      kind: 'booking',
      status: 'reserved',
      partySize: 2,
      partyLabel: 'A party',
      phone: '+359888000222',
      saveAsRegular: true,
    }
    const result = await run(booking, people.get('bookings.take') ?? '')
    expect(result).toMatchObject({ code: 'permission_denied' })
    const sessionId = `sess-${randomUUID()}`
    await world.addSharedDevice(sessionId)
    const tablet = await world.addUser('member')
    expect(await run(booking, tablet, sessionId)).toMatchObject({ code: 'pin_required' })
  })

  it('shows the guest from the list in the booking form, and the list, with guests.see', async () => {
    const phone = '+359888000333'
    const editor = people.get('guests.edit') ?? ''
    await run({ type: 'guest.save', name: 'Listed', phone }, editor)
    const reading = (userId: string) => ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user' as const, userId, sessionId: `sess-${randomUUID()}` },
    })
    const checks = async (userId: string) => {
      const read = await readBookingChecks(world.app, {
        ...reading(userId),
        day: NIGHT,
        startsAt: new Date(startsAt),
        endsAt: null,
        phone,
        partySize: 2,
        name: null,
        spotIds: [],
      })
      return read.ok ? read.checks.listed : read.code
    }
    const seer = await world.addUser('member')
    const both = await world.addUser('member')
    await holding(seer, ['bookings.see'])
    await holding(both, ['bookings.see', 'guests.see'])
    expect(await checks(seer)).toBeNull()
    expect(await checks(both)).toMatchObject({ name: 'Listed' })

    const listOnly = await world.addUser('member')
    await holding(listOnly, ['guests.see'])
    expect((await readGuestList(world.app, reading(listOnly))).ok).toBe(true)
    expect((await readReservationAccess(world.app, reading(listOnly))).ok).toBe(true)
    expect((await readReservationNight(world.app, reading(listOnly))).ok).toBe(false)
    expect((await readGuestList(world.app, reading(seer))).ok).toBe(false)
  })

  it('names what it asks on every command a person sends', () => {
    const silent = Object.entries({ ...RESERVATION_COMMANDS, ...SONG_COMMANDS })
      .filter(([, command]) => (command.origins as readonly string[]).includes('staff'))
      .filter(([, command]) => !('asks' in command) && !('asksOf' in command))
      .map(([type]) => type)
    // Answering a guest's report of a song has no permission of its own in the list yet.
    expect(silent).toEqual([])
  })
})
