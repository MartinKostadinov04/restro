// Confirming a translation flagged for review (#828, D24) against Postgres as the restro_app role:
// a setField with `confirmLocale` writes our stored translation again, so the resolver no longer
// flags it, without changing its text, the till's text or any other row; it is refused when the
// translation is not flagged, the value sent is not the stored one, or the layer is not ours.

import { createPool, type DbPool, events, fieldValues, withTenant } from '@restro/db'
import { withTenantWrite } from '@restro/db/write'
import { and, asc, eq, sql } from 'drizzle-orm'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { seedAuthority } from '../access/seed-authority'

import { type ChangeSet, ChangeSetSchema } from '../change-set'
import { sha256Hex } from '../hash'
import { type NodeId, newId } from '../ids'
import { resolve } from '../resolve'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import { prepareMenu, prepareTenant, prepareVenue } from '../testing/prepare-venue'
import { apply } from './apply'
import { loadItemDocument } from './load-item-document'
import type { ProvisionedMenu } from './provision'
import { appDatabaseUrl, cleanUp, hasDatabase, openOwnerPool, testSlug } from './test-database'

describe('the confirmLocale key of a field write (no database needed)', () => {
  const write = {
    op: 'setField',
    node: { id: newId('nd') },
    fieldKey: 'name',
    layer: 'manual',
    scope: 'master',
    value: { en_US: 'Negroni' },
  }
  const changeSet = (op: unknown) => ({
    id: newId('cs'),
    source: 'manual',
    jobId: newId('jb'),
    actor: 'user:us_test',
    observedAt: new Date().toISOString(),
    ops: [op],
  })

  it('takes one of our locales', () => {
    const parsed = ChangeSetSchema.safeParse(changeSet({ ...write, confirmLocale: 'en_US' }))
    expect(parsed.success).toBe(true)
  })

  it('refuses a locale we do not have', () => {
    const parsed = ChangeSetSchema.safeParse(changeSet({ ...write, confirmLocale: 'xx_XX' }))
    expect(parsed.success).toBe(false)
  })
})

describe.skipIf(!hasDatabase)('confirming a translation (as the restro_app role)', () => {
  const tenant = newId('tn')
  const integration = newId('in')
  const records = new Map<string, string>()
  let app: DbPool
  let owner: pg.Pool
  let venueId: string
  let menu: ProvisionedMenu

  const manager = 'user:us_manager'
  const hour = 60 * 60 * 1000
  const start = Date.now() - 10 * hour
  const at = (hours: number) => new Date(start + hours * hour).toISOString()

  function changeSet(source: string, ops: unknown[], observedAt: string): ChangeSet {
    return {
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor: source === 'manual' ? manager : `integration:${integration}`,
      observedAt,
      ops,
    } as ChangeSet
  }
  const tillName = (externalId: string, value: unknown) => ({
    op: 'setField',
    node: { link: { integration, externalType: 'article', externalId } },
    fieldKey: 'name',
    layer: 'till',
    scope: 'master',
    value,
    sourceRecordId: records.get(externalId),
    mappingVersion: 1,
  })
  const ourName = (id: string, value: unknown, extra: Record<string, unknown> = {}) => ({
    op: 'setField',
    node: { id },
    fieldKey: 'name',
    layer: 'manual',
    scope: 'master',
    value,
    ...extra,
  })
  const ours = { en_US: 'Negroni', de_DE: 'Negroni (DE)' }

  async function applyOk(source: string, ops: unknown[], observedAt: string) {
    const result = await apply(
      app,
      tenant,
      changeSet(source, ops, observedAt),
      seedAuthority(tenant),
    )
    expect(result.rejected).toEqual([])
    return result
  }
  const confirm = (id: string, value: unknown, locale = 'en_US') =>
    apply(
      app,
      tenant,
      changeSet(
        'manual',
        [ourName(id, value, { confirmLocale: locale })],
        new Date().toISOString(),
      ),
      seedAuthority(tenant),
    )
  const nameRows = (id: string) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(fieldValues)
        .where(and(eq(fieldValues.nodeId, id), eq(fieldValues.fieldKey, 'name'))),
    )
  const nameEvents = (id: string) =>
    withTenant(app, tenant, (tx) =>
      tx
        .select()
        .from(events)
        .where(and(eq(events.nodeId, id), eq(events.fieldKey, 'name')))
        .orderBy(asc(events.seq)),
    )
  async function reviewLocales(id: string) {
    const doc = await loadItemDocument(app, tenant, menu.id, id)
    const resolved = resolve(VENUE_MENU_TEMPLATE, doc, {
      venueScope: `venue:${venueId}`,
      locales: ['bg_BG', 'en_US', 'de_DE'],
      now: new Date().toISOString(),
    })
    return (resolved.items[id as NodeId]?.issues ?? [])
      .filter((issue) => issue.code === 'translation_review' && issue.fieldKey === 'name')
      .map((issue) => issue.locale)
      .sort()
  }

  /** An item linked to the till, our translations written after its first read of the name. */
  async function linkedItem(tillChanged: boolean): Promise<{ id: string; external: string }> {
    const id = newId('nd')
    const external = `ext-${id}`
    const record = newId('sr')
    records.set(external, record)
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.source_records
          (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw,
           payload)
        values (${record}, ${tenant}, ${integration}, 'article', ${external}, 'master',
                ${sha256Hex(record)}, '{}', '{}'::jsonb)`),
    )
    await applyOk(
      `till:${integration}`,
      [
        { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
        {
          op: 'linkSource',
          node: { id },
          link: { integration, externalType: 'article', externalId: external },
        },
        tillName(external, { bg_BG: 'Негрони' }),
      ],
      at(0),
    )
    await applyOk('manual', [ourName(id, ours)], at(1))
    if (tillChanged) {
      await applyOk(`till:${integration}`, [tillName(external, { bg_BG: 'Негрони 2' })], at(2))
    }
    return { id, external }
  }

  beforeAll(async () => {
    owner = openOwnerPool()
    app = createPool(appDatabaseUrl(), { applicationName: 'restro-core-confirm-translation-tests' })
    await prepareTenant(app, { tenantId: tenant, name: 'Confirm translation test club' })
    venueId = (
      await prepareVenue(app, tenant, {
        name: 'Main',
        slug: testSlug('main'),
        defaultLocale: 'bg_BG',
        enabledLocales: ['bg_BG', 'en_US', 'de_DE'],
      })
    ).id
    menu = await prepareMenu(app, tenant, venueId)
    await withTenantWrite(app, tenant, (tx) =>
      tx.execute(sql`
        insert into restro.integrations (id, tenant_id, kind, host)
        values (${integration}, ${tenant}, 'barsy', 'demo.example')`),
    )
  })

  afterAll(async () => {
    if (owner) await cleanUp(owner, [tenant])
    await owner?.end()
    await app?.end()
  })

  it('clears the flag and keeps every text as it was', async () => {
    const { id } = await linkedItem(true)
    expect(await reviewLocales(id)).toEqual(['de_DE', 'en_US'])
    const before = await nameRows(id)
    const till = before.find((row) => row.layer === 'till')

    const result = await confirm(id, ours)
    expect(result.rejected).toEqual([])
    expect(result.applied).toBe(1)

    // The flag is gone: this goes red if the op stops clearing it.
    expect(await reviewLocales(id)).toEqual([])
    const after = await nameRows(id)
    const manual = after.find((row) => row.layer === 'manual')
    // Our text is unchanged in every locale, the confirmed one and the other alike.
    expect(manual?.value).toEqual(ours)
    expect(manual).toMatchObject({ source: 'manual', actor: manager, valid: true })
    expect(manual?.jobId).not.toBe(before.find((row) => row.layer === 'manual')?.jobId)
    // The till's row is not touched.
    expect(after.find((row) => row.layer === 'till')).toEqual(till)
    expect(after).toHaveLength(before.length)

    const last = (await nameEvents(id)).at(-1)
    expect(last).toMatchObject({
      op: 'setField',
      layer: 'manual',
      scope: 'master',
      oldValue: ours,
      newValue: ours,
      source: 'manual',
      actor: manager,
      jobId: manual?.jobId,
    })
  })

  it('refuses a translation that is not flagged, and writes nothing', async () => {
    const { id } = await linkedItem(false)
    expect(await reviewLocales(id)).toEqual([])
    const before = await nameRows(id)
    const eventsBefore = await nameEvents(id)

    const result = await confirm(id, ours)
    expect(result.applied).toBe(0)
    expect(result.rejected).toEqual([expect.objectContaining({ code: 'not_flagged' })])
    expect(await nameRows(id)).toEqual(before)
    expect(await nameEvents(id)).toEqual(eventsBefore)
  })

  it('refuses the same confirmation a second time: nothing is left to clear', async () => {
    const { id } = await linkedItem(true)
    expect((await confirm(id, ours)).rejected).toEqual([])
    const again = await confirm(id, ours)
    expect(again.rejected).toEqual([expect.objectContaining({ code: 'not_flagged' })])
  })

  it('refuses a value that is not the stored translation (never a change of text)', async () => {
    const { id } = await linkedItem(true)
    const before = await nameRows(id)
    const result = await confirm(id, { ...ours, en_US: 'Negroni!' })
    expect(result.rejected).toEqual([expect.objectContaining({ code: 'not_flagged' })])
    expect(await nameRows(id)).toEqual(before)
    expect(await reviewLocales(id)).toEqual(['de_DE', 'en_US'])
  })

  it('refuses a locale the till holds: it is never our translation to confirm', async () => {
    const { id } = await linkedItem(true)
    const result = await confirm(id, ours, 'bg_BG')
    expect(result.rejected).toEqual([expect.objectContaining({ code: 'not_flagged' })])
    expect(await reviewLocales(id)).toEqual(['de_DE', 'en_US'])
  })

  it("refuses a confirmation on the till's layer: only our own translations are confirmed", async () => {
    const { id, external } = await linkedItem(true)
    const before = await nameRows(id)
    const result = await apply(
      app,
      tenant,
      changeSet(
        `till:${integration}`,
        [{ ...tillName(external, { bg_BG: 'Негрони 2' }), confirmLocale: 'bg_BG' }],
        new Date().toISOString(),
      ),
      seedAuthority(tenant),
    )
    expect(result.rejected).toEqual([expect.objectContaining({ code: 'layer_not_allowed' })])
    expect(await nameRows(id)).toEqual(before)
  })
})
