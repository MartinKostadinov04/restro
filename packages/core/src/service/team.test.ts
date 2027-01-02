// The commands and reads of the roles page (D212; the permissions plan, §5 and §7 step 8), on a real
// Postgres as the restro_app role: what a save writes, answers and logs, one role of several given
// and ended, and what a viewer is told. Who may is in `power.test.ts`.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PERMISSION_LIST_VERSION, type PermissionKey } from '../access'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { newPermissionsOfRole } from '../testing/old-permissions/convert'
import { openTeamRows } from '../testing/team-world'
import type { ServiceCommand } from './commands'
import { readPersonPermissions, readStaffSettings, readTeamRoles } from './index'
import { withCommands } from './team-testing'

const openTeamWorld = async (name: string) => withCommands(await openTeamRows(name))
type TeamWorld = Awaited<ReturnType<typeof openTeamWorld>>

type Person = Awaited<ReturnType<TeamWorld['person']>>

describe.skipIf(!hasDatabase)(
  'the roles page’s commands and reads (as the restro_app role)',
  () => {
    let world: TeamWorld
    let first: `vn_${string}`
    let second: `vn_${string}`
    let owner: Person

    beforeAll(async () => {
      world = await openTeamWorld('team')
      first = world.first as `vn_${string}`
      second = world.second as `vn_${string}`
      owner = await world.everywhere('owner')
    })
    afterAll(() => world?.close())

    const save = (
      roleId: `rl_${string}`,
      version: number,
      change: { name?: string; add?: PermissionKey[]; remove?: PermissionKey[]; exactly?: true },
    ): ServiceCommand => ({ type: 'role.save', roleId, version, add: [], remove: [], ...change })
    const roleRow = async (id: string) => {
      const { rows } = await world.owner.query<{
        name: string
        permissions: string[]
        version: number
        catalogue_seen: number
        edited_at: Date | null
      }>(
        'select name, permissions, version, catalogue_seen, edited_at from restro.roles where id = $1',
        [id],
      )
      const [row] = rows
      if (row === undefined) throw new Error('no such role')
      return row
    }

    describe('role.save', () => {
      it('writes ticks and a name together, answers what came along, and one Undo puts it back', async () => {
        const roleId = await world.role(['people.see', 'people.edit', 'people.pin'])
        const held = new Set((await roleRow(roleId)).permissions)
        const answer = await world.accepted(
          save(roleId, 1, { name: 'Front of house', add: ['roles.edit'], remove: ['people.see'] }),
          owner.as,
        )
        const list = (key: string) => {
          const value = answer[key]
          return typeof value === 'string' ? (value.split(',') as PermissionKey[]) : []
        }
        expect(answer).toMatchObject({ roleId, version: 2 })
        expect(list('alsoRemoved').sort()).toEqual(['people.edit', 'people.pin'])
        expect(list('alsoAdded')).toEqual(['roles.see'])
        expect(await roleRow(roleId)).toMatchObject({
          name: 'Front of house',
          permissions: ['roles.see', 'roles.edit'],
          version: 2,
          catalogue_seen: PERMISSION_LIST_VERSION,
        })
        const back = { add: list('removed'), remove: list('added'), exactly: true } as const
        await world.accepted(save(roleId, 2, { ...back }), owner.as)
        expect(new Set((await roleRow(roleId)).permissions)).toEqual(held)
      })

      it('refuses an old version, and ticks that contradict each other, writing nothing', async () => {
        const roleId = await world.role(['people.see'])
        await world.accepted(save(roleId, 1, { add: ['calls.see'] }), owner.as)
        const before = await world.rowsNow()
        expect(
          await world.run(save(roleId, 1, { remove: ['people.see'] }), owner.as),
        ).toMatchObject({
          code: 'role_changed',
        })
        expect(
          await world.run(
            save(roleId, 2, { add: ['people.edit'], remove: ['people.see'] }),
            owner.as,
          ),
        ).toMatchObject({ code: 'invalid_command' })
        expect(await world.rowsNow()).toBe(before)
      })

      it('keeps the Owner role, and the names of the roles Restro ships', async () => {
        const ownerRole = (await world.rows.organizationRole('owner')) as `rl_${string}`
        const admin = (await world.rows.organizationRole('admin')) as `rl_${string}`
        for (const command of [
          save(ownerRole, 1, { remove: ['menu.see'] }),
          save(admin, 1, { name: 'Boss' }),
        ]) {
          expect(await world.run(command, owner.as)).toMatchObject({ code: 'role_read_only' })
        }
        // Any other shipped role is only a starting point.
        await world.accepted(save(admin, 1, { remove: ['people.pin'] }), owner.as)
        expect((await roleRow(admin)).edited_at).not.toBeNull()
        await world.accepted({ type: 'role.reset', roleId: admin }, owner.as)
        expect((await roleRow(admin)).edited_at).toBeNull()
      })

      it('marks the list as seen on any save of an edited role, and writes no more than that', async () => {
        const roleId = await world.role(['people.see'])
        await world.owner.query(
          'update restro.roles set edited_at = now(), catalogue_seen = 1 where id = $1',
          [roleId],
        )
        await world.accepted(save(roleId, 1, {}), owner.as)
        expect(await roleRow(roleId)).toMatchObject({
          version: 1,
          catalogue_seen: PERMISSION_LIST_VERSION,
        })
        expect(await world.logOf('roleId', roleId)).toEqual([])
      })

      it('writes both names in the Log when it renames', async () => {
        const role = await world.role(['calls.see'])
        const { name } = await roleRow(role)
        await world.accepted(save(role, 1, { name: 'Renamed' }), owner.as)
        await world.accepted(save(role, 2, { add: ['menu.see'] }), owner.as)
        const [renamed, ticked] = [
          (await world.logOf('roleId', role)).filter(({ details }) => details.renamed === true),
          (await world.logOf('roleId', role)).filter(({ details }) => details.renamed === false),
        ]
        expect(renamed[0]?.details).toMatchObject({ nameBefore: name, nameAfter: 'Renamed' })
        expect(ticked[0]?.details).not.toHaveProperty('nameBefore')
        // And through the people page's own command, for a role of this venue.
        const own = await world.role(['calls.see'], { venueId: first })
        const old = (await roleRow(own)).name
        await world.accepted(
          { type: 'role.save', roleId: own, version: 1, name: 'Renamed too', add: [], remove: [] },
          owner.as,
        )
        expect((await world.logOf('roleId', own)).at(-1)?.details).toMatchObject({
          nameBefore: old,
          nameAfter: 'Renamed too',
        })
      })

      it('tells the organisation’s Log and every venue it touches what was held before and after', async () => {
        const roleId = await world.role(['people.see'])
        await world.person([roleId, second])
        await world.accepted(save(roleId, 1, { add: ['calls.see'] }), owner.as)
        const entries = await world.logOf('roleId', roleId)
        expect(entries.map(({ venue_id }) => venue_id)).toEqual([null, second])
        for (const { details } of entries) {
          expect(details).toMatchObject({
            added: 'tonight.see,calls.see',
            heldBefore: 'people.see',
            heldAfter: expect.stringContaining('calls.see'),
          })
        }
      })
    })

    describe('a role at a venue that was deleted', () => {
      it('still counts for who may change that person', async () => {
        const gone = await world.thirdVenue()
        const giving = await world.role([
          'people.see',
          'people.give_role',
          'people.edit',
          'people.remove',
          'calls.see',
        ])
        const actor = await world.person([giving, first])
        const calls = await world.role(['calls.see'])
        const more = await world.role(['menu.item_price'])
        const who = await world.person([calls, first], [more, gone.id])
        const rename = { type: 'staff.rename', staffMemberId: who.id, displayName: 'Ana' } as const
        const mayChange = async (viewer: Person) => {
          const answer = await readPersonPermissions(world.app, {
            tenantId: world.tenantId,
            venueId: first,
            actor: viewer.as,
            staffMemberId: who.id,
          })
          return answer.ok ? answer.person.mayChange : answer.code
        }
        const refusedToActor = async () => {
          expect(await world.run(rename, actor.as)).toMatchObject({ code: 'permission_denied' })
          expect(await mayChange(actor)).toBe(false)
        }
        await refusedToActor()
        await gone.remove()
        await refusedToActor()
        expect(await mayChange(owner)).toBe(true)
        await world.accepted(rename, owner.as)
        await gone.bringBack()
        await refusedToActor()
        await gone.remove()
      })

      it('keeps somebody without a role here off the list of whoever may not remove them', async () => {
        const gone = await world.thirdVenue()
        const removing = await world.role(['people.see', 'people.remove', 'calls.see'])
        const here = await world.person([removing, first])
        const everywhere = await world.person([removing, null])
        const calls = await world.role(['calls.see'])
        const who = await world.person([calls, first], [calls, gone.id])
        await gone.remove()
        await world.accepted({ type: 'staff.unassign', staffMemberId: who.id }, owner.as)
        const listed = async (actor: Person) => {
          const input = { tenantId: world.tenantId, venueId: first, actor: actor.as }
          const page = await readStaffSettings(world.app, input)
          const one = await readPersonPermissions(world.app, { ...input, staffMemberId: who.id })
          if (!page.ok) throw new Error(page.code)
          return [page.settings.withoutRole.some(({ id }) => id === who.id), one.ok]
        }
        expect(await listed(here)).toEqual([false, false])
        expect(await listed(everywhere)).toEqual([true, true])
        const remove = { type: 'staff.archive', staffMemberId: who.id } as const
        expect(await world.run(remove, here.as)).toMatchObject({ code: 'permission_denied' })
        await world.accepted(remove, everywhere.as)
      })

      it('counts for who may change that role, which is not deleted while it could return', async () => {
        const gone = await world.thirdVenue()
        const editing = await world.role(['roles.see', 'roles.edit', 'calls.see'])
        const price = await world.role(['menu.see', 'menu.item_price'])
        const actor = await world.person([editing, null], [price, first])
        const shared = await world.role(['calls.see'])
        await world.person([shared, first])
        const there = await world.person([shared, gone.id])
        const before = (await world.holdings()).get(there.id)
        const raise = save(shared, 1, { add: ['menu.item_price'] })
        const shownTo = async (viewer: Person, roleId: string) => {
          const answer = await readTeamRoles(world.app, {
            tenantId: world.tenantId,
            venueId: first,
            actor: viewer.as,
          })
          return answer.ok ? answer.team.roles.find(({ ref }) => ref === roleId) : undefined
        }
        const refusedToActor = async () => {
          expect(await world.run(raise, actor.as)).toMatchObject({ code: 'permission_not_held' })
          const shown = await shownTo(actor, shared)
          expect(shown?.viewer.cantAdd.get('menu.item_price')).toMatchObject({ others: true })
        }
        await refusedToActor()
        await gone.remove()
        await refusedToActor()
        // Nor is anything taken out of it while somebody there holds more.
        await world.rows.holdAtVenue(there.id, gone.id, price)
        const lower = save(shared, 1, { remove: ['calls.see'] })
        expect(await world.run(lower, actor.as)).toMatchObject({ code: 'permission_denied' })
        expect((await shownTo(actor, shared))?.viewer.holderHoldsMore).toBe(true)
        await gone.bringBack()
        await refusedToActor()
        expect((await world.holdings()).get(there.id)).toEqual(
          new Set([...(before ?? []), `${gone.id}|menu.see`, `${gone.id}|menu.item_price`]),
        )
        await gone.remove()
        expect(await shownTo(owner, shared)).toMatchObject({
          people: 1,
          viewer: { cantEditAt: null, holderHoldsMore: false },
        })
        // Nobody has it where they work, and it would be somebody's again.
        const only = await world.role(['calls.see'])
        await world.rows.holdAtVenue(there.id, gone.id, only)
        expect(await world.run({ type: 'role.archive', roleId: only }, owner.as)).toMatchObject({
          code: 'role_in_use',
        })
        expect(await shownTo(owner, only)).toMatchObject({
          people: 0,
          usedAt: { venues: [], others: true },
          viewer: { mayDelete: false },
        })
        await world.accepted(raise, owner.as)
      })

      it('is shown to whoever sees people everywhere, and ended by them', async () => {
        const gone = await world.thirdVenue()
        const calls = await world.role(['calls.see'])
        const more = await world.role(['menu.item_price'])
        const who = await world.person([calls, first], [more, gone.id])
        const all = await world.role([
          'people.see',
          'people.give_role',
          'people.remove',
          'calls.see',
        ])
        const here = await world.person([all, first])
        const everywhere = await world.person([all, null])
        await gone.remove()
        const end: ServiceCommand = {
          type: 'staff.end_role',
          staffMemberId: who.id,
          roleId: more,
          where: [gone.id],
        }
        const read = async (actor: Person) => {
          const answer = await readPersonPermissions(world.app, {
            tenantId: world.tenantId,
            venueId: first,
            actor: actor.as,
            staffMemberId: who.id,
          })
          if (!answer.ok) throw new Error(answer.code)
          return answer.person
        }
        const old = (mayEnd: boolean) => ({
          roleId: more,
          venue: { id: gone.id, name: 'Gone', deleted: true },
          mayEnd,
        })
        const told = await read(here)
        expect(told).toMatchObject({ roles: [{ roleId: calls }], rolesElsewhere: true })
        expect(JSON.stringify(told)).not.toContain(gone.id)
        expect((await read(everywhere)).roles).toMatchObject([{ roleId: calls }, old(false)])
        const answer = await read(owner)
        expect(answer.roles).toMatchObject([{ roleId: calls }, old(true)])
        expect(answer.permissions.map(({ key }) => key)).toEqual(['calls.see'])
        // Held here only, or without what the role contains.
        for (const actor of [here, everywhere]) {
          expect(await world.run(end, actor.as)).toMatchObject({ code: 'permission_denied' })
        }
        await world.accepted(end, owner.as)
        expect((await read(owner)).roles).toMatchObject([{ roleId: calls }])
        // Nobody else's deleted venue is one they may name.
        expect(
          await world.run({ ...end, type: 'staff.give_role' } as ServiceCommand, owner.as),
        ).toMatchObject({ code: 'venue_missing' })
      })
    })

    describe('a permission this version doesn’t know', () => {
      it('stays behind when its role is copied, and its role is given to nobody', async () => {
        const known = newPermissionsOfRole(['alerts.answer'])
        const later = await world.role(known)
        await world.owner.query(
          `update restro.roles set permissions = permissions || '{later.one}' where id = $1`,
          [later],
        )
        for (const command of [
          { type: 'role.duplicate', fromRoleId: later, name: 'Copied' },
        ] as ServiceCommand[]) {
          const { roleId } = await world.accepted(command, owner.as)
          const { permissions } = await roleRow(String(roleId))
          expect(new Set(permissions), command.type).toEqual(new Set(known))
        }
        const who = await world.person([await world.role(['menu.see']), first])
        const device = await world.tablet(first)
        for (const command of [
          { type: 'staff.add', displayName: 'New', roleId: later },
          { type: 'staff.assign', staffMemberId: who.id, roleId: later },
          { type: 'staff.give_role', staffMemberId: who.id, roleId: later, where: [first] },
          { type: 'device.set_role', deviceId: device, roleId: later },
        ] as ServiceCommand[]) {
          expect(await world.run(command, owner.as), command.type).toMatchObject({
            code: 'permission_not_held',
          })
        }
        const answer = await readTeamRoles(world.app, {
          tenantId: world.tenantId,
          venueId: first,
          actor: owner.as,
        })
        expect(answer.ok && answer.team.roles.find(({ ref }) => ref === later)).toMatchObject({
          viewer: { mayGiveAt: [], mayGiveEverywhere: false, cantEditAt: null },
        })
        // Somebody who has one already is still theirs to change.
        const has = await world.person([later, first])
        await world.accepted(
          { type: 'staff.rename', staffMemberId: has.id, displayName: 'Ana' },
          owner.as,
        )
      })
    })

    describe('one role of several', () => {
      it('is given beside the others and ended alone, each with what was held before and after', async () => {
        const calls = await world.role(['calls.see'])
        const bookings = await world.role(['bookings.see'])
        const who = await world.person([calls, first])
        const give = { type: 'staff.give_role', staffMemberId: who.id } as const
        await world.accepted({ ...give, roleId: bookings, where: [first, second] }, owner.as)
        // Again: nothing more.
        await world.accepted({ ...give, roleId: bookings, where: [first] }, owner.as)
        expect((await world.holdings()).get(who.id)).toEqual(
          new Set([`${first}|calls.see`, `${first}|bookings.see`, `${second}|bookings.see`]),
        )
        await world.accepted(
          { type: 'staff.end_role', staffMemberId: who.id, roleId: bookings, where: [first] },
          owner.as,
        )
        expect((await world.holdings()).get(who.id)).toEqual(
          new Set([`${first}|calls.see`, `${second}|bookings.see`]),
        )
        const entries = await world.logOf('staffMemberId', who.id)
        const [a, b] = [first, second].sort()
        expect(entries.map(({ kind, to_state, venue_id }) => [kind, to_state, venue_id])).toEqual([
          ['assignment.changed', 'assigned', null],
          ['assignment.changed', 'assigned', a],
          ['assignment.changed', 'assigned', null],
          ['assignment.changed', 'assigned', b],
          ['assignment.changed', 'ended', null],
          ['assignment.changed', 'ended', first],
        ])
      })

      it('asks for `people.remove` when it was the last one that reached a venue', async () => {
        const calls = await world.role(['calls.see'])
        const giving = await world.role(['people.see', 'people.give_role', 'calls.see'])
        const removing = await world.role(['people.remove'])
        const actor = await world.person([giving, first])
        const who = await world.person([calls, first])
        const end: ServiceCommand = {
          type: 'staff.end_role',
          staffMemberId: who.id,
          roleId: calls,
          where: [first],
        }
        expect(await world.run(end, actor.as)).toMatchObject({ code: 'permission_denied' })
        await world.rows.holdAtVenue(actor.id, first, removing)
        await world.accepted(end, actor.as)
        // Ended already: the same removal.
        await world.accepted(end, actor.as)
        expect((await world.holdings()).has(who.id)).toBe(false)
      })

      it('names only live venues', async () => {
        const calls = await world.role(['calls.see'])
        const who = await world.person([calls, first])
        for (const type of ['staff.give_role', 'staff.end_role'] as const) {
          expect(
            await world.run(
              {
                type,
                staffMemberId: who.id,
                roleId: calls,
                where: [newId('vn') as `vn_${string}`],
              },
              owner.as,
            ),
          ).toMatchObject({ code: 'venue_missing' })
        }
      })
    })

    describe('what a viewer is told', () => {
      const at = (actor: Person['as'], venueId: string = first) => ({
        tenantId: world.tenantId,
        venueId,
        actor,
      })
      const rolesFor = async (actor: Person['as'], venueId?: string) => {
        const answer = await readTeamRoles(world.app, at(actor, venueId))
        if (!answer.ok) throw new Error(answer.code)
        return answer.team
      }

      it('lists the roles with where each is used, by the places the viewer sees', async () => {
        const used = await world.role(['calls.see'])
        await world.person([used, first], [used, second])
        await world.person([used, second])
        const all = (await rolesFor(owner.as)).roles.find(({ ref }) => ref === used)
        expect(all).toMatchObject({
          people: 2,
          usedAt: {
            organization: false,
            venues: [
              { id: first, name: 'Club' },
              { id: second, name: 'Second' },
            ],
            others: false,
          },
          viewer: { cantEditAt: null, holderHoldsMore: false, mayGiveEverywhere: true },
        })
        const viewing = await world.role(['people.see', 'roles.see', 'roles.edit', 'calls.see'])
        const viewer = await world.person([viewing, first])
        const seen = await rolesFor(viewer.as)
        const one = seen.roles.find(({ ref }) => ref === used)
        expect(one).toMatchObject({
          people: 1,
          usedAt: { venues: [{ id: first, name: 'Club' }], others: true },
          viewer: {
            cantEditAt: { organization: true, venues: [], others: false },
            holderHoldsMore: true,
            mayGiveAt: [],
            mayDelete: false,
          },
        })
        // Nothing they are told names the venue they don't see.
        expect(JSON.stringify(seen.roles)).not.toContain(second)
        expect(one?.viewer.cantAdd.get('people.pin')).toEqual({
          organization: false,
          venues: [{ id: first, name: 'Club' }],
          others: true,
        })
      })

      it('says no where the command says no, and yes where it goes through', async () => {
        const used = await world.role(['calls.see'])
        const holder = await world.person([used, first])
        const viewing = await world.role([
          'people.see',
          'people.give_role',
          'roles.see',
          'calls.see',
        ])
        const editing = await world.role(['roles.see', 'roles.edit'])
        const viewer = await world.person([viewing, first], [editing, null])
        const roleOf = async () => {
          const one = (await rolesFor(viewer.as)).roles.find(({ ref }) => ref === used)
          if (one === undefined) throw new Error('not listed')
          return one
        }
        const { viewer: may, version } = await roleOf()
        expect(may.cantAdd.has('people.see')).toBe(false)
        expect(may.cantAdd.has('people.pin')).toBe(true)
        expect(may.mayGiveAt).toEqual([first])
        expect(
          await world.run(save(used, version, { add: ['people.pin'] }), viewer.as),
        ).toMatchObject({ code: 'permission_not_held' })
        await world.accepted(save(used, version, { add: ['people.see'] }), viewer.as)
        await world.rows.holdAtVenue(holder.id, second, await world.role(['menu.see']))
        const now = await roleOf()
        expect(now.viewer.holderHoldsMore).toBe(true)
        expect(
          await world.run(save(used, now.version, { remove: ['people.see'] }), viewer.as),
        ).toMatchObject({ code: 'permission_denied' })
      })

      it('shows a person’s permissions with the role and the place of each', async () => {
        const calls = await world.role(['calls.see'])
        const both = await world.role(['calls.see', 'org_people.see'])
        const who = await world.person([calls, first], [both, null], [both, second])
        const answer = await readPersonPermissions(world.app, {
          ...at(owner.as),
          staffMemberId: who.id,
        })
        if (!answer.ok) throw new Error(answer.code)
        const { person } = answer
        expect(person).toMatchObject({ id: who.id, mayChange: true, rolesElsewhere: false })
        const from = (key: PermissionKey) =>
          new Set(
            person.permissions
              .find((one) => one.key === key)
              ?.from.map(({ roleId, venueId }) => `${roleId}|${venueId}`),
          )
        expect(from('calls.see')).toEqual(
          new Set([`${calls}|${first}`, `${both}|null`, `${both}|${second}`]),
        )
        // One for the whole organisation counts only from a role given so.
        expect(from('org_people.see')).toEqual(new Set([`${both}|null`]))
      })

      it('says of roles at venues the viewer doesn’t see only that there are some', async () => {
        const calls = await world.role(['calls.see'])
        const hidden = await world.role(['menu.see'], { venueId: second })
        const who = await world.person([calls, first], [hidden, second])
        const elsewhere = await world.person([hidden, second])
        const viewing = await world.role(['people.see', 'roles.see'])
        const viewer = await world.person([viewing, first])
        const read = (staffMemberId: string) =>
          readPersonPermissions(world.app, { ...at(viewer.as), staffMemberId })
        const answer = await read(who.id)
        expect(answer).toMatchObject({
          ok: true,
          person: { rolesElsewhere: true, mayChange: false, roles: [{ roleId: calls }] },
        })
        expect(JSON.stringify(answer)).not.toContain(hidden)
        expect(JSON.stringify(answer)).not.toContain(second)
        expect(await read(elsewhere.id)).toEqual({ ok: false, code: 'staff_missing' })
        const team = await rolesFor(viewer.as)
        expect(team.rolesElsewhere).toBe(true)
        expect(team.roles.some(({ ref }) => ref === hidden)).toBe(false)
      })

      it('shows this venue’s own roles to whoever sees roles and no people, and counts nobody', async () => {
        const own = await world.role(['calls.see'], { venueId: first })
        const shared = await world.role(['calls.see'])
        await world.person([own, first], [shared, null])
        const gone = await world.thirdVenue()
        await world.role(['menu.see'], { venueId: gone.id })
        await gone.remove()
        const alone = await world.person([await world.role(['roles.see', 'roles.edit']), first])
        const team = await rolesFor(alone.as)
        const shown = (ref: string) => team.roles.find((role) => role.ref === ref)
        expect(shown(own)).toMatchObject({
          onlyAt: first,
          people: 0,
          usedAt: { venues: [{ id: first, name: 'Club' }], others: false },
          viewer: { holderHoldsMore: true },
        })
        expect(shown(shared)).toMatchObject({ people: 0, usedAt: { organization: true } })
        expect(JSON.stringify(team.roles)).not.toContain(second)
      })

      it('says there are roles elsewhere only of live venues', async () => {
        const lone = await openTeamWorld('team-lone')
        try {
          const boss = await lone.everywhere('owner')
          const here = await lone.person([await lone.role(['roles.see']), lone.first])
          const gone = await lone.thirdVenue()
          await lone.role(['menu.see'], { venueId: gone.id })
          const elsewhere = async (actor: Person['as']) => {
            const answer = await readTeamRoles(lone.app, {
              tenantId: lone.tenantId,
              venueId: lone.first,
              actor,
            })
            return answer.ok && answer.team.rolesElsewhere
          }
          expect(await elsewhere(here.as)).toBe(true)
          expect(await elsewhere(boss.as)).toBe(false)
          await gone.remove()
          expect(await elsewhere(here.as)).toBe(false)
          expect(await elsewhere(boss.as)).toBe(false)
        } finally {
          await lone.close()
        }
      })

      it('counts no tablet on a default role nobody has made yet', async () => {
        const lone = await openTeamWorld('team-tablet')
        try {
          const boss = await lone.everywhere('owner')
          const device = await lone.tablet(lone.first)
          await lone.owner.query(
            'update restro.shared_devices set role_id = null, role_holder = null where id = $1',
            [device],
          )
          const answer = await readTeamRoles(lone.app, {
            tenantId: lone.tenantId,
            venueId: lone.first,
            actor: boss.as,
          })
          if (!answer.ok) throw new Error(answer.code)
          const unmade = answer.team.roles.filter(({ ref }) => !ref.startsWith('rl_'))
          expect(unmade.length).toBeGreaterThan(0)
          expect(unmade.map(({ tablets }) => tablets)).toEqual(unmade.map(() => 0))
        } finally {
          await lone.close()
        }
      })

      it('tells of a person without a role only where the Staff page lists them', async () => {
        const calls = await world.role(['calls.see'])
        const who = await world.person([calls, first])
        await world.accepted(
          { type: 'staff.end_role', staffMemberId: who.id, roleId: calls, where: [first] },
          owner.as,
        )
        const sees = await world.person([await world.role(['people.see']), first])
        const less = await world.person([await world.role(['people.see', 'people.remove']), first])
        const removes = await world.person([
          await world.role(['people.see', 'people.remove', 'calls.see']),
          first,
        ])
        const read = (actor: Person['as'], venueId?: string) =>
          readPersonPermissions(world.app, { ...at(actor, venueId), staffMemberId: who.id })
        for (const actor of [sees, less]) {
          expect(await read(actor.as)).toEqual({ ok: false, code: 'staff_missing' })
        }
        for (const actor of [removes, owner]) {
          expect(await read(actor.as)).toMatchObject({
            ok: true,
            person: { id: who.id, roles: [] },
          })
        }
      })

      it('refuses somebody without the permission to see, and a venue that isn’t there', async () => {
        const nobody = await world.person([await world.role(['calls.see']), first])
        expect(await readTeamRoles(world.app, at(nobody.as))).toEqual({
          ok: false,
          code: 'permission_denied',
        })
        expect(
          await readPersonPermissions(world.app, { ...at(nobody.as), staffMemberId: nobody.id }),
        ).toEqual({ ok: false, code: 'permission_denied' })
        expect(await readTeamRoles(world.app, at(owner.as, 'vn_nowhere'))).toEqual({
          ok: false,
          code: 'venue_missing',
        })
      })
    })
  },
)
