// Every writer of the ordering, paying and pay-first settings refuses a call without the permission
// of what it changes, by itself and whoever calls it (the permissions plan, §4): against Postgres
// as restro_app, generated cases for each writer and each permission it may need. The lists below
// must name each of them, so a new writer in these files fails here until it has a case.

import { fileURLToPath } from 'node:url'
import { areas } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  type Authority,
  type Can,
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type VenueKey,
} from '../../access'
import { seedAuthority, seedCan } from '../../access/seed-authority'
import { type JobReason, systemAuthority } from '../../access/system-authority'
import {
  dropAlertRecipientIn,
  patchOrderingSettingsIn,
  setOrderingSettings,
} from '../../apply/ordering-settings'
import { patchPayFirstSettingsIn } from '../../apply/pay-first-settings'
import { patchPayingSettingsIn } from '../../apply/paying-settings'
import { createArea } from '../../apply/tables'
import { hasDatabase, testSlug } from '../../apply/test-database'
import { newId } from '../../ids'
import {
  DEFAULT_ORDERING_SETTINGS,
  type OrderingSettings,
  type ServiceHours,
} from '../../ordering-settings'
import { prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { EVERYWHERE, personWith, storedOf } from '../../testing/writer-cases'
import { writersOf } from '../../testing/writers'
import type { ServiceActor } from '../context'
import { placeAuthority } from './authority'
import { proofOfCommand } from './passed'

const FILES = ['ordering-settings', 'paying-settings', 'pay-first-settings']
const SRC = fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/')

const LEAVER = 'user-who-leaves'
const GROUP = '-100123'
const OPEN = { opens: '18:00', lastOrders: '23:00', closes: '23:30' }
const FRIDAYS: ServiceHours = { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: OPEN }
/** Everything the ordering settings fall under. */
const ORDERING_KEYS: readonly VenueKey[] = [
  'venue.order_rules',
  'venue.hours',
  'venue.alerts',
  'venue.telegram',
]

interface Given {
  readonly can: Can<never>
  readonly more?: readonly Can<never>[]
}
type Write = (tx: WriteTx, given: Given, venueId: string) => Promise<unknown>

const ordering =
  (patch: Partial<OrderingSettings>): Write =>
  (tx, given, venueId) =>
    patchOrderingSettingsIn(tx, given, venueId, patch)

/** A writer a command of `applyService` calls inside its transaction, by what it changes. */
const GIVEN: Readonly<
  Record<
    string,
    readonly { readonly what: string; readonly key: VenueKey; readonly write: Write }[]
  >
> = {
  patchOrderingSettingsIn: [
    { what: 'a limit', key: 'venue.order_rules', write: ordering({ passMinutes: 45 }) },
    { what: 'the hours', key: 'venue.hours', write: ordering({ serviceHours: FRIDAYS }) },
    {
      what: 'who gets the alerts',
      key: 'venue.alerts',
      write: ordering({ alertRecipientUserIds: ['user-new'] }),
    },
    {
      what: 'the Telegram group',
      key: 'venue.telegram',
      write: ordering({ telegramChatId: GROUP }),
    },
  ],
  patchPayingSettingsIn: [
    {
      what: 'the smallest card payment',
      key: 'account.minimum',
      write: (tx, given, venueId) =>
        patchPayingSettingsIn(tx, given, venueId, { minCardMinor: 500 }, 50),
    },
    {
      what: 'the legal details',
      key: 'account.legal',
      write: (tx, given, venueId) =>
        patchPayingSettingsIn(
          tx,
          given,
          venueId,
          {
            legalDetails: {
              name: 'Example Ltd',
              eik: '123456789',
              address: '1 Example Street',
              privacyUrl: 'https://example.com/privacy',
            },
          },
          50,
        ),
    },
  ],
  patchPayFirstSettingsIn: [
    {
      what: 'the venue’s own choice',
      key: 'account.pay_first',
      write: (tx, { can }, venueId) =>
        patchPayFirstSettingsIn(tx, can, venueId, { applies: false }),
    },
    {
      what: 'an area’s own choice',
      key: 'tables.pay_first',
      write: async (tx, { can }, venueId) => {
        const [area] = await tx.select().from(areas).where(eq(areas.venueId, venueId))
        if (area === undefined) throw new Error('the venue has no area')
        return patchPayFirstSettingsIn(tx, can, venueId, { group: area.id, value: true })
      },
    },
  ],
}

/** They have cases of their own below. */
const ALONE = ['dropAlertRecipientIn', 'setOrderingSettings']

const JOBS: readonly JobReason[] = [
  'sync',
  'catalogue_upload',
  'stock',
  'floor',
  'upkeep',
  'publish',
  'telegram',
  'purge',
]

// It reads the types of the whole package: slow beside other test files.
it('has a case for every writer of these files that takes a proof', { timeout: 30_000 }, () => {
  const files = FILES.map((name) => `${SRC}apply/${name}.ts`)
  const writers = writersOf(SRC, 'apply/index.ts').filter(
    ({ file, proof }) => proof && files.includes(file),
  )
  expect(writers.map(({ name }) => name).sort()).toEqual([...Object.keys(GIVEN), ...ALONE].sort())
})

describe.skipIf(!hasDatabase)(
  'a writer of the service settings called without its permission',
  () => {
    const refused = { name: 'ApplyError', code: 'not_allowed' }
    const LONG_AGO = new Date(Date.now() - 3_600_000)
    let world: ServiceWorld
    let stored: () => Promise<unknown>
    let other: string
    let anotherTenantId: string

    async function refuses(attempt: () => Promise<unknown>) {
      const before = await stored()
      await expect(attempt()).rejects.toMatchObject(refused)
      expect(await stored()).toEqual(before)
    }
    async function writes(attempt: () => Promise<unknown>) {
      const before = await stored()
      await attempt()
      expect(await stored()).not.toEqual(before)
    }

    /** A venue of its own for each case, so no case meets another's writes. */
    async function venue(): Promise<string> {
      const { app, tenantId } = world
      const made = await prepareVenue(app, tenantId, { name: 'Bar', slug: testSlug('settings') })
      const settings = { ...DEFAULT_ORDERING_SETTINGS, alertRecipientUserIds: [LEAVER] }
      await world.owner.query(
        `update restro.venues set settings = settings || jsonb_build_object('ordering', $2::jsonb)
        where id = $1`,
        [made.id, JSON.stringify(settings)],
      )
      await createArea(app, seedAuthority(tenantId), made.id, 'Hall')
      return made.id
    }

    beforeAll(async () => {
      world = await openServiceWorld('settings-writers')
      other = await venue()
      anotherTenantId = newId('tn')
      stored = await storedOf(world)
    }, 60_000)

    afterAll(async () => {
      await world?.close()
    })

    const proof = (key: VenueKey, venueId: string, tenantId = world.tenantId) =>
      seedCan(key, tenantId, venueId) as Can<never>
    /** The proof a worker's command hands on: the real one, made by the engine's own function. */
    const jobProof = (key: VenueKey, venueId: string, reason: JobReason) => {
      const { tenantId } = world
      const at = { tenantId, venueId }
      return proofOfCommand({ key, reason }, key, at, { kind: 'system' }, undefined) as Can<never>
    }
    const run = (write: Write, given: Given, venueId: string) =>
      withTenantWrite(world.app, world.tenantId, (tx) => write(tx, given, venueId))

    const cases = Object.entries(GIVEN).flatMap(([name, all]) =>
      all.map((one) => ({
        ...one,
        name,
        others: all.map(({ key }) => key).filter((key) => key !== one.key),
      })),
    )
    describe.each(cases)('$name, $what', ({ name, key, write, others }) => {
      it('refuses the proof of anything else, its other permissions too', async () => {
        const here = await venue()
        for (const wrong of ['venue.see', ...others] as const) {
          await refuses(() => run(write, { can: proof(wrong, here) }, here))
        }
      })

      it('refuses a proof for another venue, or another organisation', async () => {
        const here = await venue()
        await refuses(() => run(write, { can: proof(key, other) }, here))
        await refuses(() => run(write, { can: proof(key, here, anotherTenantId) }, here))
      })

      it('refuses something that only looks like a proof', async () => {
        const here = await venue()
        const lookalike = { ...proof(key, here) } as Can<never>
        await refuses(() => run(write, { can: lookalike }, here))
      })

      it('refuses each of Restro’s own jobs, save the one that links the Telegram group', async () => {
        const here = await venue()
        for (const reason of JOBS) {
          const attempt = () => run(write, { can: jobProof(key, here, reason) }, here)
          await (reason === 'telegram' && key === 'venue.telegram' ? writes : refuses)(attempt)
        }
      })

      it('writes with the proof of this venue', async () => {
        const here = await venue()
        await writes(() => run(write, { can: proof(key, here) }, here))
        if (name === 'patchPayFirstSettingsIn') return
        // And with it beside another: the order says nothing.
        const there = await venue()
        const given = { can: proof('venue.see', there), more: [proof(key, there)] }
        await writes(() => run(write, given, there))
      })
    })

    it('a change of two settings asks for the permission of each', async () => {
      const here = await venue()
      const both = ordering({ passMinutes: 45, serviceHours: FRIDAYS })
      const [rules, hours] = [proof('venue.order_rules', here), proof('venue.hours', here)]
      await refuses(() => run(both, { can: rules }, here))
      await refuses(() => run(both, { can: hours }, here))
      await writes(() => run(both, { can: rules, more: [hours] }, here))
    })

    it('linking a Telegram group opens that one setting and nothing beside it', async () => {
      const here = await venue()
      const can = jobProof('venue.telegram', here, 'telegram')
      const beside: readonly Partial<OrderingSettings>[] = [
        { alertRecipientUserIds: [] },
        { passMinutes: 45 },
        { closedDayHours: {} },
      ]
      for (const patch of beside) {
        const write = ordering({ telegramChatId: GROUP, ...patch })
        await refuses(() => run(write, { can }, here))
        // A person's proof beside it changes nothing: the job is still the one writing.
        const more = ORDERING_KEYS.map((key) => proof(key, here))
        await refuses(() => run(write, { can, more }, here))
      }
      // It reads what is set before it writes.
      await expect(run(ordering({}), { can }, here)).resolves.toMatchObject({ changed: [] })
      await writes(() => run(ordering({ telegramChatId: GROUP }), { can }, here))
    })

    it('a change of nothing still shows one of the writer’s own permissions', async () => {
      const here = await venue()
      await refuses(() => run(ordering({}), { can: proof('venue.see', here) }, here))
      await refuses(() => run(ordering({}), { can: proof('venue.hours', other) }, here))
      await expect(
        run(ordering({}), { can: proof('venue.hours', here) }, here),
      ).resolves.toBeDefined()
    })

    describe('dropAlertRecipientIn', () => {
      const drop = (can: unknown, venueId: string) =>
        withTenantWrite(world.app, world.tenantId, (tx) =>
          dropAlertRecipientIn(tx, can as Can<'people.remove'>, venueId, LEAVER),
        )

      it('refuses the proof of anything else, or of another organisation', async () => {
        const here = await venue()
        await refuses(() => drop(proof('venue.alerts', here), here))
        await refuses(() => drop(proof('people.remove', here, anotherTenantId), here))
        await refuses(() => drop({ ...proof('people.remove', here) }, here))
      })

      it('takes somebody who left off the alerts of every venue of the organisation', async () => {
        const [here, second] = [await venue(), await venue()]
        const can = proof('people.remove', here)
        await writes(() => drop(can, here))
        await writes(() => drop(can, second))
      })
    })

    describe('setOrderingSettings', () => {
      const write = (by: Authority<'edit'>, venueId: string) =>
        setOrderingSettings(world.app, by, {
          venueId,
          settings: { ...DEFAULT_ORDERING_SETTINGS, passMinutes: 45 },
        })
      const at = (actor: ServiceActor, venueId: string, signedInAt = new Date()) =>
        placeAuthority({ tenantId: world.tenantId, venueId, actor, signedInAt })
      const held = (keys: readonly VenueKey[]) =>
        keys.flatMap((key) => [key, ...(PERMISSION_LIST[key].needs ?? [])])

      it.each(ORDERING_KEYS)(
        'refuses somebody without %s, whatever else they may do',
        async (key) => {
          const here = await venue()
          const allBut = PERMISSION_KEYS.filter(
            (one) => one !== key && PERMISSION_LIST[one].place !== 'restro',
          )
          const others = await personWith(world, { [EVERYWHERE]: allBut })
          await refuses(() => write(at(others, here), here))
        },
      )

      it('refuses another venue, an old sign-in and each of Restro’s own jobs', async () => {
        const here = await venue()
        const holder = await personWith(world, { [EVERYWHERE]: held(ORDERING_KEYS) })
        await refuses(() => write(at(holder, other), here))
        await refuses(() => write(at(holder, here, LONG_AGO), here))
        const theirs = await personWith(world, { [other]: held(ORDERING_KEYS) })
        await refuses(() => write(at(theirs, here), here))
        for (const reason of JOBS) {
          const job = systemAuthority({ tenantId: world.tenantId, reason }) as Authority<'edit'>
          await refuses(() => write(job, here))
        }
        // Another organisation's authority does not even find the venue.
        await expect(write(seedAuthority(anotherTenantId), here)).rejects.toMatchObject({
          code: 'venue_not_found',
        })
      })

      it('writes for somebody who has them all here', async () => {
        const here = await venue()
        const holder = await personWith(world, { [here]: held(ORDERING_KEYS) })
        await writes(() => write(at(holder, here), here))
      })
    })
  },
)
