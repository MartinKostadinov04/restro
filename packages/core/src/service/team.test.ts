// The commands and reads of the roles page (D212; the permissions plan, §5 and §7 step 8), on a real
// Postgres as the restro_app role: what a save writes, answers and logs, one role of several given
// and ended, and what a viewer is told. Who may is in `power.test.ts`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { PERMISSION_LIST_VERSION, type PermissionKey } from '../access'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openTeamRows } from '../testing/team-world'
import type { ServiceCommand } from './commands'
import { readPersonPermissions, readTeamRoles } from './index'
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
            cantEditAt: { organization: false, venues: [], others: true },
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
          'roles.edit',
          'calls.see',
        ])
        const viewer = await world.person([viewing, first])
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
