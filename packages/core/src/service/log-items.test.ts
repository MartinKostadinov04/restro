// The items a Log line names (#514), on a real Postgres as the restro_app role: a sold-out mark and
// an out-of-stock alert name their items by the public name the guest menu shows now (a rename
// reads by its new name), one tap of several items is one line naming them all in order, and an
// item no published menu holds any more is a null, never its id. Skipped without a database.

import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { apply } from '../apply/apply'
import { publishMenu } from '../apply/publish'
import { hasDatabase } from '../apply/test-database'
import type { ChangeSet } from '../change-set'
import { newId } from '../ids'
import { prepareMenu } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import { applyService, readLog, type ServiceCommand } from './index'

describe.skipIf(!hasDatabase)('the items a Log line names (as the restro_app role)', () => {
  let world: ServiceWorld
  let ownerUserId: string
  let menuId: string
  const MOJITO = newId('nd')
  const GIN = newId('nd')
  /** An item no menu of the venue holds: put in the bin, or never published. */
  const GONE = newId('nd')

  const changeSet = (ops: unknown[]): ChangeSet =>
    ({
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: `user:${ownerUserId}`,
      observedAt: new Date().toISOString(),
      ops,
    }) as unknown as ChangeSet
  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const publish = () =>
    publishMenu(world.app, seedAuthority(world.tenantId, 'publish'), {
      menuId,
      venueId: world.venueId,
      reason: 'manual',
      actor: `user:${ownerUserId}`,
    })

  const owner = (): ServiceActor => ({ kind: 'user', userId: ownerUserId, sessionId: 's-1' })
  const mark = async (itemIds: readonly string[], via: 'tonight' | 'studio') => {
    const { result } = await applyService(
      world.app,
      { type: 'sold_out.mark', itemIds: [...itemIds], soldOut: true } as ServiceCommand,
      {
        tenantId: world.tenantId,
        venueId: world.venueId,
        origin: 'staff',
        actor: owner(),
        via,
        jobId: `log-items-${randomUUID()}`,
      } as ServiceContext,
    )
    expect(result).toMatchObject({ status: 'accepted' })
  }
  const logLines = async () => {
    const read = await readLog(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: owner(),
    })
    if (!read.ok) throw new Error(read.code)
    return read.page.rows
  }

  beforeAll(async () => {
    world = await openServiceWorld('log-items')
    ownerUserId = await world.addUser('owner')
    menuId = (await prepareMenu(world.app, world.tenantId, world.venueId)).id
    const section = newId('nd')
    const made = await apply(
      world.app,
      world.tenantId,
      changeSet([
        {
          op: 'createNode',
          id: section,
          nodeType: 'section',
          parent: { id: menuId },
          status: 'active',
          sortKey: 'end',
        },
        manual(section, 'title', { bg_BG: 'Коктейли', en_US: 'Cocktails' }),
        ...(
          [
            [MOJITO, 'Мохито', 'Mojito'],
            [GIN, 'Джин тоник', 'Gin tonic'],
          ] as const
        ).flatMap(([id, bg, en]) => [
          { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
          manual(id, 'name', { bg_BG: bg, en_US: en }),
          manual(id, 'price', { amount_minor: 900, currency: 'EUR' }),
          manual(id, 'allergens', []),
          { op: 'setPlacement', item: { id }, section: { id: section }, sortKey: 'end' },
        ]),
      ]),
      seedAuthority(world.tenantId),
    )
    expect(made.rejected).toEqual([])
    await publish()
  })

  afterAll(async () => {
    await world?.close()
  })

  it("names a mark's item by the guest menu's public name, in every language it has", async () => {
    await mark([MOJITO], 'tonight')
    const [line] = await logLines()
    expect(line).toMatchObject({
      kind: 'sold_out.marked',
      via: 'tonight',
      items: [{ name: { bg_BG: 'Мохито', en_US: 'Mojito' }, defaultLocale: 'bg_BG' }],
    })
  })

  it('names every item of one tap on its one line, and an item no menu holds as null', async () => {
    await mark([GIN, MOJITO, GONE], 'studio')
    const lines = await logLines()
    expect(lines.filter((line) => line.kind === 'sold_out.marked')).toHaveLength(2)
    const [line] = lines
    expect(line?.via).toBe('studio')
    // In the order of the tap.
    expect(line?.items).toEqual([
      { name: { bg_BG: 'Джин тоник', en_US: 'Gin tonic' }, defaultLocale: 'bg_BG' },
      { name: { bg_BG: 'Мохито', en_US: 'Mojito' }, defaultLocale: 'bg_BG' },
      null,
    ])
    expect(JSON.stringify(lines)).not.toContain('nd_')
  })

  it('reads a renamed item by its current name once it is published', async () => {
    const renamed = await apply(
      world.app,
      world.tenantId,
      changeSet([manual(MOJITO, 'name', { bg_BG: 'Мохито XL', en_US: 'Mojito XL' })]),
      seedAuthority(world.tenantId),
    )
    expect(renamed.rejected).toEqual([])
    await publish()
    const oldest = (await logLines()).filter((line) => line.kind === 'sold_out.marked').at(-1)
    expect(oldest?.items).toEqual([
      { name: { bg_BG: 'Мохито XL', en_US: 'Mojito XL' }, defaultLocale: 'bg_BG' },
    ])
  })

  it("names an out-of-stock alert's item the same way, and a gone one as null", async () => {
    const today = await world.owner.query<{ day: string }>(
      `select service_date::text as day from restro.log_entries where venue_id = $1 limit 1`,
      [world.venueId],
    )
    for (const itemId of [GIN, GONE]) {
      // As `notice.record` writes it (`stock.ts`): the alert's id and its item.
      await world.owner.query(
        `insert into restro.log_entries
           (tenant_id, venue_id, service_date, kind, reason, details, retention, source, actor, job_id)
         values ($1, $2, $3, 'alert.raised', 'item_out_of_stock', $4::jsonb, 'night', 'worker',
                 'system', $5)`,
        [
          world.tenantId,
          world.venueId,
          today.rows[0]?.day,
          JSON.stringify({ alertId: newId('al'), itemId }),
          `log-items-${randomUUID()}`,
        ],
      )
    }
    const alerts = (await logLines()).filter((line) => line.kind === 'alert.raised')
    expect(alerts.map((line) => line.items)).toEqual([
      [null],
      [{ name: { bg_BG: 'Джин тоник', en_US: 'Gin tonic' }, defaultLocale: 'bg_BG' }],
    ])
  })

  it('names no items on a line of any other kind', async () => {
    const others = (await logLines()).filter(
      (line) => !line.kind.startsWith('sold_out.') && !line.kind.startsWith('alert.'),
    )
    expect(others.every((line) => line.items.length === 0)).toBe(true)
  })

  it('names nothing from a menu in the bin, though its publish pointer stays', async () => {
    // Last: it puts the venue's one menu in the bin, as binning a menu does.
    await world.owner.query(`update restro.menus set deleted_at = now() where id = $1`, [menuId])
    const marks = (await logLines()).filter((line) => line.kind === 'sold_out.marked')
    expect(marks.length).toBeGreaterThan(0)
    expect(marks.every((line) => line.items.every((item) => item === null))).toBe(true)
  })
})
