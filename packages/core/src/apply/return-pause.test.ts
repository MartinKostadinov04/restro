// Going back to an earlier version pauses automatic publishing in the same transaction (T76): the
// two are saved together or not at all, so no venue serves an older version that the next sync
// would publish over. Against Postgres as restro_app.

import { createPool, type DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { seedAuthority } from '../access/seed-authority'
import type { ChangeSet } from '../change-set'
import { newId } from '../ids'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { publishMenu, rollbackTo } from './publish'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'
import { archiveVenue } from './venue-lifecycle'
import { setVenueAutoPublishPaused, setVenuePublishRules } from './venue-publish-rules'

describe.skipIf(!hasDatabase)('going back to an earlier version', () => {
  const tenant = newId('tn')
  const by = seedAuthority(tenant)
  let app: DbPool
  let owner: pg.Pool
  let bid = 0
  let venueId: string
  let menuId: string
  let first: string
  let second: string

  async function priced(itemId: string, amount: number, more: unknown[] = []): Promise<void> {
    const set = (fieldKey: string, value: unknown) => ({
      ...{ op: 'setField', node: { id: itemId }, layer: 'manual', scope: 'master' },
      ...{ fieldKey, value },
    })
    const result = await apply(
      app,
      tenant,
      {
        ...{ id: newId('cs'), source: 'manual', jobId: newId('jb'), actor: 'user:us_test' },
        observedAt: new Date().toISOString(),
        ops: [
          ...more,
          set('name', { bg_BG: 'Негрони' }),
          set('price', { amount_minor: amount, currency: 'EUR' }),
          set('allergens', []),
        ],
      } as ChangeSet,
      by,
    )
    expect(result.rejected).toEqual([])
  }

  const publish = async () => {
    const proof = seedAuthority(tenant, 'publish')
    const input = { menuId, venueId, reason: 'manual', actor: 'user:us_test' } as const
    return (await publishMenu(app, proof, input)).snapshot.id
  }
  const goBack = (snapshotId: string, authority = by) =>
    rollbackTo(app, authority, { menuId, venueId, snapshotId, actor: 'user:us_test' })

  /** The venue on a till of its own, whose old settings may say that publishing is paused. */
  async function onATill(config: object = {}): Promise<void> {
    const integrationId = newId('in')
    bid += 1
    await owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host, config)
       values ($1, $2, 'barsy', $3, $4)`,
      [integrationId, tenant, `return-${bid}.test`, JSON.stringify(config)],
    )
    await owner.query(
      `insert into restro.barsy_venues (tenant_id, integration_id, bid, name, venue_id)
       values ($1, $2, $3, 'Bar', $4)`,
      [tenant, integrationId, bid, venueId],
    )
  }

  /** What a guest is served, how many versions there are, and the venue's publishing settings. */
  async function saved() {
    const { rows } = await owner.query<{ current: string; versions: number; publish: unknown }>(
      `select p.current_snapshot_id as current, v.settings -> 'publish' as publish,
              (select count(*)::int from restro.snapshots s where s.venue_id = v.id) as versions
         from restro.venues v join restro.publish_pointers p on p.venue_id = v.id
        where v.id = $1`,
      [venueId],
    )
    return rows[0]
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-return-pause-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Return test club' })
  })

  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant])
    await owner?.end()
    await app?.end()
  })

  beforeEach(async () => {
    venueId = (await prepareVenue(app, tenant, { name: 'Bar', slug: testSlug('return') })).id
    menuId = (await prepareMenu(app, tenant, venueId)).id
    const [section, item] = [newId('nd'), newId('nd')]
    const node = { op: 'createNode', status: 'active' } as const
    await priced(item, 500, [
      { ...node, id: section, nodeType: 'section', parent: { id: menuId }, sortKey: 'end' },
      { ...node, id: item, nodeType: 'item', parent: null },
      {
        ...{ op: 'setField', node: { id: section }, layer: 'manual', scope: 'master' },
        ...{ fieldKey: 'title', value: { bg_BG: 'Коктейли' } },
      },
      { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
    ])
    first = await publish()
    await priced(item, 600)
    second = await publish()
  })

  it('saves the version and the pause, and keeps the venue’s own rule', async () => {
    await onATill()
    await setVenuePublishRules(app, by, { venueId, rules: { after_sync: 'manual' } })
    expect(await goBack(first)).toMatchObject({ status: 'rolled_back' })
    expect(await saved()).toEqual({
      ...{ current: first, versions: 3 },
      publish: { after_sync: 'manual', auto_paused: true },
    })
  })

  it('moves nothing when the pause cannot be saved', async () => {
    await onATill()
    const before = await saved()
    // The pause's own statement fails on its way to the database, as on a lost connection. (A
    // trigger would lock `venues` for every test file that runs beside this one.)
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown
    let refused = 0
    const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const text = (args[0] as { text?: string } | undefined)?.text ?? ''
      if (!/^update "restro"\."venues"/.test(text)) return query.apply(this, args)
      refused += 1
      return Promise.reject(new Error('the pause cannot be saved'))
    } as never)
    try {
      await expect(goBack(first)).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
    expect(refused).toBe(1)
    expect(await saved()).toEqual(before)
    expect(await goBack(first)).toMatchObject({ status: 'rolled_back' })
  })

  it('pauses nothing when the return is refused, or there is nothing to return to', async () => {
    await onATill()
    const before = await saved()
    expect(before).toMatchObject({ current: second, publish: null })
    await expect(goBack(newId('sn'))).rejects.toMatchObject({ code: 'not_restorable' })
    const elsewhere = seedAuthority(newId('tn'))
    await expect(goBack(first, elsewhere)).rejects.toThrow()
    expect(await goBack(second)).toMatchObject({ status: 'unchanged' })
    expect(await saved()).toEqual(before)
  })

  it('pauses nothing at a venue with no till', async () => {
    expect(await goBack(first)).toMatchObject({ status: 'rolled_back' })
    expect(await saved()).toEqual({ current: first, versions: 3, publish: null })
  })

  it('leaves a pause from before the venue had its own where it is', async () => {
    await onATill({ publish: { auto_paused: true } })
    expect(await goBack(first)).toMatchObject({ status: 'rolled_back' })
    expect(await saved()).toMatchObject({ current: first, publish: null })
  })

  it('pauses again after somebody resumed', async () => {
    await onATill({ publish: { auto_paused: true } })
    await setVenueAutoPublishPaused(app, by, venueId, false)
    await goBack(first)
    expect(await saved()).toMatchObject({ current: first, publish: { auto_paused: true } })
  })

  it('refuses a deleted venue and leaves its pause as it was', async () => {
    await onATill()
    await archiveVenue(app, by, venueId, { openCardPayment: () => Promise.resolve(null) })
    const before = await saved()
    await expect(goBack(first)).rejects.toMatchObject({ code: 'venue_archived' })
    expect(await saved()).toEqual(before)
  })
})
