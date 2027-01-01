// Moving several items at once (#1450) against a real Postgres, as the restro_app role: what
// moveItemsAction writes, that it is all or nothing, that the same action takes it back to the old
// places, and who is refused. The session is the only fake: it says which organisation and role is
// asking; the roles themselves are real rows, because core reads them again (D212).

import { type ChangeSet, newId } from '@restro/core'
import { apply } from '@restro/core/apply'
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

import { moveItemsAction } from './actions'

const asked = vi.hoisted(() => ({ tenantId: '', role: 'owner', person: 'owner', ids: new Map() }))

vi.mock('@/server/session', () => ({
  requireTenant: async () => ({
    user: { id: asked.ids.get(asked.person), name: 'Tester', email: 'tester@example.test' },
    sessionId: 'tester-session',
    organizations: [],
    organization: { id: asked.tenantId, name: 'Move club', slug: 'move-club', role: asked.role },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))

describe.skipIf(!hasDatabase)('moveItemsAction (as the restro_app role)', () => {
  const tenant = newId('tn')
  let owner: pg.Pool
  let venueId: string
  let menuId: string
  const ids = {
    from: newId('nd'),
    to: newId('nd'),
    also: newId('nd'),
    first: newId('nd'),
    second: newId('nd'),
    third: newId('nd'),
    there: newId('nd'),
  }

  const manual = (node: string, fieldKey: string, value: unknown) => ({
    op: 'setField',
    node: { id: node },
    fieldKey,
    layer: 'manual',
    scope: 'master',
    value,
  })
  const section = (id: string, sortKey: string) => [
    {
      op: 'createNode',
      id,
      nodeType: 'section',
      parent: { id: menuId },
      status: 'active',
      sortKey,
    },
    manual(id, 'title', { bg_BG: 'Секция' }),
  ]
  const item = (id: string) => [
    { op: 'createNode', id, nodeType: 'item', parent: null, status: 'active' },
    manual(id, 'name', { bg_BG: 'Артикул' }),
  ]
  const place = (id: string, sectionId: string, sortKey: string) => ({
    op: 'setPlacement',
    item: { id },
    section: { id: sectionId },
    sortKey,
  })

  /** Every placement of the venue's items, as `section item key`, in order. */
  const placements = async () =>
    (
      await owner.query<{ section_id: string; item_id: string; sort_key: string }>(
        `select section_id, item_id, sort_key from restro.placements
           where tenant_id = $1 order by section_id, sort_key, item_id`,
        [tenant],
      )
    ).rows.map((row) => `${row.section_id} ${row.item_id} ${row.sort_key}`)
  /** The items of one section, in its order. */
  const itemsIn = async (sectionId: string) =>
    (await placements())
      .filter((row) => row.startsWith(`${sectionId} `))
      .map((row) => row.split(' ')[1])
  const fieldValues = async () =>
    (
      await owner.query(
        `select node_id, field_key, layer, value from restro.field_values
           where tenant_id = $1 order by node_id, field_key, layer`,
        [tenant],
      )
    ).rows
  /** The items the next read of the till must leave out of the menu (#824). */
  const takenOut = async () =>
    (
      await owner.query<{ item_id: string }>(
        `select item_id from restro.placement_removals
           where tenant_id = $1 and cleared_at is null`,
        [tenant],
      )
    ).rows.map((row) => row.item_id)
  const changeSets = async () =>
    (
      await owner.query<{ change_set_id: string }>(
        `select distinct change_set_id from restro.events where tenant_id = $1`,
        [tenant],
      )
    ).rows.length

  /** The move the Studio sends: `first` and `third` go after what is in `to`; `second` stays. */
  const move = (overrides: Record<string, unknown> = {}) => ({
    venueId,
    menuId,
    fromSectionId: ids.from,
    toSectionId: ids.to,
    place: [
      { id: ids.first, key: 'a5' },
      { id: ids.third, key: 'a6' },
    ],
    remove: [ids.first, ids.third],
    ...overrides,
  })

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    const pool = getPool()
    await prepareTenant(pool, { tenantId: tenant, name: 'Move club' })
    asked.tenantId = tenant
    await owner.query('insert into restro.auth_organization (id, name, slug) values ($1, $2, $3)', [
      tenant,
      'Move club',
      tenant.toLowerCase().replaceAll('_', '-'),
    ])
    // The owner holds the owner's role; the other account holds none, whatever a session says.
    for (const person of ['owner', 'nobody']) {
      const userId = `move-${newId('us').slice(3)}`
      asked.ids.set(person, userId)
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'Tester',
        `${userId}@example.test`,
      ])
      await owner.query(
        'insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, $4)',
        [`mb-${userId}`, tenant, userId, 'member'],
      )
    }
    await roleRows(owner, tenant).holdEverywhere(asked.ids.get('owner'), 'owner')
    venueId = (await prepareVenue(pool, tenant, { name: 'Main', slug: testSlug('move') })).id
    menuId = (await prepareMenu(pool, tenant, venueId)).id
  })

  // Each test starts from the same three sections.
  beforeEach(async () => {
    asked.role = 'owner'
    asked.person = 'owner'
    const fresh = (await placements()).length === 0
    const ops = fresh
      ? [
          ...section(ids.from, 'a0'),
          ...section(ids.to, 'a1'),
          ...section(ids.also, 'a2'),
          ...[ids.first, ids.second, ids.third, ids.there].flatMap(item),
        ]
      : []
    const put = [
      place(ids.first, ids.from, 'a0'),
      place(ids.second, ids.from, 'a1'),
      place(ids.third, ids.from, 'a2'),
      place(ids.there, ids.to, 'a0'),
      place(ids.first, ids.also, 'a0'),
    ]
    await owner.query('delete from restro.placements where tenant_id = $1', [tenant])
    const result = await apply(
      getPool(),
      tenant,
      {
        id: newId('cs'),
        source: 'manual',
        jobId: newId('jb'),
        actor: 'system',
        observedAt: new Date().toISOString(),
        ops: [...ops, ...put],
      } as ChangeSet,
      seedAuthority(tenant),
    )
    expect(result.rejected).toEqual([])
  })

  afterAll(async () => {
    if (owner) {
      const people = [...asked.ids.values()]
      await owner.query('delete from restro.auth_member where user_id = any($1)', [people])
      await owner.query('delete from restro.auth_organization where id = $1', [tenant])
      for (const table of [
        'events',
        'field_values',
        'placement_removals',
        'placements',
        'role_assignments',
        'staff_members',
        'roles',
        'menus',
        'nodes',
        'venues',
      ]) {
        await owner.query(`delete from restro.${table} where tenant_id = $1`, [tenant])
      }
      await owner.query('delete from restro.auth_user where id = any($1)', [people])
      await owner.query('delete from restro.tenants where id = $1', [tenant])
      await owner.end()
    }
    await getPool().end()
  })

  it('moves them after what is there, in their order, as one change, and touches no value', async () => {
    const values = await fieldValues()
    const before = await changeSets()

    expect(await moveItemsAction(move())).toEqual({ ok: true })

    expect(await itemsIn(ids.to)).toEqual([ids.there, ids.first, ids.third])
    expect(await itemsIn(ids.from)).toEqual([ids.second])
    // An item that stands elsewhere too leaves only the section it was ticked in.
    expect(await itemsIn(ids.also)).toEqual([ids.first])
    expect(await changeSets()).toBe(before + 1)
    expect(await fieldValues()).toEqual(values)
    // Moved is not taken out: no record.
    expect(await takenOut()).toEqual([])
  })

  it('takes the move back to the old places in the order', async () => {
    const before = await placements()
    await moveItemsAction(move())

    expect(
      await moveItemsAction(
        move({
          fromSectionId: ids.to,
          toSectionId: ids.from,
          place: [
            { id: ids.first, key: 'a0' },
            { id: ids.third, key: 'a2' },
          ],
          remove: [ids.first, ids.third],
        }),
      ),
    ).toEqual({ ok: true })

    expect(await placements()).toEqual(before)
  })

  it('does not put an item twice into a section it is in already', async () => {
    expect(
      await moveItemsAction(
        move({
          toSectionId: ids.also,
          place: [{ id: ids.third, key: 'a5' }],
          remove: [ids.first, ids.third],
        }),
      ),
    ).toEqual({ ok: true })

    expect(await itemsIn(ids.also)).toEqual([ids.first, ids.third])
    expect(await itemsIn(ids.from)).toEqual([ids.second])
  })

  it('moves them to Unsorted', async () => {
    expect(await moveItemsAction(move({ toSectionId: null, place: [] }))).toEqual({ ok: true })

    expect(await itemsIn(ids.from)).toEqual([ids.second])
    expect(await itemsIn(ids.to)).toEqual([ids.there])
    // The third is out of the menu now; the first still stands in another section of it.
    expect(await takenOut()).toEqual([ids.third])

    expect(await moveItemsAction(move({ remove: [] }))).toEqual({ ok: true })
    expect(await takenOut()).toEqual([])
  })

  it('moves nothing when one part of the move is refused', async () => {
    const before = await placements()
    // A menu takes no item: apply() refuses every placement into it, and with them the removals.
    expect(await moveItemsAction(move({ toSectionId: menuId }))).toEqual({
      ok: false,
      error: 'rejected',
    })
    expect(await placements()).toEqual(before)
  })

  it('moves nothing when one of the items is not the venue’s', async () => {
    const before = await placements()
    expect(await moveItemsAction(move({ remove: [ids.first, ids.third, newId('nd')] }))).toEqual({
      ok: false,
      error: 'not_found',
    })
    expect(await placements()).toEqual(before)
  })

  it('refuses who may not move items: at the door, and again in core.apply', async () => {
    const before = await placements()
    asked.role = 'member'
    expect(await moveItemsAction(move())).toEqual({ ok: false, error: 'not_allowed' })

    // A session that says owner for an account that holds no permission: core reads it again.
    asked.role = 'owner'
    asked.person = 'nobody'
    expect(await moveItemsAction(move())).toEqual({ ok: false, error: 'not_allowed' })
    expect(await placements()).toEqual(before)
  })
})
