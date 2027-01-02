// A second look at who may act, beside the tests of each command (D212): what a write says about who
// made it, a menu copied by somebody who may only copy, and what the tablet keeps of a person.
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { PermissionKey } from '../access'
import { seedAuthority } from '../access/seed-authority'
import { apply } from '../apply/apply'
import { createMenu, importMenu } from '../apply/menus'
import { publishMenu, rejectHeld, requestPublish, rollbackTo } from '../apply/publish'
import { hasDatabase, testSlug } from '../apply/test-database'
import type { ChangeSet } from '../change-set'
import { newId } from '../ids'
import { prepareMenu, prepareVenue } from '../testing/prepare-venue'
import { openTeamRows } from '../testing/team-world'
import { copyAuthority, placeAuthority } from './access/authority'
import { applyService } from './apply-service'
import { readNight } from './night-read'
import { readStaffSettings } from './staff-read'
import { readTeamRoles } from './team-read'
import { withCommands } from './team-testing'

const SOMEBODY_ELSE = 'user:somebody_else'

async function openWorld(name: string) {
  return withCommands(await openTeamRows(name))
}

describe.skipIf(!hasDatabase)('a second look (as the restro_app role)', () => {
  let world: Awaited<ReturnType<typeof openWorld>>
  beforeAll(async () => {
    world = await openWorld('second-look')
  }, 60_000)
  afterAll(() => world?.close())

  /** Somebody who holds exactly these at the first venue. */
  const holding = async (...keys: PermissionKey[]) =>
    world.person([await world.role(keys), world.first])
  const query = async <Row>(text: string, values: unknown[]) =>
    (await world.owner.query(text, values)).rows as Row[]

  describe('what a decision on a version says about who made it', () => {
    async function versions() {
      const { id: venueId } = await prepareVenue(world.app, world.tenantId, {
        name: 'Versions',
        slug: testSlug('look'),
      })
      const { id: menuId } = await prepareMenu(world.app, world.tenantId, venueId)
      const by = await world.person([
        await world.role(['publish.see', 'publish.back', 'publish.held']),
        venueId,
      ])
      const [section, item] = [newId('nd'), newId('nd')]
      const node = { op: 'createNode', status: 'active' } as const
      const set = (id: string, fieldKey: string, value: unknown) => ({
        ...{ op: 'setField', node: { id }, layer: 'manual', scope: 'master', fieldKey, value },
      })
      const applied = await apply(
        world.app,
        world.tenantId,
        {
          ...{ id: newId('cs'), source: 'manual', jobId: newId('jb'), actor: 'system' },
          observedAt: new Date().toISOString(),
          ops: [
            { ...node, id: section, nodeType: 'section', parent: { id: menuId }, sortKey: 'end' },
            { ...node, id: item, nodeType: 'item', parent: null },
            set(section, 'title', { bg_BG: 'Коктейли' }),
            { op: 'setPlacement', item: { id: item }, section: { id: section }, sortKey: 'end' },
            set(item, 'name', { bg_BG: 'Негрони' }),
            set(item, 'price', { amount_minor: 500, currency: 'EUR' }),
            set(item, 'allergens', []),
          ],
        } as ChangeSet,
        seedAuthority(world.tenantId),
      )
      expect(applied.rejected).toEqual([])
      const publish = async (name: string) => {
        await query('update restro.venues set name = $1 where id = $2', [name, venueId])
        const { snapshot } = await publishMenu(
          world.app,
          seedAuthority(world.tenantId, 'publish'),
          { menuId, venueId, reason: 'manual', actor: 'system' },
        )
        return snapshot.id
      }
      const older = await publish('Club of before')
      await publish('Club of now')
      const held = newId('sn')
      await query(
        `insert into restro.snapshots (id, tenant_id, menu_id, venue_id, version, hash, status, reason, actor, body, held_reason)
         values ($1, $2, $3, $4, 3, $5, 'held', 'auto_sync', 'system', '{}', '{}')`,
        [held, world.tenantId, menuId, venueId, '3'.repeat(64)],
      )
      const authority = placeAuthority({
        tenantId: world.tenantId,
        venueId,
        actor: by.as,
        signedInAt: new Date(),
      })
      const decide = (snapshotId: string) => ({
        menuId: menuId as never,
        venueId: venueId as never,
        snapshotId: snapshotId as never,
      })
      return { authority, decide, older, held, menuId, venueId, person: `user:${by.userId}` }
    }

    it('turning down a held one names whoever holds the proof', async () => {
      const { authority, decide, held, person } = await versions()
      expect(await rejectHeld(world.app, authority, decide(held))).toMatchObject({
        decidedBy: person,
      })
      const [row] = await query<{ decided_by: string }>(
        'select decided_by from restro.snapshots where id = $1',
        [held],
      )
      expect(row?.decided_by).toBe(person)
    })

    it('and so does going back to an older one', async () => {
      const { authority, decide, older, person } = await versions()
      const { record } = await rollbackTo(world.app, authority, decide(older))
      const rows = await query<{ actor: string }>(
        'select actor from restro.snapshots where id = $1',
        [record?.id],
      )
      expect(rows).toEqual([{ actor: person }])
    })

    it('and so does a publish that is only asked for', async () => {
      const { menuId, venueId } = await versions()
      const { as, userId } = await world.person([
        await world.role(['publish.see', 'publish.now']),
        venueId,
      ])
      const authority = placeAuthority({
        tenantId: world.tenantId,
        venueId,
        actor: as,
        signedInAt: new Date(),
      })
      const authors: string[] = []
      await requestPublish(world.app, authority, { menuId, venueId }, async (_, author) => {
        authors.push(author)
      })
      expect(authors).toEqual([`user:${userId}`])
    })
  })

  it('a menu is copied only from a venue where the person may see it', async () => {
    const maker = await world.person([
      await world.role(['menu.see', 'menu.menu_edit']),
      world.second,
    ])
    const source = await createMenu(
      world.app,
      placeAuthority({
        tenantId: world.tenantId,
        venueId: world.second,
        actor: maker.as,
        signedInAt: undefined,
      }),
      { venueId: world.second, name: 'Source' },
    )
    if (!source.ok) throw new Error(source.reason)
    const copy = (person: Awaited<ReturnType<typeof holding>>, actor = `user:${person.userId}`) =>
      importMenu(
        world.app,
        world.tenantId,
        {
          fromVenueId: world.second,
          fromMenuId: source.menu.id,
          toVenueId: world.first,
          actor,
        },
        copyAuthority({
          tenantId: world.tenantId,
          venueId: world.first,
          fromVenueId: world.second,
          actor: person.as,
          signedInAt: undefined,
        } as never),
      )
    const copies = await world.role(['menu.see', 'menu.menu_copy'])
    const hereOnly = await world.person([copies, world.first])
    await expect(copy(hereOnly)).rejects.toThrow()
    const both = await world.person(
      [copies, world.first],
      [await world.role(['menu.see']), world.second],
    )
    await expect(copy(both, SOMEBODY_ELSE)).rejects.toThrow()
    expect(await copy(both)).toMatchObject({ ok: true })
  })

  it('counts the night’s money only in a role that has the tips, a stored one too', async () => {
    const roleId = await world.role(['records.night', 'records.money'])
    const { as } = await world.person([roleId, world.first])
    const at = { tenantId: world.tenantId, venueId: world.first, signedInAt: new Date() }
    const read = async () => {
      const answer = await readNight(world.app, { ...at, actor: as })
      if (!answer.ok) throw new Error(answer.code)
      return { money: answer.night.money !== null, tips: answer.night.full }
    }
    expect(await read()).toEqual({ money: false, tips: false })

    const owner = (await world.everywhere('owner')).as
    const shown = async () => {
      const answer = await readTeamRoles(world.app, { ...at, actor: owner })
      if (!answer.ok) throw new Error(answer.code)
      return answer.team.roles.find(({ ref }) => ref === roleId)?.permissions
    }
    expect(await shown()).toEqual(['records.night'])
    const save = (version: number, add: PermissionKey[], remove: PermissionKey[] = []) =>
      world.accepted({ type: 'role.save', roleId, version, add, remove } as never, owner)
    const stored = async () =>
      (
        await query<{ permissions: string[] }>(
          'select permissions from restro.roles where id = $1',
          [roleId],
        )
      )[0]?.permissions
    await save(1, ['records.past'])
    expect(await stored()).toEqual(['records.night', 'records.past'])

    // Together from here on: the money brings the tips, and goes with them.
    await save(2, ['records.money'])
    expect(await read()).toEqual({ money: true, tips: true })
    await save(3, [], ['records.tips'])
    expect(await stored()).toEqual(['records.night', 'records.past'])
    expect(await read()).toEqual({ money: false, tips: false })
  })

  it('compares two people with one such stored role as equals', async () => {
    const roleId = await world.role([
      ...(['people.see', 'people.edit', 'people.pin', 'people.give_role'] as const),
      ...(['devices.see', 'devices.add', 'roles.see', 'records.night', 'records.money'] as const),
    ])
    const plain = await world.role(['records.night', 'records.money'])
    const [one, other] = [
      await world.person([roleId, world.first]),
      await world.person([roleId, world.first]),
    ]
    const staffMemberId = other.id
    await world.accepted({ type: 'staff.rename', staffMemberId, displayName: 'Two' }, one.as)
    await world.accepted({ type: 'pin.reset', staffMemberId }, one.as)
    await world.accepted({ type: 'pin.reset_many', staffMemberIds: [staffMemberId] }, one.as)
    await world.accepted({ type: 'staff.add', displayName: 'Three', roleId }, one.as)
    const third = (await world.person([plain, world.first])).id
    await world.accepted({ type: 'staff.assign', staffMemberId: third, roleId }, one.as)
    await world.accepted(
      {
        type: 'staff.give_role',
        staffMemberId: third,
        roleId: plain,
        where: [world.first as never],
      },
      one.as,
    )
    const deviceId = await world.tablet(world.first)
    await world.accepted({ type: 'device.set_role', deviceId, roleId: plain }, one.as)

    const at = { tenantId: world.tenantId, venueId: world.first, signedInAt: new Date() }
    const answer = await readStaffSettings(world.app, { ...at, actor: one.as })
    if (!answer.ok) throw new Error(answer.code)
    const { coveredPeople, coveredRoles, tabletRoles, roles } = answer.settings
    expect(coveredPeople.has(staffMemberId)).toBe(true)
    expect([...coveredRoles]).toEqual(expect.arrayContaining([roleId, plain]))
    expect(tabletRoles.map(({ ref }) => ref)).toContain(plain)
    expect(roles.find(({ id }) => id === plain)?.permissions).toEqual(['records.night'])
  })

  /** A PIN of theirs, set a while ago. */
  const havePin = (staffMemberId: string) =>
    query(
      `update restro.staff_members set pin_hmac = $2, pin_sealed = 'sealed',
              pin_set_at = now() - interval '1 hour' where id = $1`,
      [staffMemberId, randomUUID().replaceAll('-', '').repeat(2)],
    )

  async function aTable(): Promise<string> {
    const [area, table] = [newId('ar'), newId('tb')]
    await query(
      `insert into restro.areas (id, tenant_id, venue_id, name, sort_key) values ($1, $2, $3, $1, 'a0')`,
      [area, world.tenantId, world.first],
    )
    await query(
      `insert into restro.tables (id, tenant_id, venue_id, area_id, name, sort_key) values ($1, $2, $3, $4, $1, 'a0')`,
      [table, world.tenantId, world.first, area],
    )
    return table
  }

  it('answers the same for a table that is there and one that is not, to somebody with no role here', async () => {
    const nobody = await world.person()
    const open = async (tableId: string) => {
      const result = await world.run({ type: 'table.open', tableId } as never, nobody.as)
      return result.status === 'refused' ? result.code : result.status
    }
    expect(await open(newId('tb'))).toBe(await open(await aTable()))
  })

  it.each(['staff.archive', 'staff.unassign'] as const)(
    'the tablet opens nothing for the person whose PIN it still has, once %s went through',
    async (type) => {
      const deviceId = await world.tablet(world.first)
      const [device] = await query<{ session_id: string }>(
        'select session_id from restro.shared_devices where id = $1',
        [deviceId],
      )
      const person = await holding('tonight.see', 'tonight.table_open')
      await havePin(person.id)
      await query(
        'update restro.shared_devices set person_staff_member_id = $1, person_at = now() where id = $2',
        [person.id, deviceId],
      )
      const open = async () =>
        (
          await applyService(world.app, { type: 'table.open', tableId: await aTable() } as never, {
            tenantId: world.tenantId,
            venueId: world.first,
            origin: 'staff',
            actor: { kind: 'staff', staffMemberId: person.id, sessionId: device?.session_id ?? '' },
            jobId: randomUUID(),
          })
        ).result
      // Past the permission: no hours are set here.
      expect(await open()).toMatchObject({ code: 'outside_hours' })
      await world.accepted(
        { type, staffMemberId: person.id } as never,
        (await world.everywhere('owner')).as,
      )
      expect(await open()).toMatchObject({
        code: type === 'staff.archive' ? 'actor_unknown' : 'permission_denied',
      })
    },
  )
})
