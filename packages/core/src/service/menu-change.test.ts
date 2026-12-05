// A menu that changed a lot (D191, #922) on a real Postgres, as the restro_app role: the worker's
// notice raises one alert for the venue with counts only, once per service day until a person
// presses Done (the read and the publish after it are one notice); only the worker may send it.
// Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceContext } from './context'

describe.skipIf(!hasDatabase)('a menu that changed a lot (as the restro_app role)', () => {
  let world: ServiceWorld

  // Midday in Sofia: the service day that ends at 07:00 the next morning.
  const noon = (day: string) => new Date(`${day}T10:00:00.000Z`)
  const worker = (now: Date): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `jb-${randomUUID()}`,
    now,
  })
  const raise = async (now: Date, hidden = 8, added = 2) =>
    (
      await applyService(
        world.app,
        { type: 'menu.changed_a_lot', hidden, added, integrationId: 'in_testbar' },
        worker(now),
      )
    ).result
  const openAlerts = async () =>
    (
      await world.owner.query<{
        audience: string
        permission: string | null
        subject_id: string
        details: Record<string, unknown>
      }>(
        `select audience, permission, subject_id, details
           from restro.alerts where venue_id = $1 and kind = 'menu_changed_a_lot' and done_at is null
          order by raised_at`,
        [world.venueId],
      )
    ).rows

  beforeAll(async () => {
    world = await openServiceWorld('menu-change')
  })
  afterAll(async () => {
    await world?.close()
  })
  beforeEach(async () => {
    await world.owner.query('delete from restro.alerts where venue_id = $1', [world.venueId])
  })

  it('raises one alert for the venue with the counts and the instance, nothing else', async () => {
    expect(await raise(noon('2026-12-05'))).toMatchObject({
      status: 'accepted',
      details: { raised: 1 },
    })
    expect(await openAlerts()).toEqual([
      {
        audience: 'venue',
        permission: 'alerts.answer',
        subject_id: world.venueId,
        details: { hidden: 8, added: 2, integrationId: 'in_testbar' },
      },
    ])
  })

  it('raises nothing more the same service day: the publish after the read is the same notice', async () => {
    await raise(noon('2026-12-05'))
    expect(await raise(noon('2026-12-05'), 9, 0)).toMatchObject({ details: { raised: 0 } })
    expect(await openAlerts()).toHaveLength(1)
  })

  it('raises again once a person pressed Done, and on another service day', async () => {
    await raise(noon('2026-12-05'))
    await world.owner.query(
      `update restro.alerts set done_at = now() where venue_id = $1 and kind = 'menu_changed_a_lot'`,
      [world.venueId],
    )
    expect(await raise(noon('2026-12-05'))).toMatchObject({ details: { raised: 1 } })
    expect(await raise(noon('2026-12-06'))).toMatchObject({ details: { raised: 1 } })
    expect(await openAlerts()).toHaveLength(2)
  })

  it("is the worker's alone", async () => {
    const { result } = await applyService(
      world.app,
      { type: 'menu.changed_a_lot', hidden: 8, added: 2, integrationId: null },
      {
        ...worker(noon('2026-12-05')),
        origin: 'guest',
        actor: { kind: 'guest' },
        tableCodeHash: 'a'.repeat(64),
      },
    )
    expect(result.status).toBe('refused')
  })
})
