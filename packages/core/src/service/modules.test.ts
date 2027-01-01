// The service engine and a venue's modules (D155, #461): every command classified by
// `COMMAND_MODULES`, and `module_off` for a staff command of a module the venue switched off,
// while the worker finishes what was started. Postgres as restro_app; skipped without a database.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hasDatabase } from '../apply/test-database'
import type { VenueModules } from '../modules'
import { prepareModules, prepareOpenedModules } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { DEFAULT_GUEST_FEATURES } from '../theme'
import { COMMAND_MODULES } from './command-modules'
import { SERVICE_COMMANDS } from './commands'
import type { ServiceContext } from './context'
import { applyService } from './index'

const ALL_ON: VenueModules = { ordering: true, reservations: true, song_requests: false }

describe('the command map (no database needed)', () => {
  it('names every service command, and only those', () => {
    expect(Object.keys(COMMAND_MODULES).sort()).toEqual(Object.keys(SERVICE_COMMANDS).sort())
  })

  it('never refuses the money already moving', () => {
    for (const [type, module] of Object.entries(COMMAND_MODULES)) {
      if (/^(payment|prepayment)\./.test(type)) expect(module, type).toBeNull()
    }
    for (const type of ['pay.returned', 'pay.cancel', 'share.withdraw', 'share.cancel'] as const) {
      expect(COMMAND_MODULES[type], type).toBeNull()
    }
  })
})

describe.skipIf(!hasDatabase)('the service engine and an off module', () => {
  let world: ServiceWorld
  let ownerId: string

  const staff = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'staff',
    actor: { kind: 'user', userId: ownerId, sessionId: `sess-${randomUUID()}` },
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const worker = (): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `jb-${randomUUID()}`,
  })
  const switchTo = (modules: VenueModules) =>
    world.owner.query(
      `update restro.venues set settings = settings || jsonb_build_object('modules', $2::jsonb) where id = $1`,
      [world.venueId, JSON.stringify(modules)],
    )

  beforeAll(async () => {
    world = await openServiceWorld('modules')
    await world.openAroundTheClock()
    ownerId = await world.addUser('owner')
  })
  afterAll(async () => {
    await world?.close()
  })

  it("refuses a staff command of an off module, and runs it again once it's on", async () => {
    await switchTo({ ...ALL_ON, ordering: false })
    const open = { type: 'table.open', tableId: world.tables[0] }
    const { result } = await applyService(world.app, open, staff())
    expect(result).toMatchObject({ status: 'refused', code: 'module_off' })

    await switchTo(ALL_ON)
    const again = await applyService(world.app, open, staff())
    expect(again.result.status).toBe('accepted')
  })

  it('keeps the venue hours writable with Ordering off: Reservations reads them too', async () => {
    expect(COMMAND_MODULES['settings.ordering_set']).toBeNull()
    await switchTo({ ...ALL_ON, ordering: false })
    const hours = {
      type: 'settings.ordering_set',
      changes: {
        serviceHours: {
          mon: null,
          tue: null,
          wed: null,
          thu: null,
          fri: null,
          sat: null,
          sun: null,
        },
      },
    }
    const { result } = await applyService(world.app, hours, staff())
    expect(result.status).toBe('accepted')
    await switchTo(ALL_ON)
  })

  it('refuses Ordering off while a table is open or a sent order waits for its answer', async () => {
    await switchTo(ALL_ON)
    // The world offers ordering to guests; the guest features are a refusal of their own.
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{guest_features}', $2::jsonb) where id = $1`,
      [world.venueId, JSON.stringify(DEFAULT_GUEST_FEATURES)],
    )
    const off = (): Promise<VenueModules> =>
      prepareModules(world.app, world.tenantId, {
        venueId: world.venueId,
        modules: { ordering: false },
      })
    // The table the first test opened is closed: this one opens its own.
    await world.owner.query(
      "update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where venue_id = $1 and ended_at is null",
      [world.venueId],
    )
    const tableId = world.tables[1] ?? ''
    const sittingId = await world.openSitting(tableId)
    await expect(off()).rejects.toMatchObject({ code: 'tables_open' })

    // The table is closed, but its sent order still waits for the POS.
    const sent = await world.addSentOrder({
      tableId,
      sittingId,
      actionId: 'act-modules',
      reference: 'MOD1',
    })
    await world.owner.query(
      "update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where id = $1",
      [sittingId],
    )
    await expect(off()).rejects.toMatchObject({ code: 'tables_open' })

    await world.owner.query("update restro.sent_orders set state = 'added' where id = $1", [sent])
    expect(await off()).toMatchObject({ ordering: false })
    await switchTo(ALL_ON)
  })

  it('keeps both of two switches made at once, each of its own module', async () => {
    await switchTo({ ...ALL_ON, ordering: false })
    await prepareOpenedModules(world.app, world.tenantId, {
      venueId: world.venueId,
      opened: { song_requests: true },
    })
    const both = await world.saveTogether([
      () =>
        prepareModules(world.app, world.tenantId, {
          venueId: world.venueId,
          modules: { song_requests: true },
        }),
      () =>
        prepareModules(world.app, world.tenantId, {
          venueId: world.venueId,
          modules: { reservations: false },
        }),
    ])
    expect(both).toHaveLength(2)
    const [row] = (
      await world.owner.query(
        "select settings -> 'modules' as modules from restro.venues where id = $1",
        [world.venueId],
      )
    ).rows
    expect(row.modules).toEqual({ ordering: false, reservations: false, song_requests: true })
    await switchTo(ALL_ON)
  }, 30_000)

  it('keeps both a switch and an access given at once', async () => {
    const access = async () =>
      (
        await world.owner.query(
          "select settings -> 'modules' as modules, settings -> 'modules_opened' as opened from restro.venues where id = $1",
          [world.venueId],
        )
      ).rows[0]
    await switchTo(ALL_ON)
    await world.owner.query(
      "update restro.venues set settings = settings - 'modules_opened' where id = $1",
      [world.venueId],
    )
    await world.saveTogether([
      () =>
        prepareOpenedModules(world.app, world.tenantId, {
          venueId: world.venueId,
          opened: { song_requests: true },
        }),
      () =>
        prepareModules(world.app, world.tenantId, {
          venueId: world.venueId,
          modules: { reservations: false },
        }),
    ])
    expect(await access()).toEqual({
      modules: { ...ALL_ON, reservations: false },
      opened: { ordering: true, reservations: true, song_requests: true },
    })
    await switchTo(ALL_ON)
  }, 30_000)

  it('lets the worker finish what was started, whatever the switch', async () => {
    await switchTo({ ...ALL_ON, ordering: false })
    const { result } = await applyService(world.app, { type: 'sweep' }, worker())
    expect(result.status).toBe('accepted')
    await switchTo(ALL_ON)
  })
})
