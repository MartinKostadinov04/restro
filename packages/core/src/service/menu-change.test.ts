// A menu that changed a lot (D191, #922) on a real Postgres, as the restro_app role: every big
// change adopted tells people with its own alert, counts only. A read always raises; the automatic
// publish of a change a read announced adds none, and one no read announced raises; a retried job
// adds none. Only the worker may send it. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase } from '../apply/test-database'
import { prepareMenu } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { applyService } from './apply-service'
import type { ServiceContext } from './context'

describe.skipIf(!hasDatabase)('a menu that changed a lot (as the restro_app role)', () => {
  let world: ServiceWorld
  let menuId = ''
  let version = 0

  // Midday in Sofia: the service day that ends at 07:00 the next morning.
  const noon = (day: string) => new Date(`${day}T10:00:00.000Z`)
  const worker = (now: Date, jobId = `jb-${randomUUID()}`): ServiceContext => ({
    tenantId: world.tenantId,
    venueId: world.venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId,
    now,
  })
  const raise = async (
    raisedBy: 'read' | 'publish',
    options: { hidden?: number; jobId?: string; day?: string } = {},
  ) =>
    (
      await applyService(
        world.app,
        {
          type: 'menu.changed_a_lot',
          hidden: options.hidden ?? 8,
          added: 2,
          integrationId: 'in_testbar',
          raisedBy,
          menuId: raisedBy === 'publish' ? menuId : null,
        },
        worker(noon(options.day ?? '2026-12-05'), options.jobId),
      )
    ).result
  /** A published snapshot of the menu, as a publish leaves it (the files are not this test's). */
  const published = async () => {
    version += 1
    await world.owner.query(
      `insert into restro.snapshots
         (id, tenant_id, menu_id, venue_id, version, hash, body, status, reason, actor, published_at)
       values ($1, $2, $3, $4, $5, $6, '{}', 'published', 'auto_sync', 'system', now())`,
      [
        `sn_${randomUUID().replaceAll('-', '')}`,
        world.tenantId,
        menuId,
        world.venueId,
        version,
        'a'.repeat(64),
      ],
    )
  }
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
    menuId = (await prepareMenu(world.app, world.tenantId, world.venueId)).id
  })
  afterAll(async () => {
    await world?.close()
  })
  beforeEach(async () => {
    await world.owner.query('delete from restro.alerts where venue_id = $1', [world.venueId])
    await world.owner.query('delete from restro.snapshots where venue_id = $1', [world.venueId])
    version = 0
  })

  it('raises an alert for the venue with the counts and the instance, nothing else', async () => {
    expect(await raise('read')).toMatchObject({ status: 'accepted', details: { raised: 1 } })
    expect(await openAlerts()).toEqual([
      {
        audience: 'venue',
        permission: 'alerts.answer',
        subject_id: world.venueId,
        details: { hidden: 8, added: 2, raisedBy: 'read', integrationId: 'in_testbar' },
      },
    ])
  })

  it('a read raises, its publish adds none, and a second big read the same night raises again', async () => {
    await published()
    expect(await raise('read')).toMatchObject({ details: { raised: 1 } })
    await published()
    expect(await raise('publish')).toMatchObject({ details: { raised: 0 } })
    // The first alert is still open: the second change is told all the same, with its own counts.
    expect(await raise('read', { hidden: 12 })).toMatchObject({ details: { raised: 1 } })
    await published()
    expect(await raise('publish', { hidden: 12 })).toMatchObject({ details: { raised: 0 } })
    expect((await openAlerts()).map((alert) => alert.details.hidden)).toEqual([8, 12])
  })

  it('a publish no read announced raises its own, and the next one again', async () => {
    await published()
    expect(await raise('read')).toMatchObject({ details: { raised: 1 } })
    await published()
    await published()
    // The read's alert is older than the previous snapshot: this change is the publish's own.
    expect(await raise('publish', { hidden: 5 })).toMatchObject({ details: { raised: 1 } })
    await published()
    expect(await raise('publish', { hidden: 6 })).toMatchObject({ details: { raised: 1 } })
    expect(await openAlerts()).toHaveLength(3)
  })

  it('a first publish after a read on a venue never published is the same change', async () => {
    expect(await raise('read')).toMatchObject({ details: { raised: 1 } })
    await published()
    expect(await raise('publish')).toMatchObject({ details: { raised: 0 } })
  })

  it('raises across the 07:00 day line and after Done the same way, and a retried job adds none', async () => {
    const jobId = `jb-${randomUUID()}`
    expect(await raise('read', { jobId })).toMatchObject({ details: { raised: 1 } })
    expect(await raise('read', { jobId })).toMatchObject({ details: { raised: 0 } })
    await world.owner.query(
      `update restro.alerts set done_at = now() where venue_id = $1 and kind = 'menu_changed_a_lot'`,
      [world.venueId],
    )
    expect(await raise('read')).toMatchObject({ details: { raised: 1 } })
    expect(await raise('read', { day: '2026-12-06' })).toMatchObject({ details: { raised: 1 } })
    expect(await openAlerts()).toHaveLength(2)
  })

  it('refuses a publish that names no menu, and a read that names one', async () => {
    const send = (raisedBy: 'read' | 'publish', menu: string | null) =>
      applyService(
        world.app,
        {
          type: 'menu.changed_a_lot',
          hidden: 8,
          added: 2,
          integrationId: null,
          raisedBy,
          menuId: menu,
        },
        worker(noon('2026-12-05')),
      )
    expect((await send('publish', null)).result.status).toBe('refused')
    expect((await send('read', menuId)).result.status).toBe('refused')
  })

  it("is the worker's alone", async () => {
    const { result } = await applyService(
      world.app,
      {
        type: 'menu.changed_a_lot',
        hidden: 8,
        added: 2,
        integrationId: null,
        raisedBy: 'read',
        menuId: null,
      },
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
