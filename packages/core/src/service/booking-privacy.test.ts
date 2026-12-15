// The venue's own privacy notice in its booking file (#1136), on a real Postgres as the restro_app
// role: the file every published venue has, whatever its modules, carries the address of the
// venue's legal details once all four are saved, and leaves it out (the bytes it always was) while
// there are none or after they are cleared. The address is the only part of the details it carries
// (rule 3). Skipped without a database; the schema's own checks run without one.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { BookingFileSchema } from '../guest-files'
import { DEFAULT_ORDERING_SETTINGS, WEEKDAYS } from '../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { DEFAULT_GUEST_FEATURES } from '../theme/presentation'
import { readBookingFile } from './booking'
import type { ServiceContext } from './context'
import { applyService, type ServiceCommand } from './index'

const NOW = new Date('2026-12-15T10:00:00Z')

const LEGAL = {
  name: 'Club Nights EOOD',
  eik: '123456789',
  address: 'Sofia, 1 Example Street',
  privacyUrl: 'https://club.example/privacy',
}

describe('the booking file’s privacy notice (#1136)', () => {
  const base = {
    venue_id: 'vn_0123456789ABCDEFGHIJKL',
    name: 'Club',
    on: false,
    time_zone: 'Europe/Sofia',
    day_ends_at: '07:00',
    hours: Object.fromEntries(WEEKDAYS.map((day) => [day, null])),
    closed_dates: [],
    areas: [],
    plans: [],
  }

  it('is a full https:// link or left out', () => {
    const parsed = BookingFileSchema.safeParse(base)
    if (!parsed.success) throw parsed.error
    expect(parsed.data).not.toHaveProperty('privacy_url')
    expect(
      BookingFileSchema.parse({ ...base, privacy_url: 'https://club.example/privacy' }).privacy_url,
    ).toBe('https://club.example/privacy')
    for (const bad of [
      'http://club.example/privacy',
      'javascript:alert(1)',
      '/legal/privacy',
      '',
      `https://club.example/${'a'.repeat(500)}`,
    ]) {
      expect(BookingFileSchema.safeParse({ ...base, privacy_url: bad }).success).toBe(false)
    }
  })
})

describe.skipIf(!hasDatabase)(
  'the venue’s notice in its booking file (as the restro_app role)',
  () => {
    let world: ServiceWorld
    let ownerId: string

    beforeAll(async () => {
      world = await openServiceWorld('booking-privacy')
      ownerId = await world.addUser('owner')
    }, 60_000)

    afterAll(async () => {
      await world?.close()
    })

    const setLegal = async (legalDetails: typeof LEGAL | null) => {
      const context: ServiceContext = {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'staff',
        actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
        jobId: `req-${randomUUID()}`,
        signedInAt: new Date(),
      }
      const command = {
        type: 'settings.paying_set',
        changes: { legalDetails },
        providerMinMinor: 50,
      } as ServiceCommand
      expect((await applyService(world.app, command, context)).result).toMatchObject({
        status: 'accepted',
      })
    }
    const file = () => readBookingFile(world.app, world.tenantId, world.venueId, NOW)

    it('leaves the notice out while the venue has no legal details, with no module on', async () => {
      const read = await file()
      expect(read).not.toBeNull()
      expect(read?.on).toBe(false)
      expect(read).not.toHaveProperty('privacy_url')
    })

    it('carries the notice’s address, and nothing else of the details, once they are saved', async () => {
      await setLegal(LEGAL)
      const read = await file()
      expect(BookingFileSchema.parse(read)).toEqual(read)
      expect(read?.privacy_url).toBe(LEGAL.privacyUrl)
      const bytes = JSON.stringify(read)
      for (const value of [LEGAL.name, LEGAL.eik, LEGAL.address]) {
        expect(bytes).not.toContain(value)
      }
    })

    it('leaves it out again once the details are cleared', async () => {
      // The details clear only once ordering and the location check are off (#288); the world
      // opens with ordering on.
      await world.owner.query(
        `update restro.venues
            set settings = jsonb_set(jsonb_set(settings, '{guest_features}', $2::jsonb), '{ordering}', $3::jsonb)
          where id = $1`,
        [
          world.venueId,
          JSON.stringify({ ...DEFAULT_GUEST_FEATURES, ordering: false }),
          JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, locationCheck: false }),
        ],
      )
      await setLegal(null)
      expect(await file()).not.toHaveProperty('privacy_url')
    })
  },
)
