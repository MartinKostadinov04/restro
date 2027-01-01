// The composer's structure actions of brief S6 (D89, D90, D92) against a real Postgres, as the
// restro_app role: deleting, renaming and laying out sections, deleting and renaming items, on a
// venue made by hand and on a venue with a till, and the menu each action names (a venue has
// several; a binned menu or another venue's is refused). The session is the only fake.

import { type ChangeSet, newId } from '@restro/core'
import {
  apply,
  changeVenueLanguages,
  createMenu,
  deleteMenu,
  loadHeldNewItemIds,
  recordLanguageReport,
} from '@restro/core/apply'
import { prepareMenu, prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { roleRows } from '@restro/core/role-rows-testing'
import { seedAuthority } from '@restro/core/seed-authority'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getPool } from '@/server/db'
import {
  hasDatabase,
  openOwnerPool,
  testSlug,
  useTestServerEnvironment,
} from '@/server/test-database'

import {
  createSectionAction,
  deleteItemAction,
  deleteSectionAction,
  renameItemAction,
  renameSectionAction,
  restoreItemAction,
  restoreSectionAction,
  setItemHiddenAction,
  setSectionLayoutAction,
  undoSectionNamesAction,
} from './actions'

const asked = vi.hoisted(() => ({
  tenantId: '',
  role: 'owner',
  // The account an action of the wrapper reads its standing for (its owner's membership row).
  userId: `us_s6-${Math.random().toString(36).slice(2)}`,
}))
const revalidated = vi.hoisted(() => [] as string[])

vi.mock('@/server/session', () => ({
  requireTenant: async () => ({
    user: { id: asked.userId, name: 'Tester', email: 'tester@example.test' },
    sessionId: 'tester-session',
    organizations: [],
    organization: { id: asked.tenantId, name: 'S6 club', slug: 's6-club', role: asked.role },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: (path: string) => revalidated.push(path) }))

interface ValueRow {
  layer: string
  value: unknown
  basis: unknown
}

describe.skipIf(!hasDatabase)('the structure actions of S6 (as the restro_app role)', () => {
  const tenant = newId('tn')
  const integration = newId('in')
  let owner: pg.Pool
  // A venue made by hand, with two menus and a binned one.
  let hand: string
  let menu: string
  let second: string
  let binned: string
  // A venue with a till.
  let till: string
  let tillMenu: string
  let record: string
  const ids = {
    drinks: newId('nd'),
    classics: newId('nd'),
    food: newId('nd'),
    mojito: newId('nd'),
    daiquiri: newId('nd'),
    soup: newId('nd'),
    tillSection: newId('nd'),
    ownSection: newId('nd'),
    tillItem: newId('nd'),
  }

  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const section = (id: string, parent: string, title: string) => [
    {
      op: 'createNode',
      id,
      nodeType: 'section',
      parent: { id: parent },
      status: 'active',
      sortKey: 'end',
    },
    manual(id, 'title', title === '' ? {} : { bg_BG: title }),
  ]
  const item = (id: string, sectionId: string, name: Record<string, string>) => [
    { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
    manual(id, 'name', name),
    { op: 'setPlacement', item: { id }, section: { id: sectionId }, sortKey: 'end' },
  ]
  const change = (source: string, ops: unknown[]) =>
    apply(
      getPool(),
      tenant,
      {
        id: newId('cs'),
        source,
        jobId: newId('jb'),
        actor: source === 'manual' ? 'system' : `integration:${integration}`,
        observedAt: new Date().toISOString(),
        ops,
      } as ChangeSet,
      seedAuthority(tenant),
    ).then((result) => expect(result.rejected).toEqual([]))

  /** The Tester holds that role's rows from now on; 'member' holds no permission. */
  const actAs = async (role: 'owner' | 'admin' | 'member') => {
    asked.role = role
    const rows = roleRows(owner, tenant)
    await rows.leaveEverywhere(asked.userId)
    if (role !== 'member') await rows.holdEverywhere(asked.userId, role)
  }

  const status = async (id: string) =>
    (await owner.query<{ status: string }>('select status from restro.nodes where id = $1', [id]))
      .rows[0]?.status
  const placementsOf = async (id: string) =>
    (
      await owner.query<{ section_id: string }>(
        'select section_id from restro.placements where item_id = $1 order by section_id',
        [id],
      )
    ).rows.map((row) => row.section_id)
  const values = async (id: string, fieldKey: string) =>
    (
      await owner.query<ValueRow>(
        `select layer, value, basis from restro.field_values
           where node_id = $1 and field_key = $2 order by layer`,
        [id, fieldKey],
      )
    ).rows

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    const pool = getPool()
    await prepareTenant(pool, { tenantId: tenant, name: 'S6 club' })
    asked.tenantId = tenant
    // The wrapped action asks the database who the person is, not the session's word.
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'S6 club',
      tenant.toLowerCase().replaceAll('_', '-'),
    ])
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      asked.userId,
      'Tester',
      `${asked.userId}@example.test`,
    ])
    await owner.query(
      'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
      [`mb-${asked.userId}`, tenant, asked.userId, 'member'],
    )
    await roleRows(owner, tenant).holdEverywhere(asked.userId, 'owner')

    hand = (await prepareVenue(pool, tenant, { name: 'By hand', slug: testSlug('hand') })).id
    menu = (await prepareMenu(pool, tenant, hand)).id
    const made = await createMenu(pool, seedAuthority(tenant), { venueId: hand, name: 'Brunch' })
    const toBin = await createMenu(pool, seedAuthority(tenant), { venueId: hand, name: 'Old' })
    if (!made.ok || !toBin.ok) throw new Error('the menus could not be made')
    second = made.menu.id
    binned = toBin.menu.id
    expect(
      (await deleteMenu(pool, seedAuthority(tenant), { venueId: hand, menuId: binned })).ok,
    ).toBe(true)

    await change('manual', [
      ...section(ids.drinks, menu, 'Напитки'),
      ...section(ids.classics, ids.drinks, 'Класика'),
      ...section(ids.food, menu, 'Храна'),
      ...item(ids.mojito, ids.drinks, { bg_BG: 'Мохито', en_US: 'Mojito' }),
      ...item(ids.daiquiri, ids.classics, { bg_BG: 'Дайкири' }),
      // The soup is in Drinks' sub-section and in Food: deleting Drinks leaves it in Food.
      ...item(ids.soup, ids.food, { bg_BG: 'Супа' }),
      { op: 'setPlacement', item: { id: ids.soup }, section: { id: ids.classics }, sortKey: 'end' },
    ])

    // The venue with a till: a barsy venue is mapped to it (D66), its category is a section of
    // the till, and the venue made a section of its own with a till item moved into it.
    till = (await prepareVenue(pool, tenant, { name: 'Till', slug: testSlug('till') })).id
    tillMenu = (await prepareMenu(pool, tenant, till)).id
    await owner.query(
      `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'barsy', $3)`,
      [integration, tenant, 's6.test'],
    )
    await owner.query(
      `insert into restro.barsy_venues (tenant_id, integration_id, bid, name, venue_id)
       values ($1, $2, 1, 'Till venue', $3)`,
      [tenant, integration, till],
    )
    record = newId('sr')
    await owner.query(
      `insert into restro.source_records
         (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
       values ($1, $2, $3, 'category', 'cat-1', 'master', $4, '{}', '{}'::jsonb)`,
      [record, tenant, integration, 'b'.repeat(64)],
    )
    const tillTitle = {
      op: 'setField',
      node: { id: ids.tillSection },
      fieldKey: 'title',
      layer: 'till',
      scope: 'master',
      value: { bg_BG: 'Бира' },
      sourceRecordId: record,
      mappingVersion: 1,
    }
    await change(`till:${integration}`, [
      {
        op: 'createNode',
        id: ids.tillSection,
        nodeType: 'section',
        parent: { id: tillMenu },
        status: 'active',
      },
      {
        op: 'linkSource',
        node: { id: ids.tillSection },
        link: { integration, externalType: 'category', externalId: 'cat-1' },
      },
      tillTitle,
      { op: 'createNode', id: ids.tillItem, nodeType: 'item', parent: null, status: 'active' },
      {
        op: 'linkSource',
        node: { id: ids.tillItem },
        link: { integration, externalType: 'article', externalId: 'art-1' },
      },
      {
        ...tillTitle,
        node: { id: ids.tillItem },
        fieldKey: 'name',
        value: { bg_BG: 'Загорка' },
      },
    ])
    await change('manual', [
      ...section(ids.ownSection, tillMenu, 'Топ'),
      {
        op: 'setPlacement',
        item: { id: ids.tillItem },
        section: { id: ids.ownSection },
        sortKey: 'end',
      },
    ])
  })

  beforeEach(async () => {
    if (asked.role !== 'owner') await actAs('owner')
    revalidated.length = 0
  })

  afterAll(async () => {
    if (owner) {
      await owner.query('delete from restro.auth_member where user_id = $1', [asked.userId])
      await owner.query('delete from restro.auth_organization where id = $1', [tenant])
      for (const table of [
        'barsy_venues',
        'events',
        'field_values',
        'placement_removals',
        'placements',
        'source_links',
        'source_records',
        'integrations',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('update restro.venues set live_menu_id = null where tenant_id = $1', [
        tenant,
      ])
      for (const table of [
        'role_assignments',
        'staff_members',
        'roles',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.auth_user where id = $1', [asked.userId])
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
    await getPool().end()
  })

  describe('the menu each action names', () => {
    it('works on the menu given: a section made in the second menu belongs to it', async () => {
      const id = newId('nd')
      expect(
        await createSectionAction({
          venueId: hand,
          menuId: second,
          id,
          parentId: null,
          title: { bg_BG: 'Закуски' },
          sortKey: 'a0',
        }),
      ).toEqual({ ok: true })
      const parent = await owner.query<{ parent_id: string }>(
        'select parent_id from restro.nodes where id = $1',
        [id],
      )
      expect(parent.rows[0]?.parent_id).toBe(second)
    })

    it('refuses a binned menu and another venue’s menu', async () => {
      for (const menuId of [binned, tillMenu]) {
        expect(
          await setSectionLayoutAction({
            venueId: hand,
            menuId,
            sectionId: ids.drinks,
            layout: 'horizontal',
          }),
          menuId,
        ).toEqual({ ok: false, error: 'not_found' })
      }
    })

    it('refuses a section of another menu of the same venue', async () => {
      expect(
        await setSectionLayoutAction({
          venueId: hand,
          menuId: second,
          sectionId: ids.drinks,
          layout: 'horizontal',
        }),
      ).toEqual({ ok: false, error: 'invalid' })
    })
  })

  describe('the Undo of showing a new item from the till (#1365)', () => {
    it('writes the sync’s own hide again, so the item reads as new and not as hidden by us', async () => {
      const item = { venueId: till, menuId: tillMenu, itemId: ids.tillItem }
      // As the sync leaves a new item that is held: hidden by `HELD_NEW_ACTOR`.
      await change('manual', [manual(ids.tillItem, 'visible', false)])
      expect(await setItemHiddenAction({ ...item, hidden: false })).toEqual({ ok: true })
      expect(await setItemHiddenAction({ ...item, hidden: true, held: true })).toEqual({ ok: true })
      expect([...(await loadHeldNewItemIds(getPool(), tenant))]).toEqual([ids.tillItem])
      // A plain hide is the owner's own.
      expect(await setItemHiddenAction({ ...item, hidden: false })).toEqual({ ok: true })
      expect(await setItemHiddenAction({ ...item, hidden: true })).toEqual({ ok: true })
      expect([...(await loadHeldNewItemIds(getPool(), tenant))]).toEqual([])
      expect(await setItemHiddenAction({ ...item, hidden: false })).toEqual({ ok: true })
    })

    it('records a plain hide where the item was not held before it was shown', async () => {
      const item = { venueId: till, menuId: tillMenu, itemId: ids.tillItem }
      expect(await setItemHiddenAction({ ...item, hidden: true, held: true })).toEqual({ ok: true })
      expect([...(await loadHeldNewItemIds(getPool(), tenant))]).toEqual([])
      expect(await setItemHiddenAction({ ...item, hidden: false })).toEqual({ ok: true })
    })
  })

  describe('an item hidden by its ordering setting (#1370)', () => {
    const stored = async (fieldKey: string) =>
      (await values(ids.mojito, fieldKey)).map((row) => [row.layer, row.value])

    it('shows with one change that clears the setting; Undo writes back just what was there', async () => {
      const target = { venueId: hand, menuId: menu, itemId: ids.mojito }
      await change('manual', [manual(ids.mojito, 'order_mode', 'hidden')])

      expect(await setItemHiddenAction({ ...target, hidden: false })).toEqual({ ok: true })
      expect(await stored('order_mode')).toEqual([])
      expect(await stored('visible')).toEqual([])

      expect(await setItemHiddenAction({ ...target, hidden: true, setting: 'alone' })).toEqual({
        ok: true,
      })
      expect(await stored('order_mode')).toEqual([['manual', 'hidden']])
      expect(await stored('visible')).toEqual([])

      // Beside a hide of our own: both go with the show, both come back with its Undo.
      await change('manual', [manual(ids.mojito, 'visible', false)])
      expect(await setItemHiddenAction({ ...target, hidden: false })).toEqual({ ok: true })
      expect(await setItemHiddenAction({ ...target, hidden: true, setting: 'also' })).toEqual({
        ok: true,
      })
      expect(await stored('order_mode')).toEqual([['manual', 'hidden']])
      expect(await stored('visible')).toEqual([['manual', false]])
      await setItemHiddenAction({ ...target, hidden: false })
    })
  })

  describe('setSectionLayoutAction (D92)', () => {
    it('writes the layout as ours, on a section of the venue’s own and on one of the till', async () => {
      const cases = [
        { venueId: hand, menuId: menu, sectionId: ids.food },
        { venueId: till, menuId: tillMenu, sectionId: ids.tillSection },
      ]
      for (const target of cases) {
        expect(await setSectionLayoutAction({ ...target, layout: 'horizontal' })).toEqual({
          ok: true,
        })
        expect(await values(target.sectionId, 'layout')).toEqual([
          { layer: 'manual', value: 'horizontal', basis: null },
        ])
        expect(await setSectionLayoutAction({ ...target, layout: 'vertical' })).toEqual({
          ok: true,
        })
        expect((await values(target.sectionId, 'layout'))[0]?.value).toBe('vertical')
      }
      expect(revalidated).toContain(`/venues/${till}/studio`)
    })

    it('refuses a layout that is not one', async () => {
      expect(
        await setSectionLayoutAction({
          venueId: hand,
          menuId: menu,
          sectionId: ids.food,
          layout: 'diagonal',
        }),
      ).toEqual({ ok: false, error: 'invalid' })
    })
  })

  describe('renameSectionAction', () => {
    it('refuses to write over a name changed since it was loaded (#1370)', async () => {
      await apply(
        getPool(),
        tenant,
        {
          id: newId('cs'),
          source: 'manual',
          jobId: newId('jb'),
          actor: 'system',
          observedAt: new Date().toISOString(),
          ops: [manual(ids.food, 'title', { bg_BG: 'Храна', en_US: 'Theirs' })],
        } as ChangeSet,
        seedAuthority(tenant),
      )
      const save = (own: object) =>
        renameSectionAction({
          venueId: hand,
          menuId: menu,
          sectionId: ids.food,
          title: { en_US: 'Mine' },
          loaded: { own, pos: {} },
        })
      expect(await save({ bg_BG: 'Храна', en_US: 'Food' })).toEqual({ ok: false, error: 'stale' })
      expect((await values(ids.food, 'title'))[0]?.value).toMatchObject({ en_US: 'Theirs' })
      expect(await save({ bg_BG: 'Храна', en_US: 'Theirs' })).toEqual({ ok: true })
    })

    it('renames a section of the venue’s own in the language given, keeping the others', async () => {
      await apply(
        getPool(),
        tenant,
        {
          id: newId('cs'),
          source: 'manual',
          jobId: newId('jb'),
          actor: 'system',
          observedAt: new Date().toISOString(),
          ops: [manual(ids.food, 'title', { bg_BG: 'Храна', en_US: 'Food' })],
        } as ChangeSet,
        seedAuthority(tenant),
      )
      expect(
        await renameSectionAction({
          venueId: hand,
          menuId: menu,
          sectionId: ids.food,
          title: { en_US: 'Kitchen' },
        }),
      ).toEqual({ ok: true })
      expect(await values(ids.food, 'title')).toEqual([
        { layer: 'manual', value: { bg_BG: 'Храна', en_US: 'Kitchen' }, basis: null },
      ])
    })

    it('corrects a title with no main name, takes the main name and its Undo, never the last one (#1373)', async () => {
      const write = async (title: object, clear?: string[]) =>
        renameSectionAction({
          venueId: hand,
          menuId: menu,
          sectionId: ids.food,
          title,
          ...(clear === undefined ? {} : { clear }),
        })
      const stored = async () => (await values(ids.food, 'title'))[0]?.value
      // What a main language chosen later leaves behind: a title that says English only.
      await apply(
        getPool(),
        tenant,
        {
          id: newId('cs'),
          source: 'manual',
          jobId: newId('jb'),
          actor: 'system',
          observedAt: new Date().toISOString(),
          ops: [manual(ids.food, 'title', { en_US: 'Fod' })],
        } as ChangeSet,
        seedAuthority(tenant),
      )
      expect(await write({ en_US: 'Food' })).toEqual({ ok: true })
      expect(await stored()).toEqual({ en_US: 'Food' })
      expect(await write({ bg_BG: 'Храна' })).toEqual({ ok: true })
      expect(await stored()).toEqual({ bg_BG: 'Храна', en_US: 'Food' })
      expect(await write({}, ['bg_BG'])).toEqual({ ok: true })
      expect(await stored()).toEqual({ en_US: 'Food' })
      expect(await write({}, ['en_US'])).toEqual({ ok: false, error: 'invalid' })
      expect(await stored()).toEqual({ en_US: 'Food' })
      expect(await write({ bg_BG: 'Храна' })).toEqual({ ok: true })
    })

    it('puts our name over the till’s for a section of the till (the dictionary, D90)', async () => {
      expect(
        await renameSectionAction({
          venueId: till,
          menuId: tillMenu,
          sectionId: ids.tillSection,
          title: { bg_BG: 'Наливна бира' },
        }),
      ).toEqual({ ok: true })
      const rows = await values(ids.tillSection, 'title')
      expect(rows.find((row) => row.layer === 'override')).toEqual({
        layer: 'override',
        value: { bg_BG: 'Наливна бира' },
        basis: { bg_BG: 'Бира' },
      })
      // The till's own title is untouched.
      expect(rows.find((row) => row.layer === 'till')?.value).toEqual({ bg_BG: 'Бира' })
    })

    it('answers a changed POS name, and its Undo brings the reference back too (#1370)', async () => {
      const section = { venueId: till, menuId: tillMenu, sectionId: ids.tillSection }
      const tillSays = (title: string) =>
        change(`till:${integration}`, [
          {
            op: 'setField',
            node: { id: ids.tillSection },
            fieldKey: 'title',
            layer: 'till',
            scope: 'master',
            value: { bg_BG: title },
            sourceRecordId: record,
            mappingVersion: 1,
          },
        ])
      const ours = async () =>
        (await values(ids.tillSection, 'title')).find((row) => row.layer === 'override')
      expect(await renameSectionAction({ ...section, title: { bg_BG: 'Наливна бира' } })).toEqual({
        ok: true,
      })
      await tillSays('Бири')
      const before = await ours()
      expect(before?.basis).toEqual({ bg_BG: 'Бира' })

      for (const [answer, after] of [
        ['keep', { layer: 'override', value: { bg_BG: 'Наливна бира' }, basis: { bg_BG: 'Бири' } }],
        ['take', undefined],
      ] as const) {
        const result = await renameSectionAction({
          ...section,
          title: {},
          [answer]: ['bg_BG'],
          loaded: { own: { bg_BG: 'Наливна бира' }, pos: { bg_BG: 'Бири' } },
        })
        expect(result).toMatchObject({ ok: true })
        expect(await ours()).toEqual(after)
        const steps = result.ok ? result.undo : undefined
        expect(await undoSectionNamesAction({ ...section, steps })).toEqual({ ok: true })
        expect(await ours()).toEqual(before)
      }

      // The POS renamed it again after the page was loaded: neither answer is taken.
      await tillSays('Пиво')
      for (const answer of ['keep', 'take']) {
        expect(
          await renameSectionAction({
            ...section,
            title: {},
            [answer]: ['bg_BG'],
            loaded: { own: { bg_BG: 'Наливна бира' }, pos: { bg_BG: 'Бири' } },
          }),
        ).toEqual({ ok: false, error: 'stale' })
      }
      await tillSays('Бира')
    })

    it('takes every listed language: the POS’s too, and one guests do not see yet (D218)', async () => {
      const rename = (language: string, text: string) =>
        renameSectionAction({
          venueId: till,
          menuId: tillMenu,
          sectionId: ids.ownSection,
          title: { [language]: text },
        })
      expect(await rename('de_DE', 'Unser')).toEqual({ ok: false, error: 'invalid' })
      await recordLanguageReport(getPool(), seedAuthority(tenant), till, {
        reported_at: '2026-10-13T18:00:00.000Z',
        offered: ['bg_BG', 'de_DE'],
        filled: { bg_BG: 100, de_DE: 1 },
        total: 100,
      })
      expect(await rename('de_DE', 'Unser')).toEqual({ ok: true })
      await changeVenueLanguages(getPool(), seedAuthority(tenant), {
        venueId: till,
        change: { kind: 'add', language: 'it_IT' },
      })
      expect(await rename('it_IT', 'Nostro')).toEqual({ ok: true })
      expect(await rename('fr_FR', 'Notre')).toEqual({ ok: false, error: 'invalid' })
    })

    it('the Undo of a rename on a section of the till leaves no override of ours (D75, D87)', async () => {
      // The test above put our name over the till's. Saying the till's own text again is what the
      // Undo does: the override goes, and the till's later renames show again.
      expect(
        await renameSectionAction({
          venueId: till,
          menuId: tillMenu,
          sectionId: ids.tillSection,
          title: { bg_BG: 'Бира' },
        }),
      ).toEqual({ ok: true })
      const rows = await values(ids.tillSection, 'title')
      expect(rows.map((row) => row.layer)).toEqual(['till'])
    })

    it('the Undo of a rename that added a language clears it, and writes no fallback text', async () => {
      expect(
        await renameSectionAction({
          venueId: hand,
          menuId: menu,
          sectionId: ids.food,
          title: {},
          clear: ['en_US'],
        }),
      ).toEqual({ ok: true })
      expect(await values(ids.food, 'title')).toEqual([
        { layer: 'manual', value: { bg_BG: 'Храна' }, basis: null },
      ])
      // The main language cannot be cleared, nor a language and its text at once.
      for (const call of [
        { title: {}, clear: ['bg_BG'] },
        { title: { en_US: 'Food' }, clear: ['en_US'] },
        { title: {}, clear: ['de_DE'] },
      ]) {
        expect(
          await renameSectionAction({
            venueId: hand,
            menuId: menu,
            sectionId: ids.food,
            ...call,
          }),
          JSON.stringify(call),
        ).toEqual({ ok: false, error: 'invalid' })
      }
    })

    it('saving the same title changes nothing; a language the venue lacks or a blank is refused', async () => {
      expect(
        await renameSectionAction({
          venueId: hand,
          menuId: menu,
          sectionId: ids.food,
          title: { bg_BG: 'Храна' },
        }),
      ).toEqual({ ok: true })
      for (const title of [{ de_DE: 'Essen' }, { bg_BG: '   ' }, {}]) {
        expect(
          await renameSectionAction({ venueId: hand, menuId: menu, sectionId: ids.food, title }),
          JSON.stringify(title),
        ).toEqual({ ok: false, error: 'invalid' })
      }
    })

    describe('a section whose title the POS changed since we renamed it (#1378)', () => {
      const posTitle = (id: string, value: object) => ({
        op: 'setField',
        node: { id },
        fieldKey: 'title',
        layer: 'till',
        scope: 'master',
        value,
        sourceRecordId: record,
        mappingVersion: 1,
      })
      const rename = async (sectionId: string, title: object) =>
        expect(
          await renameSectionAction({ venueId: till, menuId: tillMenu, sectionId, title }),
        ).toEqual({ ok: true })
      const ours = async (id: string) => {
        const row = (await values(id, 'title')).find((candidate) => candidate.layer === 'override')
        return { value: row?.value, basis: row?.basis }
      }

      /** A category renamed by us in both languages; then the POS changes its title. */
      async function renamedSection(posNow: object): Promise<string> {
        const id = newId('nd')
        await change(`till:${integration}`, [
          {
            op: 'createNode',
            id,
            nodeType: 'section',
            parent: { id: tillMenu },
            status: 'active',
          },
          {
            op: 'linkSource',
            node: { id },
            link: { integration, externalType: 'category', externalId: id },
          },
          posTitle(id, { bg_BG: 'Вино', en_US: 'Wine' }),
        ])
        await rename(id, { bg_BG: 'Нашите вина', en_US: 'Our wines' })
        await change(`till:${integration}`, [posTitle(id, posNow)])
        return id
      }

      it('renaming it in the row keeps the POS change of the other language unseen', async () => {
        const id = await renamedSection({ bg_BG: 'Вино', en_US: 'Wine by the glass' })
        await rename(id, { bg_BG: 'Вината ни' })
        // The reference is still the English title we renamed, so the change stays marked.
        expect(await ours(id)).toEqual({
          value: { bg_BG: 'Вината ни', en_US: 'Our wines' },
          basis: { bg_BG: 'Вино', en_US: 'Wine' },
        })

        await rename(id, { en_US: 'Wines by the glass' })
        expect(await ours(id)).toEqual({
          value: { bg_BG: 'Вината ни', en_US: 'Wines by the glass' },
          basis: { bg_BG: 'Вино', en_US: 'Wine by the glass' },
        })
      })

      it('the names panel settles the languages typed in it, and only those', async () => {
        const moved = { bg_BG: 'Вино на чаша', en_US: 'Wine by the glass' }
        const one = await renamedSection(moved)
        await rename(one, { en_US: 'Wines by the glass' })
        // Bulgarian was not typed in, so its POS change is still unseen.
        expect((await ours(one)).basis).toEqual({ bg_BG: 'Вино', en_US: 'Wine by the glass' })

        const both = await renamedSection(moved)
        await rename(both, { bg_BG: 'Вина на чаша', en_US: 'Wines by the glass' })
        expect(await ours(both)).toEqual({
          value: { bg_BG: 'Вина на чаша', en_US: 'Wines by the glass' },
          basis: moved,
        })
      })
    })
  })

  describe('deleteSectionAction', () => {
    it('refuses a plain member, and a section of the till (only hidden, D92)', async () => {
      await actAs('member')
      expect(
        await deleteSectionAction({ venueId: hand, menuId: menu, sectionId: ids.drinks }),
      ).toEqual({ ok: false, error: 'not_allowed' })
      await actAs('owner')
      expect(
        await deleteSectionAction({ venueId: till, menuId: tillMenu, sectionId: ids.tillSection }),
      ).toEqual({ ok: false, error: 'till_section' })
      expect(await status(ids.tillSection)).toBe('active')
      expect(await status(ids.drinks)).toBe('active')
    })

    it('a venue made by hand: the section and its sub-section go, their items to Unsorted', async () => {
      expect(
        await deleteSectionAction({ venueId: hand, menuId: menu, sectionId: ids.drinks }),
      ).toEqual({ ok: true })
      expect(await status(ids.drinks)).toBe('archived')
      expect(await status(ids.classics)).toBe('archived')
      // The items stay; only their places in the deleted sections go.
      expect(await status(ids.mojito)).toBe('active')
      expect(await placementsOf(ids.mojito)).toEqual([])
      expect(await placementsOf(ids.daiquiri)).toEqual([])
      expect(await placementsOf(ids.soup)).toEqual([ids.food])
      // The history keeps the record (rule 2).
      const events = await owner.query(
        `select 1 from restro.events where node_id = $1 and op = 'setNodeStatus'`,
        [ids.drinks],
      )
      expect(events.rowCount).toBeGreaterThan(0)
      // A deleted section is no section of the menu any more.
      expect(
        await deleteSectionAction({ venueId: hand, menuId: menu, sectionId: ids.drinks }),
      ).toEqual({ ok: false, error: 'invalid' })
    })

    it('a venue with a till deletes a section of its own; the till item in it goes to Unsorted', async () => {
      expect(
        await deleteSectionAction({ venueId: till, menuId: tillMenu, sectionId: ids.ownSection }),
      ).toEqual({ ok: true })
      expect(await status(ids.ownSection)).toBe('archived')
      expect(await status(ids.tillItem)).toBe('active')
      expect(await placementsOf(ids.tillItem)).toEqual([])
    })
  })

  describe('renameItemAction and deleteItemAction (items made by hand, D89)', () => {
    it('renames an item made by hand in the language given', async () => {
      expect(
        await renameItemAction({
          venueId: hand,
          menuId: menu,
          itemId: ids.mojito,
          name: { en_US: 'Virgin mojito' },
        }),
      ).toEqual({ ok: true })
      expect(await values(ids.mojito, 'name')).toEqual([
        { layer: 'manual', value: { bg_BG: 'Мохито', en_US: 'Virgin mojito' }, basis: null },
      ])
    })

    it('the Undo of a rename that added a language clears it', async () => {
      expect(
        await renameItemAction({
          venueId: hand,
          menuId: menu,
          itemId: ids.mojito,
          name: {},
          clear: ['en_US'],
        }),
      ).toEqual({ ok: true })
      expect(await values(ids.mojito, 'name')).toEqual([
        { layer: 'manual', value: { bg_BG: 'Мохито' }, basis: null },
      ])
    })

    it('a venue with a till renames and deletes no item here (`till_venue`)', async () => {
      expect(
        await renameItemAction({
          venueId: till,
          menuId: tillMenu,
          itemId: ids.tillItem,
          name: { bg_BG: 'Бира' },
        }),
      ).toEqual({ ok: false, error: 'till_venue' })
      expect(
        await deleteItemAction({ venueId: till, menuId: tillMenu, itemId: ids.tillItem }),
      ).toEqual({ ok: false, error: 'till_venue' })
      expect(await status(ids.tillItem)).toBe('active')
    })

    it('deletes an item made by hand (owners and admins); the history keeps it', async () => {
      await actAs('member')
      expect(await deleteItemAction({ venueId: hand, menuId: menu, itemId: ids.soup })).toEqual({
        ok: false,
        error: 'not_allowed',
      })
      await actAs('admin')
      expect(await deleteItemAction({ venueId: hand, menuId: menu, itemId: ids.soup })).toEqual({
        ok: true,
      })
      expect(await status(ids.soup)).toBe('archived')
      // A deleted item is gone from the menu: neither renamed nor deleted again.
      expect(await deleteItemAction({ venueId: hand, menuId: menu, itemId: ids.soup })).toEqual({
        ok: false,
        error: 'invalid',
      })
    })

    it('refuses an item of another venue', async () => {
      expect(await deleteItemAction({ venueId: hand, menuId: menu, itemId: ids.tillItem })).toEqual(
        { ok: false, error: 'invalid' },
      )
      expect(await status(ids.tillItem)).toBe('active')
    })
  })

  // The Undo of a delete. By now the tests above have deleted Drinks (with Classics, whose items
  // went to Unsorted) and the soup.
  describe('restoreItemAction and restoreSectionAction (the Undo of a delete)', () => {
    it('refuses a plain member, and a venue with a till', async () => {
      await actAs('member')
      expect(
        await restoreItemAction({ venueId: hand, menuId: menu, itemId: ids.soup, hidden: false }),
      ).toEqual({ ok: false, error: 'not_allowed' })
      await actAs('owner')
      expect(
        await restoreItemAction({
          venueId: till,
          menuId: tillMenu,
          itemId: ids.tillItem,
          hidden: false,
        }),
      ).toEqual({ ok: false, error: 'till_venue' })
      expect(await status(ids.soup)).toBe('archived')
    })

    it('leaves an item that is not deleted as it is, and one of another venue', async () => {
      expect(
        await restoreItemAction({ venueId: hand, menuId: menu, itemId: ids.mojito, hidden: true }),
      ).toEqual({ ok: false, error: 'stale' })
      // Not hidden by a restore that finds nothing to restore.
      expect(await status(ids.mojito)).toBe('active')
      expect(
        await restoreItemAction({
          venueId: hand,
          menuId: menu,
          itemId: ids.tillItem,
          hidden: false,
        }),
      ).toEqual({ ok: false, error: 'not_found' })
    })

    it('brings a deleted item back where it was, as it was (shown or hidden)', async () => {
      expect(
        await restoreItemAction({ venueId: hand, menuId: menu, itemId: ids.soup, hidden: false }),
      ).toEqual({ ok: true })
      expect(await status(ids.soup)).toBe('active')
      // Its place in Food was never taken away.
      expect(await placementsOf(ids.soup)).toEqual([ids.food])
      // Again: it is not deleted any more, so the Undo does nothing the second time.
      expect(
        await restoreItemAction({ venueId: hand, menuId: menu, itemId: ids.soup, hidden: false }),
      ).toEqual({ ok: false, error: 'stale' })
      // An item that was hidden by its status comes back hidden.
      expect(await deleteItemAction({ venueId: hand, menuId: menu, itemId: ids.soup })).toEqual({
        ok: true,
      })
      expect(
        await restoreItemAction({ venueId: hand, menuId: menu, itemId: ids.soup, hidden: true }),
      ).toEqual({ ok: true })
      expect(await status(ids.soup)).toBe('hidden')
    })

    const drinks = {
      sections: [
        { id: ids.drinks, hidden: false },
        { id: ids.classics, hidden: true },
      ],
      parentId: null,
      placements: [
        { itemId: ids.mojito, sectionId: ids.drinks, sortKey: 'a0' },
        { itemId: ids.daiquiri, sectionId: ids.classics, sortKey: 'a0' },
      ],
    }

    it('refuses a member, an item that is not the venue’s and a parent that is gone', async () => {
      await actAs('member')
      expect(await restoreSectionAction({ venueId: hand, menuId: menu, ...drinks })).toEqual({
        ok: false,
        error: 'not_allowed',
      })
      await actAs('owner')
      expect(
        await restoreSectionAction({
          venueId: hand,
          menuId: menu,
          ...drinks,
          placements: [{ itemId: ids.tillItem, sectionId: ids.drinks, sortKey: 'a0' }],
        }),
      ).toEqual({ ok: false, error: 'not_found' })
      // The section it sat under was deleted meanwhile: nothing is written under a deleted parent.
      expect(
        await restoreSectionAction({
          venueId: hand,
          menuId: menu,
          ...drinks,
          sections: [{ id: ids.classics, hidden: false }],
          parentId: ids.drinks,
          placements: [],
        }),
      ).toEqual({ ok: false, error: 'stale' })
      expect(await status(ids.drinks)).toBe('archived')
      expect(await status(ids.classics)).toBe('archived')
      expect(await placementsOf(ids.mojito)).toEqual([])
    })

    it('refuses a placement into a section that is not in the list, and a live section', async () => {
      expect(
        await restoreSectionAction({
          venueId: hand,
          menuId: menu,
          ...drinks,
          placements: [{ itemId: ids.mojito, sectionId: ids.food, sortKey: 'a0' }],
        }),
      ).toEqual({ ok: false, error: 'invalid' })
      // Food was never deleted: it is not restored, and nothing else in the call is written.
      expect(
        await restoreSectionAction({
          venueId: hand,
          menuId: menu,
          ...drinks,
          sections: [...drinks.sections, { id: ids.food, hidden: false }],
        }),
      ).toEqual({ ok: false, error: 'stale' })
      expect(await status(ids.drinks)).toBe('archived')
    })

    it('puts a section from the middle of the list back exactly where it was (same parent, same key)', async () => {
      const [one, two, three] = [newId('nd'), newId('nd'), newId('nd')]
      await change('manual', [
        ...section(one, menu, 'Едно'),
        ...section(two, menu, 'Две'),
        ...section(three, menu, 'Три'),
      ])
      const position = async () =>
        (
          await owner.query<{ id: string; parent_id: string; sort_key: string; status: string }>(
            `select id, parent_id, sort_key, status from restro.nodes
               where id = any($1) order by sort_key collate "C", id`,
            [[one, two, three]],
          )
        ).rows
      const before = await position()
      expect(before.map((row) => row.id)).toEqual([one, two, three])

      expect(await deleteSectionAction({ venueId: hand, menuId: menu, sectionId: two })).toEqual({
        ok: true,
      })
      expect((await position()).find((row) => row.id === two)?.status).toBe('archived')
      expect(
        await restoreSectionAction({
          venueId: hand,
          menuId: menu,
          sections: [{ id: two, hidden: false }],
          parentId: null,
          placements: [],
        }),
      ).toEqual({ ok: true })

      // The same order, the same parent, the same sort key: a restore changes the status only.
      const after = await position()
      expect(after.map((row) => row.id)).toEqual([one, two, three])
      expect(after.map((row) => [row.parent_id, row.sort_key])).toEqual(
        before.map((row) => [row.parent_id, row.sort_key]),
      )
      expect(after.find((row) => row.id === two)?.status).toBe('active')
    })

    it('brings a deleted section back with its sub-section, its statuses and its placements', async () => {
      expect(await restoreSectionAction({ venueId: hand, menuId: menu, ...drinks })).toEqual({
        ok: true,
      })
      expect(await status(ids.drinks)).toBe('active')
      expect(await status(ids.classics)).toBe('hidden')
      expect(await placementsOf(ids.mojito)).toEqual([ids.drinks])
      expect(await placementsOf(ids.daiquiri)).toEqual([ids.classics])
      // The history keeps both steps (rule 2).
      const events = await owner.query(
        `select 1 from restro.events where node_id = $1 and op = 'setNodeStatus'`,
        [ids.drinks],
      )
      expect(events.rowCount).toBeGreaterThanOrEqual(2)
      // Taken back once: the second Undo finds a section that is there and does nothing.
      expect(await restoreSectionAction({ venueId: hand, menuId: menu, ...drinks })).toEqual({
        ok: false,
        error: 'stale',
      })
    })
  })
})
