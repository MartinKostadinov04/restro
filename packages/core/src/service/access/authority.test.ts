// A menu write asks the person's own rights inside its own transaction (the permissions plan, §4):
// against Postgres as restro_app, with roles given one fine permission at a time. Which permission
// a change asks is `core/apply/needs.test.ts`; here, that it is asked, of whom, and at which venue.

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type Authority, PERMISSION_LIST_VERSION, type PermissionKey } from '../../access'
import { seedAuthority, seedCan } from '../../access/seed-authority'
import { apply } from '../../apply/apply'
import { findOrCreateAttribute } from '../../apply/attributes'
import {
  ENRICHMENT_UNDO_BATCH,
  listEnrichmentRuns,
  startEnrichmentRun,
  undoEnrichmentRun,
  writeEnrichment,
} from '../../apply/enrichment-runs'
import { importMenu } from '../../apply/menus'
import { setSoldOutTonight } from '../../apply/sold-out'
import { hasDatabase, NO_OPEN_PAYMENTS, testSlug } from '../../apply/test-database'
import type { ChangeSet, PersonActor } from '../../change-set'
import { type NodeId, newId } from '../../ids'
import { prepareDeletedVenue, prepareMenu, prepareVenue } from '../../testing/prepare-venue'
import { roleRows } from '../../testing/role-rows'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import type { ServiceActor } from '../context'
import {
  copyAuthority,
  fillAuthority,
  fillUndoAuthority,
  menuAuthority,
  putBackAsNewAuthority,
  stylesAuthority,
} from './authority'

describe.skipIf(!hasDatabase)('a menu write asks who is writing', () => {
  let world: ServiceWorld
  /** Two venues of the organisation, each with a menu and a section on it. */
  let here: string
  let there: string
  const menuOf: Record<string, NodeId> = {}
  const sectionOf: Record<string, NodeId> = {}
  /** On the menu here; on both menus; on the menu there; on none. */
  let mine: NodeId
  let shared: NodeId
  let theirs: NodeId
  let loose: NodeId
  const refused = { name: 'ApplyError', code: 'not_allowed' }

  const ml = (value: number) => ({ value, unit: 'ml' })
  const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })
  const set = (id: string, fieldKey: string, value: unknown, scope = 'master') => ({
    op: 'setField',
    node: { id },
    fieldKey,
    layer: 'manual',
    scope,
    value,
  })
  const create = (id: string, nodeType = 'item', parent: unknown = null) => ({
    op: 'createNode',
    id,
    nodeType,
    parent,
    status: 'active',
  })
  const place = (itemId: string, sectionId: string, sortKey = 'a0') => ({
    op: 'setPlacement',
    section: { id: sectionId },
    item: { id: itemId },
    sortKey,
  })
  const changeSet = (actor: string, ops: unknown[], source = 'manual') =>
    ({
      id: newId('cs'),
      source,
      jobId: newId('jb'),
      actor,
      observedAt: new Date().toISOString(),
      ops,
    }) as ChangeSet

  interface Person {
    readonly userId: string
    readonly actor: ServiceActor
  }
  /** Somebody with a role at each venue that holds exactly these permissions. */
  async function person(at: Record<string, readonly PermissionKey[]>): Promise<Person> {
    const rows = roleRows(world.owner, world.tenantId)
    const userId = await world.addUser('member')
    const staffMemberId = await rows.personOf(userId)
    for (const [venueId, permissions] of Object.entries(at)) {
      const roleId = newId('rl')
      await world.owner.query(
        `insert into restro.roles
           (id, tenant_id, venue_id, name, permissions, kind, catalogue_seen, source, actor, job_id)
         values ($1, $2, $3, $4, $5, null, $6, 'restro', 'system', 'test-seed')`,
        [roleId, world.tenantId, venueId, roleId, [...permissions], PERMISSION_LIST_VERSION],
      )
      await rows.holdAtVenue(staffMemberId, venueId, roleId)
    }
    return { userId, actor: { kind: 'user', userId, sessionId: `ses-${userId}` } }
  }
  const editing = (who: Person, venueId = here) =>
    menuAuthority({ tenantId: world.tenantId, venueId, actor: who.actor })
  const write = (
    who: Person,
    ops: unknown[],
    more: { venueId?: string; atomic?: boolean; authority?: Authority<'edit'> } = {},
  ) =>
    apply(
      world.app,
      world.tenantId,
      changeSet(`user:${who.userId}`, ops),
      more.authority ?? editing(who, more.venueId),
      { atomic: more.atomic ?? true },
    )
  const seed = async (ops: unknown[]) => {
    const set = changeSet('user:us_seed', ops)
    const result = await apply(world.app, world.tenantId, set, seedAuthority(world.tenantId))
    expect(result.rejected).toEqual([])
  }
  const eventsOf = async (nodeId: string) => {
    const { rows } = await world.owner.query<{ op: string; field_key: string; actor: string }>(
      'select op, field_key, actor from restro.events where node_id = $1 order by seq',
      [nodeId],
    )
    return rows
  }
  const lines = async (nodeId: string) => (await eventsOf(nodeId)).length
  /** The write is refused, and leaves nothing of itself behind. */
  async function refuses(attempt: () => Promise<unknown>, ...nodeIds: string[]) {
    const before = await Promise.all(nodeIds.map(lines))
    await expect(attempt()).rejects.toMatchObject(refused)
    expect(await Promise.all(nodeIds.map(lines))).toEqual(before)
  }

  beforeAll(async () => {
    world = await openServiceWorld('menu-authority')
    here = world.venueId
    const other = { name: 'Bar', slug: testSlug('menu-authority-bar') }
    there = (await prepareVenue(world.app, world.tenantId, other)).id
    for (const venueId of [here, there]) {
      const menuId = (await prepareMenu(world.app, world.tenantId, venueId)).id
      menuOf[venueId] = menuId
      sectionOf[venueId] = newId('nd')
      await seed([create(sectionOf[venueId], 'section', { id: menuId })])
    }
    ;[mine, shared, theirs, loose] = [newId('nd'), newId('nd'), newId('nd'), newId('nd')]
    await seed([
      ...[mine, shared, theirs, loose].map((id) => create(id)),
      place(mine, section(here), 'a0'),
      place(shared, section(here), 'a1'),
      place(shared, section(there), 'a0'),
      place(theirs, section(there), 'a1'),
    ])
  }, 60_000)
  afterAll(() => world?.close())

  const section = (venueId: string) => sectionOf[venueId] as NodeId

  it('writes what they may, under their own name', async () => {
    const who = await person({ [here]: ['menu.see', 'menu.item_price'] })
    await write(who, [set(mine, 'price', eur(500))])
    expect((await eventsOf(mine)).at(-1)).toEqual({
      op: 'setField',
      field_key: 'price',
      actor: `user:${who.userId}`,
    })
    await refuses(() => write(who, [set(mine, 'name', { bg_BG: 'Мохито' })]), mine)
  })

  it('refuses the whole change for one permission, also where it may be accepted in part', async () => {
    const who = await person({ [here]: ['menu.see', 'menu.item_text'] })
    const ops = [
      set(mine, 'description', { bg_BG: 'С лайм' }),
      set(mine, 'price', eur(600)),
      set(mine, 'portion', 'not a portion'),
    ]
    for (const atomic of [false, true]) {
      await refuses(() => write(who, ops, { atomic }), mine)
    }
    // Without the price, the part that is valid is accepted and the rest is not.
    const result = await write(who, [ops[0], ops[2]], { atomic: false })
    expect(result.rejected).toHaveLength(1)
    expect((await eventsOf(mine)).at(-1)?.field_key).toBe('description')
  })

  it('asks nothing for a change that leaves everything as it was', async () => {
    const editor = await person({ [here]: ['menu.see', 'menu.item_text'] })
    const nobody = await person({})
    const ops = [set(mine, 'internal_note', 'Shake it')]
    await write(editor, ops)
    const before = await lines(mine)
    await write(nobody, ops)
    expect(await lines(mine)).toBe(before)
  })

  describe('an item on the menus of two venues', () => {
    const price = (minor: number) => [set(shared, 'price', eur(minor))]

    it('needs the permission at both', async () => {
      const one = await person({ [here]: ['menu.see', 'menu.item_price'], [there]: ['menu.see'] })
      await refuses(() => write(one, price(700)), shared)
      const both = await person({
        [here]: ['menu.see', 'menu.item_price'],
        [there]: ['menu.see', 'menu.item_price'],
      })
      await write(both, price(700))
      await write(both, price(710), { venueId: there })
    })

    it('needs it only at one for sold out', async () => {
      const sold = (who: Person, venueId: string, itemIds: NodeId[]) =>
        setSoldOutTonight(
          world.app,
          world.tenantId,
          { venueId, itemIds, soldOut: true, actor: `user:${who.userId}` },
          editing(who, venueId),
        )
      const who = await person({ [here]: ['menu.see', 'menu.item_sold_out'] })
      const before = await lines(shared)
      await sold(who, here, [shared])
      expect(await lines(shared)).toBeGreaterThan(before)
      const nobody = await person({ [here]: ['menu.see'] })
      await refuses(() => sold(nobody, here, [shared, mine]), shared, mine)
    })

    it('counts the venue a change puts the item on, and seeing it where it is', async () => {
      const keys = ['menu.see', 'menu.item_place'] as const
      const ops = [place(theirs, section(here), 'a5')]
      const blind = await person({ [here]: keys })
      await refuses(() => write(blind, ops), theirs)
      const both = await person({ [here]: keys, [there]: ['menu.see'] })
      // Its price is asked at both once it is on both, also in the same change.
      const priced = await person({
        [here]: [...keys, 'menu.item_price'],
        [there]: ['menu.see'],
      })
      await refuses(() => write(priced, [...ops, set(theirs, 'price', eur(100))]), theirs)
      await write(both, ops)
    })
  })

  it('an item the named venue does not have is not its to change', async () => {
    const other = newId('nd')
    await seed([create(other), place(other, section(there), 'a6')])
    const both = await person({
      [here]: ['menu.see', 'menu.item_price'],
      [there]: ['menu.see', 'menu.item_price'],
    })
    await refuses(() => write(both, [set(other, 'price', eur(100))]), other)
    await write(both, [set(other, 'price', eur(100))], { venueId: there })
  })

  it('an item on no menu asks the named venue alone', async () => {
    const who = await person({ [here]: ['menu.see', 'menu.item_price'] })
    await write(who, [set(loose, 'price', eur(300))])
    await refuses(() => write(who, [set(loose, 'price', eur(310))], { venueId: there }), loose)
  })

  describe('an item on the menu of a venue that was deleted', () => {
    /** On the deleted venue's menu only; on that one and the menu here. */
    let left: NodeId
    let both: NodeId
    beforeAll(async () => {
      const venue = { name: 'Closed', slug: testSlug('menu-authority-closed') }
      const gone = (await prepareVenue(world.app, world.tenantId, venue)).id
      const menuId = (await prepareMenu(world.app, world.tenantId, gone)).id
      const goneSection = newId('nd')
      ;[left, both] = [newId('nd'), newId('nd')]
      await seed([
        create(goneSection, 'section', { id: menuId }),
        create(left),
        create(both),
        place(left, goneSection, 'a0'),
        place(both, goneSection, 'a1'),
        place(both, section(here), 'a8'),
      ])
      await prepareDeletedVenue(world.app, world.tenantId, gone, NO_OPEN_PAYMENTS)
    })
    const keys = ['menu.see', 'menu.item_price', 'menu.item_place'] as const

    it('and on no other is not the named venue’s to change, or to put on its menu', async () => {
      const who = await person({ [here]: keys })
      await refuses(() => write(who, [set(left, 'price', eur(100))]), left)
      const puts = [place(left, section(here), 'a9')]
      await refuses(() => write(who, puts), left)
      await refuses(() => write(who, [...puts, set(left, 'price', eur(100))]), left)
    })

    it('and on the menu here asks the named venue', async () => {
      const who = await person({ [here]: keys })
      await write(who, [set(both, 'price', eur(100))])
      const nobody = await person({ [here]: ['menu.see'] })
      await refuses(() => write(nobody, [set(both, 'price', eur(110))]), both)
    })
  })

  it('adding an item with a price needs the price permission too', async () => {
    const adds = (id: string) => [
      create(id),
      set(id, 'name', { bg_BG: 'Ново' }),
      place(id, section(here), 'a7'),
    ]
    const adder = await person({ [here]: ['menu.see', 'menu.item_add'] })
    const [plain, priced] = [newId('nd'), newId('nd')]
    await write(adder, adds(plain))
    await refuses(() => write(adder, [...adds(priced), set(priced, 'price', eur(900))]), priced)
    const both = await person({ [here]: ['menu.see', 'menu.item_add', 'menu.item_price'] })
    await write(both, [...adds(priced), set(priced, 'price', eur(900))])
  })

  it('a section of another venue’s menu is not the named venue’s to change', async () => {
    const keys = ['menu.see', 'menu.section_name'] as const
    const both = await person({ [here]: keys, [there]: keys })
    const ops = [set(section(there), 'title', { bg_BG: 'Коктейли' })]
    await refuses(() => write(both, ops), section(there))
    await write(both, ops, { venueId: there })
  })

  describe('who the change says it is by', () => {
    it('must be the one who is asked', async () => {
      const who = await person({ [here]: ['menu.see', 'menu.item_price'] })
      const ops = [set(mine, 'price', eur(510))]
      const as = (actor: string, source = 'manual', tenantId = world.tenantId, what = ops) =>
        apply(
          world.app,
          world.tenantId,
          changeSet(actor, what, source),
          menuAuthority({ tenantId, venueId: here, actor: who.actor }),
        )
      await refuses(() => as('user:us_somebody'), mine)
      await refuses(() => as(`operator:${who.userId}`), mine)
      await refuses(() => as('system'), mine)
      await refuses(() => as(`user:${who.userId}`, 'manual', newId('tn')), mine)
      const till = newId('in')
      const record = { sourceRecordId: newId('sr'), mappingVersion: 1 }
      const byTill = [{ ...set(mine, 'price', eur(510)), layer: 'till', ...record }]
      await refuses(() => as(`integration:${till}`, `till:${till}`, world.tenantId, byTill), mine)
    })

    it('is the account the tablet is signed in with, for a person named on it', async () => {
      const [tablet, other] = [await world.addUser('member'), await world.addUser('member')]
      const sessionId = `ses-${tablet}`
      await world.addSharedDevice(sessionId)
      const staffMemberId = await world.addStaff(['sold_out'])
      const actor = { kind: 'staff', staffMemberId, sessionId } as const
      const at = { tenantId: world.tenantId, venueId: here, actor }
      const as = (author: PersonActor, account?: PersonActor) =>
        setSoldOutTonight(
          world.app,
          world.tenantId,
          { venueId: here, itemIds: [mine], soldOut: true, actor: author },
          menuAuthority(account === undefined ? at : { ...at, account }),
        )
      const account = `user:${tablet}` as const
      await refuses(() => as(`user:${other}`, account), mine)
      // Nobody said which account it is.
      await refuses(() => as(account), mine)
      await as(account, account)
      expect((await eventsOf(mine)).at(-1)?.actor).toBe(account)
    })

    it('is asked for even when nothing changes', async () => {
      const who = await person({ [here]: ['menu.see'] })
      const active = { op: 'setNodeStatus', node: { id: mine }, status: 'active' }
      const set = changeSet('user:us_somebody', [active])
      await expect(apply(world.app, world.tenantId, set, editing(who))).rejects.toMatchObject(
        refused,
      )
    })

    it('Restro’s own hiding is signed only by putting an item back as new', async () => {
      const who = await person({ [here]: ['menu.see', 'menu.item_hide'] })
      const hide = () =>
        changeSet('system', [{ op: 'setNodeStatus', node: { id: loose }, status: 'hidden' }])
      const person1 = { tenantId: world.tenantId, venueId: here, actor: who.actor }
      const by = (authority: Authority<'edit'>) =>
        apply(world.app, world.tenantId, hide(), authority)
      await refuses(() => by(menuAuthority(person1)), loose)
      await by(putBackAsNewAuthority(person1))
      expect((await eventsOf(loose)).at(-1)?.actor).toBe('system')
      const nobody = await person({ [here]: ['menu.see'] })
      const show = changeSet('system', [
        { op: 'setNodeStatus', node: { id: loose }, status: 'active' },
      ])
      const authority = putBackAsNewAuthority({ ...person1, actor: nobody.actor })
      await refuses(() => apply(world.app, world.tenantId, show, authority), loose)
    })

    it('Restro’s team holds everything, under its own name', async () => {
      const userId = await world.addUser()
      const actor = { kind: 'operator', userId, sessionId: `ses-${userId}` } as const
      const change = (minor: number) =>
        apply(
          world.app,
          world.tenantId,
          changeSet(`operator:${userId}`, [set(shared, 'price', eur(minor))]),
          menuAuthority({ tenantId: world.tenantId, venueId: here, actor }),
        )
      // Not on the team yet.
      await refuses(() => change(810), shared)
      await world.addOperator(userId)
      await change(820)
      expect((await eventsOf(shared)).at(-1)?.actor).toBe(`operator:${userId}`)
    })
  })

  it('the answer is read inside the write, so a right taken away before it counts', async () => {
    const who = await person({ [here]: ['menu.see', 'menu.item_price'] })
    const authority = editing(who)
    await write(who, [set(mine, 'price', eur(520))], { authority })
    await world.owner.query(
      `update restro.role_assignments a set ended_at = now() from restro.staff_members s
        where s.id = a.staff_member_id and s.user_id = $1`,
      [who.userId],
    )
    await refuses(() => write(who, [set(mine, 'price', eur(530))], { authority }), mine)
  })

  describe('the bulk writers', () => {
    const filling = async (who: Person, ops: unknown[], itemId = mine) => {
      const scope = { venueId: here, menuId: menuOf[here] as NodeId }
      // Opened by the seeds: what the person may do is asked of the write below.
      const run = await startEnrichmentRun(
        world.app,
        world.tenantId,
        { ...scope, itemIds: [itemId], actor: 'system' },
        seedAuthority(world.tenantId, 'fill', { venueId: here }),
      )
      if (!run.ok) throw new Error(run.reason)
      return writeEnrichment(
        world.app,
        world.tenantId,
        { ...scope, runId: run.runId, itemId, actor: `user:${who.userId}` },
        fillAuthority({ tenantId: world.tenantId, venueId: here, actor: who.actor }),
        () => ops as never,
      )
    }
    const everything = [
      'menu.see',
      'menu.fill_from_file',
      'menu.item_price',
      'menu.item_name',
      'menu.item_text',
      'menu.menu_copy',
    ] as const

    it('core itself refuses a price sent through a fill, whoever sends it', async () => {
      const who = await person({ [here]: everything })
      const before = await lines(mine)
      expect(await filling(who, [set(mine, 'price', eur(1))])).toEqual({
        ok: true,
        outcome: { kind: 'left_out', reason: 'refused' },
      })
      expect(await lines(mine)).toBe(before)
      // With a description beside it, that alone is written.
      const both = [set(mine, 'description', { bg_BG: 'Нов' }), set(mine, 'price', eur(1))]
      expect(await filling(who, both)).toMatchObject({
        outcome: { kind: 'saved', changes: [{ fieldKey: 'description' }], notAllowed: true },
      })
    })

    /** One value of each kind a file fills in, and what it asks beside filling in from a file. */
    const KINDS: readonly (readonly [string, string, unknown, PermissionKey])[] = [
      ['item', 'name', { bg_BG: 'Мохито' }, 'menu.item_name'],
      ['item', 'description', { bg_BG: 'По рецепта' }, 'menu.item_text'],
      ['item', 'portion', ml(300), 'menu.item_text'],
      ['item', 'abv', 12.5, 'menu.item_text'],
      ['section', 'title', { bg_BG: 'Коктейли' }, 'menu.section_name'],
    ]
    it.each(KINDS)('a fill of %s.%s asks to fill in and what it asks by hand', async (...kind) => {
      const [nodeType, fieldKey, value, key] = kind
      const id = nodeType === 'section' ? (sectionOf[here] as NodeId) : mine
      const ops = [set(id, fieldKey, value)]
      const before = await lines(id)
      for (const keys of [['menu.fill_from_file'], [key]] as const) {
        const who = await person({ [here]: ['menu.see', ...keys] })
        expect(await filling(who, ops, id)).toMatchObject({ outcome: { reason: 'refused' } })
      }
      expect(await lines(id)).toBe(before)
      const who = await person({ [here]: ['menu.see', 'menu.fill_from_file', key] })
      expect(await filling(who, ops, id)).toMatchObject({ outcome: { kind: 'saved' } })
    })

    it('the name of an option asks what it asks by hand, language by language (#1446)', async () => {
      const [item, group, option] = [newId('nd'), newId('nd'), newId('nd')]
      await seed([
        create(item),
        place(item, section(here), 'a7'),
        create(group, 'modifier_group', { id: item }),
        create(option, 'option', { id: group }),
      ])
      const fill = ['menu.see', 'menu.fill_from_file'] as const
      const both = [set(option, 'name', { bg_BG: 'Малка', en_US: 'Small' })]
      const before = await lines(option)
      // Who may name and write about the items themselves may not name their options.
      for (const keys of [
        [...fill, 'menu.item_name', 'menu.item_text'],
        ['menu.see', 'menu.item_options', 'menu.item_translate'],
      ] as const) {
        const who = await person({ [here]: keys })
        expect(await filling(who, both, item)).toMatchObject({ outcome: { reason: 'refused' } })
      }
      expect(await lines(option)).toBe(before)
      const translator = await person({ [here]: [...fill, 'menu.item_translate'] })
      expect(await filling(translator, both, item)).toMatchObject({
        outcome: { changes: [{ nodeId: option, newValue: { en_US: 'Small' } }], notAllowed: true },
      })
      const namer = await person({ [here]: [...fill, 'menu.item_options'] })
      expect(await filling(namer, both, item)).toMatchObject({
        outcome: { changes: [{ nodeId: option, newValue: { bg_BG: 'Малка', en_US: 'Small' } }] },
      })
    })

    it('a venue’s own attribute asks what it asks by hand, language by language (#1448)', async () => {
      const made = await findOrCreateAttribute(
        world.app,
        seedAuthority(world.tenantId, 'edit', { venueId: here }),
        { venueId: here, label: { bg_BG: 'Регион' }, guestsSee: true },
      )
      if (!made.ok) throw new Error(made.reason)
      const { key } = made.attribute
      const text = { bg_BG: 'Мелник', en_US: 'Melnik' }
      // Making attributes is no right to write a text under one.
      const maker = await person({ [here]: ['menu.fill_from_file', 'menu.attributes_edit'] })
      expect(await filling(maker, [set(mine, key, text)])).toMatchObject({
        outcome: { kind: 'left_out' },
      })
      expect(await held(mine, key)).toBeUndefined()
      const translator = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      await filling(translator, [set(mine, key, text)])
      expect(await held(mine, key)).toEqual({ en_US: 'Melnik' })
      const writer = await person({ [here]: ['menu.fill_from_file', 'menu.item_text'] })
      await filling(writer, [{ ...set(mine, key, text), expected: { en_US: 'Melnik' } }])
      expect(await held(mine, key)).toEqual(text)
    })

    it('a picture asks for pictures, though a fill may upload one', async () => {
      const assetId = newId('as')
      await world.owner.query(
        `insert into restro.assets
           (id, tenant_id, origin, status, checksum, storage_key, content_type, variants)
         values ($1, $2, 'upload', 'stored', $3, 'k', 'image/png', $4::jsonb)`,
        [
          assetId,
          world.tenantId,
          'c'.repeat(64),
          JSON.stringify({ thumb: 320, card: 640, full: 800 }),
        ],
      )
      const ops = [set(mine, 'image', { asset_id: assetId, alt: {}, focal: null })]
      const filler = await person({ [here]: ['menu.see', 'menu.fill_from_file'] })
      expect(await filling(filler, ops)).toMatchObject({ outcome: { reason: 'refused' } })
      const who = await person({ [here]: ['menu.fill_from_file', 'menu.item_photo'] })
      expect(await filling(who, ops)).toMatchObject({ outcome: { kind: 'saved' } })
    })

    it('somebody who may only translate fills in the other languages and nothing else', async () => {
      const who = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      const now = { bg_BG: 'Вино' }
      for (const [id, fieldKey] of [
        [mine, 'name'],
        [mine, 'description'],
        [sectionOf[here] as NodeId, 'title'],
      ] as const) {
        await seed([set(id, fieldKey, now)])
        const fill = (value: object) => filling(who, [set(id, fieldKey, value)], id)
        expect(await fill({ bg_BG: 'Друго' })).toMatchObject({ outcome: { reason: 'refused' } })
        // Both at once: the translation goes in, the main language does not, and it says so.
        expect(await fill({ bg_BG: 'Друго', en_US: 'Wine' })).toEqual({
          ok: true,
          outcome: {
            kind: 'saved',
            changes: [{ nodeId: id, fieldKey, oldValue: now, newValue: { ...now, en_US: 'Wine' } }],
            notAllowed: true,
          },
        })
      }
    })

    it('a value they may not write does not hold back the others of the item', async () => {
      const who = await person({ [here]: ['menu.fill_from_file', 'menu.item_text'] })
      const ops = [set(mine, 'name', { bg_BG: 'Чуждо име' }), set(mine, 'abv', 21)]
      expect(await filling(who, ops)).toMatchObject({
        outcome: { kind: 'saved', changes: [{ fieldKey: 'abv', newValue: 21 }], notAllowed: true },
      })
    })

    const undoOf = (who: Person, runId: string, from = 0) =>
      undoEnrichmentRun(
        world.app,
        world.tenantId,
        {
          venueId: here,
          menuId: menuOf[here] as NodeId,
          runId,
          actor: `user:${who.userId}`,
          from,
        },
        fillUndoAuthority({ tenantId: world.tenantId, venueId: here, actor: who.actor }),
      )
    const undoing = async (who: Person, runId: string, from = 0) => {
      const answer = await undoOf(who, runId, from)
      if (!answer.ok) throw new Error(answer.reason)
      return answer
    }
    /** What the field holds in one of our layers. */
    const held = async (id: string, fieldKey: string, layer = 'manual') => {
      const { rows } = await world.owner.query<{ value: unknown }>(
        'select value from restro.field_values where node_id = $1 and field_key = $2 and layer = $3',
        [id, fieldKey, layer],
      )
      return rows[0]?.value
    }
    const lastRun = async (id: string) => {
      const { rows } = await world.owner.query<{ job_id: string }>(
        'select job_id from restro.events where node_id = $1 order by seq desc limit 1',
        [id],
      )
      return rows[0]?.job_id ?? ''
    }
    const whole = ['menu.fill_from_file', 'menu.item_name', 'menu.item_text'] as const

    it('undo asks for each value what writing it asked, and leaves the rest where it is', async () => {
      await seed([set(mine, 'name', { bg_BG: 'Преди' }), set(mine, 'portion', ml(100))])
      const filler = await person({ [here]: [...whole, 'menu.item_translate'] })
      const after = { bg_BG: 'След', en_US: 'After' }
      await filling(filler, [set(mine, 'name', after), set(mine, 'portion', ml(200))])
      const translator = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      expect(await undoing(translator, await lastRun(mine))).toMatchObject({
        restored: 1,
        left: [
          { itemId: mine, fieldKey: 'name', reason: 'not_allowed' },
          { itemId: mine, fieldKey: 'portion', reason: 'not_allowed' },
        ],
      })
      expect(await held(mine, 'name')).toEqual({ bg_BG: 'След' })
      expect(await held(mine, 'portion')).toEqual(ml(200))
    })

    /** An item of the POS on the menu here, its name there, and `unlink`, which ends the link. */
    const posItem = async (pos: object) => {
      const [item, integration, record] = [newId('nd'), newId('in'), newId('sr')]
      await world.owner.query(
        `insert into restro.integrations (id, tenant_id, kind, host) values ($1, $2, 'sim', 'demo.example')`,
        [integration, world.tenantId],
      )
      await world.owner.query(
        `insert into restro.source_records
           (id, tenant_id, integration_id, external_type, external_id, scope, content_hash, raw, payload)
         values ($1, $2, $3, 'article', 'pos-article-1', 'master', $4, '{}', '{}'::jsonb)`,
        [record, world.tenantId, integration, 'a'.repeat(64)],
      )
      const link = { integration, externalType: 'article', externalId: 'pos-gin' }
      const byPos = (ops: unknown[]) =>
        apply(
          world.app,
          world.tenantId,
          changeSet(`integration:${integration}`, ops, `till:${integration}`),
          seedAuthority(world.tenantId),
          { atomic: true },
        )
      await byPos([
        create(item),
        { op: 'linkSource', node: { id: item }, link },
        { ...set(item, 'name', pos), layer: 'till', sourceRecordId: record, mappingVersion: 1 },
      ])
      await seed([place(item, section(here), 'a2')])
      const unlink = () => seed([{ op: 'unlinkSource', node: { id: item }, link }])
      return { item, unlink }
    }

    it('undo of a name over the POS’s puts back the languages they may, and the rest stays ours', async () => {
      const pos = { bg_BG: 'ДЖИН 50', en_US: 'GIN 50' }
      const { item } = await posItem(pos)
      const filler = await person({ [here]: [...whole, 'menu.item_translate'] })
      const ours = { bg_BG: 'Джин', en_US: 'Gin' }
      const over = { ...set(item, 'name', ours), layer: 'override', basis: pos }
      expect(await filling(filler, [over], item)).toMatchObject({ outcome: { kind: 'saved' } })
      const translator = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      expect(await undoing(translator, await lastRun(item))).toMatchObject({
        restored: 1,
        left: [{ itemId: item, fieldKey: 'name', reason: 'not_allowed' }],
      })
      expect(await held(item, 'name', 'override')).toEqual({ bg_BG: 'Джин' })
      expect(await held(item, 'name', 'till')).toEqual(pos)
    })

    describe('an old name of ours over the POS’s, on an item whose link has ended', () => {
      const ours = { bg_BG: 'Джин', en_US: 'Gin' }
      /** What saving `next` plans there: the old name moves beside what the POS left. */
      const plan = (item: string, next: object) => [
        {
          op: 'clearField',
          node: { id: item },
          fieldKey: 'name',
          layer: 'override',
          scope: 'master',
        },
        set(item, 'name', next),
        set(item, 'description', { en_US: 'Dry' }),
      ]
      const unlinked = async () => {
        const pos = { bg_BG: 'ДЖИН 50' }
        const { item, unlink } = await posItem(pos)
        await seed([{ ...set(item, 'name', ours), layer: 'override', basis: pos }])
        await unlink()
        expect(await held(item, 'name')).toEqual(pos)
        return item
      }
      const translating = () => person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })

      it('a language it does not have goes in, and so do the item’s other values', async () => {
        const item = await unlinked()
        const ops = plan(item, { ...ours, de_DE: 'Der Gin' })
        expect(await filling(await translating(), ops, item)).toMatchObject({
          outcome: { kind: 'saved', notAllowed: true },
        })
        expect(await held(item, 'name', 'override')).toEqual(ours)
        expect(await held(item, 'name')).toEqual({ bg_BG: 'ДЖИН 50', de_DE: 'Der Gin' })
        expect(await held(item, 'description')).toEqual({ en_US: 'Dry' })
      })

      it('a language it has cannot go in under it, and the item’s other values do', async () => {
        const item = await unlinked()
        const ops = plan(item, { ...ours, en_US: 'Dry gin' })
        expect(await filling(await translating(), ops, item)).toMatchObject({
          outcome: { kind: 'saved', changes: [{ fieldKey: 'description' }], notAllowed: true },
        })
        expect(await held(item, 'name', 'override')).toEqual(ours)
        expect(await held(item, 'name')).toEqual({ bg_BG: 'ДЖИН 50' })
      })

      it('the owner’s own undo of one leaves no name lost', async () => {
        const item = await unlinked()
        const owner = await person({ [here]: [...whole, 'menu.item_translate'] })
        await filling(owner, plan(item, { ...ours, en_US: 'Dry gin' }), item)
        expect(await held(item, 'name')).toEqual({ ...ours, en_US: 'Dry gin' })
        expect(await undoing(owner, await lastRun(item))).toMatchObject({ restored: 1, left: [] })
        // Ours is where it shows as before; what the POS called it is in the changelog.
        expect(await held(item, 'name')).toEqual(ours)
        expect(await held(item, 'description')).toBeUndefined()
      })
    })

    /** Whether the list of uploads says this one was undone. */
    const undone = async (runId: string) => {
      const can = seedCan('menu.fill_from_file', world.tenantId, here)
      const runs = await listEnrichmentRuns(world.app, can, menuOf[here] as NodeId)
      return runs.find((run) => run.runId === runId)?.undone
    }

    it('an Undo that left what its person may not change leaves the rest to somebody who may', async () => {
      const before = { bg_BG: 'Преди', en_US: 'Before' }
      await seed([set(mine, 'name', before), set(mine, 'portion', ml(100))])
      const owner = await person({ [here]: [...whole, 'menu.item_translate'] })
      const after = { bg_BG: 'След', en_US: 'After' }
      await filling(owner, [set(mine, 'name', after), set(mine, 'portion', ml(200))])
      const runId = await lastRun(mine)

      const filler = await person({ [here]: ['menu.fill_from_file'] })
      const nothing = await undoing(filler, runId)
      expect(nothing).toMatchObject({ restored: 0, next: null })
      expect(nothing.left.map(({ reason }) => reason)).toEqual(['not_allowed', 'not_allowed'])
      expect(await undone(runId)).toBe(false)

      const translator = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      expect(await undoing(translator, runId)).toMatchObject({ restored: 1, next: null })
      expect(await held(mine, 'name')).toEqual({ ...before, bg_BG: 'След' })
      expect(await undone(runId)).toBe(false)

      expect(await undoing(owner, runId)).toMatchObject({ restored: 1, left: [], next: null })
      expect(await held(mine, 'name')).toEqual(before)
      expect(await held(mine, 'portion')).toEqual(ml(100))
      expect(await undone(runId)).toBe(true)
      expect(await undoOf(owner, runId)).toMatchObject({ error: 'already_undone' })
    })

    it('a second Undo keeps what somebody wrote since in a text the upload only uncovered', async () => {
      const beneath = { bg_BG: 'Джин', en_US: 'Gin' }
      const ours = { bg_BG: 'Сух джин', en_US: 'Dry gin' }
      const owner = await person({ [here]: [...whole, 'menu.item_translate'] })
      const translator = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      /** The upload took ours off; a translator has undone the one language they may change. */
      const halfUndone = async () => {
        const pos = { bg_BG: 'ДЖИН 50', en_US: 'GIN 50' }
        const { item } = await posItem(pos)
        await seed([
          set(item, 'name', beneath),
          { ...set(item, 'name', ours), layer: 'override', basis: pos },
        ])
        const clear = (layer: string) => ({
          op: 'clearField',
          node: { id: item },
          fieldKey: 'name',
          layer,
          scope: 'master',
        })
        await world.owner.query(
          "delete from restro.field_values where node_id = $1 and field_key = 'name' and layer = 'till'",
          [item],
        )
        expect(await filling(owner, [clear('override')], item)).toMatchObject({
          outcome: { kind: 'saved' },
        })
        const runId = await lastRun(item)
        expect(await undoing(translator, runId)).toMatchObject({
          restored: 1,
          left: [{ itemId: item, fieldKey: 'name', reason: 'not_allowed' }],
        })
        expect(await held(item, 'name')).toEqual({ ...beneath, en_US: ours.en_US })
        return { item, runId }
      }
      const edited = await halfUndone()
      const theirs = { bg_BG: 'Тяхно', en_US: ours.en_US }
      await seed([set(edited.item, 'name', theirs)])
      expect(await undoing(owner, edited.runId)).toMatchObject({
        restored: 1,
        left: [{ itemId: edited.item, fieldKey: 'name', reason: 'changed_since' }],
      })
      expect(await held(edited.item, 'name')).toEqual(theirs)

      const untouched = await halfUndone()
      expect(await undoing(owner, untouched.runId)).toMatchObject({ restored: 1, left: [] })
      expect(await held(untouched.item, 'name')).toEqual(ours)
    })

    /** An upload of two batches: `who` gives its first and its last item a name. */
    const longUpload = async (who: Person, sortKey: string, names: readonly [object, object]) => {
      const items = Array.from({ length: ENRICHMENT_UNDO_BATCH + 1 }, () => newId('nd'))
      await seed(items.flatMap((id) => [create(id), place(id, section(here), sortKey)]))
      const scope = { venueId: here, menuId: menuOf[here] as NodeId }
      const run = await startEnrichmentRun(
        world.app,
        world.tenantId,
        { ...scope, itemIds: items, actor: 'system' },
        seedAuthority(world.tenantId, 'fill', { venueId: here }),
      )
      if (!run.ok) throw new Error(run.reason)
      const [first, last] = [items[0], items.at(-1)] as [NodeId, NodeId]
      for (const [itemId, name] of [
        [first, names[0]],
        [last, names[1]],
      ] as const) {
        await writeEnrichment(
          world.app,
          world.tenantId,
          { ...scope, runId: run.runId, itemId, actor: `user:${who.userId}` },
          fillAuthority({ tenantId: world.tenantId, venueId: here, actor: who.actor }),
          () => [set(itemId, 'name', name)] as never,
        )
      }
      return { runId: run.runId, first }
    }

    it('what the first batch left is still known at the last, until somebody puts it back', async () => {
      const owner = await person({ [here]: [...whole, 'menu.item_translate'] })
      const names = [{ bg_BG: 'Ново' }, { en_US: 'New' }] as const
      const { runId, first } = await longUpload(owner, 'a3', names)
      const translator = await person({ [here]: ['menu.fill_from_file', 'menu.item_translate'] })
      const from = ENRICHMENT_UNDO_BATCH
      expect(await undoing(translator, runId)).toMatchObject({
        left: [{ itemId: first, reason: 'not_allowed' }],
        next: from,
      })
      expect(await undoing(translator, runId, from)).toMatchObject({
        restored: 1,
        left: [],
        next: null,
      })
      expect(await undone(runId)).toBe(false)

      // The one who may goes through both batches from the start, and that is the end of it.
      expect(await undoing(owner, runId)).toMatchObject({ restored: 1, left: [], next: from })
      expect(await held(first, 'name')).toBeUndefined()
      expect(await undoing(owner, runId, from)).toMatchObject({ left: [], next: null })
      expect(await undone(runId)).toBe(true)
    })

    it('joining an Undo somebody left halfway, the one who may finishes it', async () => {
      const owner = await person({ [here]: whole })
      const names = [{ bg_BG: 'Ново' }, { bg_BG: 'И това' }] as const
      const { runId, first } = await longUpload(owner, 'a4', names)
      // Their tab was closed after the first batch: that Undo is still open.
      const filler = await person({ [here]: ['menu.fill_from_file'] })
      expect((await undoing(filler, runId)).left).toHaveLength(1)
      expect(await undoing(owner, runId)).toMatchObject({ restored: 1, left: [] })
      expect(await undoing(owner, runId, ENRICHMENT_UNDO_BATCH)).toMatchObject({ next: null })
      expect(await held(first, 'name')).toBeUndefined()
      expect(await undone(runId)).toBe(true)
    })

    it('an item also on another venue’s menu asks there too, and its other values go in', async () => {
      const who = await person({
        [here]: whole,
        [there]: ['menu.fill_from_file', 'menu.item_text'],
      })
      const ops = [set(shared, 'name', { bg_BG: 'Ново' }), set(shared, 'abv', 5)]
      expect(await filling(who, ops, shared)).toMatchObject({
        outcome: { kind: 'saved', changes: [{ fieldKey: 'abv' }], notAllowed: true },
      })
    })

    it('a bulk writer’s authority carries nothing past its own limits, even forced', async () => {
      const who = await person({ [here]: everything })
      const at = { tenantId: world.tenantId, venueId: here, actor: who.actor }
      const ops = [set(mine, 'price', eur(2))]
      for (const authority of [fillAuthority(at), fillUndoAuthority(at)]) {
        await refuses(
          () => write(who, ops, { authority: authority as unknown as Authority<'edit'> }),
          mine,
        )
      }
      const copy = copyAuthority({ ...at, fromVenueId: there }) as unknown as Authority<'edit'>
      await refuses(() => write(who, ops, { authority: copy }), mine)
    })

    it('a copy asks to copy here and to see the menu there', async () => {
      const copy = (who: Person, fromVenueId = there) =>
        importMenu(
          world.app,
          world.tenantId,
          {
            fromVenueId: there,
            fromMenuId: menuOf[there] as NodeId,
            toVenueId: here,
            actor: `user:${who.userId}`,
          },
          copyAuthority({ tenantId: world.tenantId, venueId: here, actor: who.actor, fromVenueId }),
        )
      const menus = async () =>
        (
          await withTenant(world.app, world.tenantId, (tx) =>
            tx.execute(`select id from restro.menus where venue_id = '${here}'`),
          )
        ).rows.length
      const before = await menus()
      const keys = ['menu.see', 'menu.menu_copy'] as const
      for (const at of [{ [here]: keys }, { [here]: ['menu.see'], [there]: keys }] as const) {
        const who = await person(at)
        await expect(copy(who)).rejects.toMatchObject(refused)
      }
      const who = await person({ [here]: keys, [there]: ['menu.see'] })
      // Made for another venue than the one it is used on.
      await expect(copy(who, here)).rejects.toMatchObject(refused)
      expect(await menus()).toBe(before)
      expect(await copy(who)).toMatchObject({ ok: true })
      expect(await menus()).toBe(before + 1)
    })
  })

  it('a Style of the organisation asks nobody of one venue', async () => {
    const authority = (who: Person) =>
      stylesAuthority({ tenantId: world.tenantId, actor: who.actor })
    const who = await person({ [here]: ['menu.see', 'design.edit', 'menu.item_price'] })
    // An item is never the organisation's own to change without a venue.
    await refuses(
      () => write(who, [set(mine, 'price', eur(1))], { authority: authority(who) }),
      mine,
    )
  })
})
