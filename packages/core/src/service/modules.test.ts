// The service engine and a venue's modules (D155, #461): every command classified by
// `COMMAND_MODULES`, and `module_off` for a staff command of a module the venue switched off,
// while the worker finishes what was started. Postgres as restro_app; skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import type { VenueModules } from '../modules'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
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

  it('lets the worker finish what was started, whatever the switch', async () => {
    await switchTo({ ...ALL_ON, ordering: false })
    const { result } = await applyService(world.app, { type: 'sweep' }, worker())
    expect(result.status).toBe('accepted')
    await switchTo(ALL_ON)
  })
})
