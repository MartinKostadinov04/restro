// The club's own websites (#609, story 31), on a real Postgres as the restro_app role: added and
// removed through `applyService` with their Log lines, each written as the browser writes an
// origin, at most three, the rest of the online settings untouched, and published in the booking
// file the page's framing rule reads (rule 4). Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../../apply/test-database'
import { BookingFileSchema } from '../../guest-files'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { applyService } from '../apply-service'
import { readBookingFile } from '../booking'
import type { ServiceContext } from '../context'
import type { ServiceCommand } from '../index'
import { RESERVATION_COMMANDS } from './commands'

const NOW = new Date('2026-12-04T10:00:00Z')

describe("the websites' commands", () => {
  it('are settings-class: the reservation settings, the password again, a person only', () => {
    for (const type of ['reservation_website.add', 'reservation_website.remove'] as const) {
      const definition = RESERVATION_COMMANDS[type]
      expect(definition.permission, type).toBe('settings.reservations')
      expect(definition.freshSignIn, type).toBe(true)
      expect(definition.origins, type).toEqual(['staff'])
      expect(definition.venueLock, type).toBe('update')
    }
  })

  it('take an https:// origin with no path, and give it back as the browser writes it', () => {
    const schema = RESERVATION_COMMANDS['reservation_website.add'].schema
    const parsed = schema.safeParse({
      type: 'reservation_website.add',
      origin: ' HTTPS://Club.Example:443/ ',
    })
    expect(parsed.success && parsed.data).toEqual({
      type: 'reservation_website.add',
      origin: 'https://club.example',
    })
    for (const origin of ['http://club.example', 'https://club.example/book', 'club.example']) {
      expect(schema.safeParse({ type: 'reservation_website.add', origin }).success, origin).toBe(
        false,
      )
    }
  })
})

describe.skipIf(!hasDatabase)('the club’s own websites (as the restro_app role)', () => {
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
  const run = async (command: Record<string, unknown>) =>
    (await applyService(world.app, command as ServiceCommand, staff())).result
  const add = (origin: string) => run({ type: 'reservation_website.add', origin })
  const remove = (origin: string) => run({ type: 'reservation_website.remove', origin })

  const stored = async () =>
    (
      await world.owner.query<{ online: Record<string, unknown> }>(
        'select online from restro.reservation_settings where venue_id = $1',
        [world.venueId],
      )
    ).rows[0]?.online
  const logged = async () =>
    (
      await world.owner.query<{ to_state: string; details: Record<string, unknown> }>(
        `select to_state, details from restro.log_entries
          where venue_id = $1 and kind = 'reservation_settings.changed' and to_state like 'website%'
          order by seq`,
        [world.venueId],
      )
    ).rows.map((line) => [line.to_state, line.details.website])

  beforeAll(async () => {
    world = await openServiceWorld('venue-websites')
    ownerId = await world.addUser('owner')
  }, 60_000)

  afterAll(async () => {
    await world?.close()
  })

  it('needs the settings row first, as every online setting does', async () => {
    expect(await add('https://club.example')).toMatchObject({
      status: 'refused',
      code: 'settings_missing',
    })
    expect(await run({ type: 'reservation_settings.set', turnMinutes: 120 })).toMatchObject({
      status: 'accepted',
    })
    expect(await run({ type: 'reservation_online.set', bookingPage: true })).toMatchObject({
      status: 'accepted',
    })
  })

  it('adds a site as its origin, once, with one Log line, and leaves the other values alone', async () => {
    expect(await add('https://Club.Example/')).toMatchObject({
      status: 'accepted',
      details: { website: 'https://club.example' },
    })
    // The same site again writes nothing: a double tap and an Undo settle on one list.
    expect(await add('https://club.example')).toMatchObject({ status: 'accepted' })
    expect(await stored()).toMatchObject({ bookingPage: true, websites: ['https://club.example'] })
    expect(await logged()).toEqual([['website_added', 'https://club.example']])
  })

  it('keeps at most three, and refuses a fourth', async () => {
    await add('https://www.club.example')
    await add('https://tickets.example:8443')
    expect(await add('https://fourth.example')).toMatchObject({
      status: 'refused',
      code: 'websites_full',
    })
    expect((await stored())?.websites).toEqual([
      'https://club.example',
      'https://www.club.example',
      'https://tickets.example:8443',
    ])
  })

  it('publishes them in the booking file, which the page’s framing rule reads', async () => {
    const file = await readBookingFile(world.app, world.tenantId, world.venueId, NOW)
    expect(BookingFileSchema.parse(file)).toEqual(file)
    expect(file?.websites).toEqual([
      'https://club.example',
      'https://www.club.example',
      'https://tickets.example:8443',
    ])
  })

  it('removes a site, and removing it again writes nothing', async () => {
    expect(await remove('https://www.club.example')).toMatchObject({ status: 'accepted' })
    expect(await remove('https://www.club.example')).toMatchObject({ status: 'accepted' })
    expect((await stored())?.websites).toEqual([
      'https://club.example',
      'https://tickets.example:8443',
    ])
    expect((await logged()).at(-1)).toEqual(['website_removed', 'https://www.club.example'])
    expect((await logged()).filter(([state]) => state === 'website_removed')).toHaveLength(1)
  })

  it('leaves the websites out of the file once none is left, so it is the bytes it was before', async () => {
    await remove('https://club.example')
    await remove('https://tickets.example:8443')
    const file = await readBookingFile(world.app, world.tenantId, world.venueId, NOW)
    expect(file).not.toHaveProperty('websites')
    expect(await stored()).toMatchObject({ websites: [] })
  })

  it('keeps the websites when another online setting is written back', async () => {
    await add('https://club.example')
    expect(await run({ type: 'reservation_online.set', bookingPage: false })).toMatchObject({
      status: 'accepted',
    })
    expect(await stored()).toMatchObject({
      bookingPage: false,
      websites: ['https://club.example'],
    })
  })
})
