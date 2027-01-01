// The one sentence the rules of §5 come down to (D212; the permissions plan): after any change to
// people or roles that was accepted, nobody has gained anything, at any place, that the person who
// made the change did not hold there; nobody has lost anything to somebody who holds less than they
// do; and owners come and go only by an owner. Random people with random roles make random changes on
// a real Postgres, and what everybody holds is read from the rows by the tests' own account.
import { randomUUID } from 'node:crypto'

import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type PermissionKey, withNeeds } from '../access'
import { hasDatabase } from '../apply/test-database'
import { type Account, type Holdings, openTeamRows } from '../testing/team-world'
import type { ServiceCommand } from './commands'
import type { OrganizationCommand } from './organization'
import { withCommands } from './team-testing'

const openTeamWorld = async (name: string) => withCommands(await openTeamRows(name))
type TeamWorld = Awaited<ReturnType<typeof openTeamWorld>>

const RUNS = 12
const PEOPLE = 6
const ROLES = 6

/** Enough of the list to be allowed something and to lack something. */
const KEYS = withNeeds([
  'people.edit',
  'people.give_role',
  'people.remove',
  'people.pin',
  'people.phone',
  'roles.edit',
  'devices.add',
  'org_people.give',
  'menu.item_price',
  'calls.answer',
]) as [PermissionKey, ...PermissionKey[]]

const nat = (below: number) => fc.nat(below - 1)
const keys = fc.oneof(fc.subarray(KEYS), fc.constant(KEYS))
const where = fc.constantFrom('first', 'second', 'both', 'organization')
const place = fc.constantFrom('first', 'second', 'organization')

const setUp = fc.record({
  roles: fc.array(fc.record({ keys, at: fc.constantFrom('first', null, null) }), {
    minLength: ROLES,
    maxLength: ROLES,
  }),
  people: fc.array(
    fc.array(fc.record({ role: nat(ROLES), at: place }), { minLength: 1, maxLength: 3 }),
    { minLength: PEOPLE, maxLength: PEOPLE },
  ),
})

const change = fc.record({
  /** One more than there are people: the owner. */
  actor: nat(PEOPLE + 1),
  at: fc.constantFrom('first', 'second'),
  what: fc.constantFrom(
    'save',
    'save',
    'update',
    'reset',
    'duplicate',
    'copy',
    'add',
    'assign',
    'unassign',
    'give',
    'give',
    'end',
    'archive',
    'tablet',
    'owner.add',
    'owner.remove',
  ),
  target: nat(PEOPLE + 1),
  role: nat(ROLES + 2),
  where,
  add: fc.subarray(KEYS, { maxLength: 3 }),
  remove: fc.subarray(KEYS, { maxLength: 3 }),
})
type Change = typeof change extends fc.Arbitrary<infer T> ? T : never

describe.skipIf(!hasDatabase)('any change to people and roles (as the restro_app role)', () => {
  let world: TeamWorld
  beforeAll(async () => {
    world = await openTeamWorld('power-random')
  })
  afterAll(() => world?.close())

  const covers = (held: Holdings, wanted: Iterable<string>) => {
    const missing = [...wanted].filter((one) => !held.has(one))
    return { covered: missing.length === 0, missing }
  }

  it('gives nobody what its maker did not hold there, and takes nothing from who holds more', async () => {
    let went = 0
    await fc.assert(
      fc.asyncProperty(
        setUp,
        fc.array(change, { minLength: 25, maxLength: 25 }),
        async (start, changes) => {
          const { first, second } = world
          const venueOf = { first, second, organization: null } as const
          const wheres = {
            first: [first],
            second: [second],
            both: [first, second],
            organization: 'organization',
          } as const
          const roleIds: `rl_${string}`[] = []
          for (const { keys: held, at } of start.roles) {
            roleIds.push(await world.role(held, { venueId: at === null ? null : first }))
          }
          const people: { id: `sm_${string}`; userId: string; as: Account }[] = []
          for (const given of start.people) {
            people.push(
              await world.person(
                ...given.flatMap(({ role, at }, n) => {
                  const roleId = roleIds[role]
                  const here = start.roles[role]?.at === null ? venueOf[at] : first
                  const again = given.slice(0, n).some((one) => one.role === role && one.at === at)
                  return roleId === undefined || again ? [] : [[roleId, here] as const]
                }),
              ),
            )
          }
          people.push(await world.everywhere('owner'))
          const device = await world.tablet(first)
          // The two default roles by name, as today's page sends them.
          const refs = [...roleIds, 'staff', 'manager'] as const

          for (const one of changes) {
            const actor = people[one.actor]
            const target = people[one.target]
            const roleId = refs[one.role]
            if (actor === undefined || target === undefined || roleId === undefined) continue
            const command = commandOf(one, {
              staffMemberId: target.id,
              userId: target.userId,
              roleId,
              version: await versionOf(roleId),
              where: wheres[one.where] as never,
              device,
            })
            const before = await world.holdings()
            const rows = await world.rowsNow()
            const result = command.type.startsWith('owner.')
              ? await world.runWide(command as OrganizationCommand, actor.as)
              : await world.run(command as ServiceCommand, actor.as, {
                  venueId: venueOf[one.at],
                })
            const said = JSON.stringify({ command, result })
            if (result.status !== 'accepted') {
              expect(await world.rowsNow(), said).toBe(rows)
              continue
            }
            const after = await world.holdings()
            const theirs = before.get(actor.id) ?? new Set()
            for (const who of new Set([...before.keys(), ...after.keys()])) {
              const had = before.get(who) ?? new Set<string>()
              const has = after.get(who) ?? new Set<string>()
              const gained = [...has].filter((held) => !had.has(held))
              const lost = [...had].filter((held) => !has.has(held))
              if (gained.length + lost.length > 0) went += 1
              expect(covers(theirs, gained), `${who} gained: ${said}`).toMatchObject({
                covered: true,
              })
              // A tablet is nobody: whoever may, takes it off its role (`devices.add`).
              if (lost.length > 0 && who !== device) {
                expect(covers(theirs, had), `${who} lost: ${said}`).toMatchObject({ covered: true })
              }
            }
          }
        },
      ),
      { numRuns: RUNS, endOnFailure: true },
    )
    // Or everything was refused, and nothing was shown.
    expect(went).toBeGreaterThan(20)
  }, 180_000)

  async function versionOf(roleId: string): Promise<number> {
    const { rows } = await world.owner.query<{ version: number }>(
      'select version from restro.roles where id = $1',
      [roleId],
    )
    return rows[0]?.version ?? 1
  }

  function commandOf(
    one: Change,
    at: {
      staffMemberId: `sm_${string}`
      userId: string
      roleId: `rl_${string}` | 'staff' | 'manager'
      version: number
      where: 'organization' | `vn_${string}`[]
      device: `dv_${string}`
    },
  ): ServiceCommand | OrganizationCommand {
    const { staffMemberId, roleId, version } = at
    const name = `Role ${randomUUID().slice(0, 8)}`
    switch (one.what) {
      case 'save':
        return { type: 'role.save', roleId, version, add: one.add, remove: one.remove }
      case 'update':
        return { type: 'role.update', roleId, permissions: ['settings.roles', 'alerts.answer'] }
      case 'reset':
        return { type: 'role.reset', roleId }
      case 'duplicate':
        return { type: 'role.duplicate', fromRoleId: roleId, name }
      case 'copy':
        return { type: 'role.copy', fromRoleId: roleId, name }
      case 'add':
        return { type: 'staff.add', displayName: name, roleId }
      case 'assign':
        return { type: 'staff.assign', staffMemberId, roleId }
      case 'unassign':
        return { type: 'staff.unassign', staffMemberId }
      case 'give':
        return { type: 'staff.give_role', staffMemberId, roleId, where: at.where }
      case 'end':
        return {
          type: 'staff.end_role',
          staffMemberId,
          roleId: roleId.startsWith('rl_') ? (roleId as `rl_${string}`) : 'rl_none',
          where: at.where,
        }
      case 'archive':
        return { type: 'staff.archive', staffMemberId }
      case 'tablet':
        return { type: 'device.set_role', deviceId: at.device, roleId }
      case 'owner.add':
        return { type: 'owner.add', userId: at.userId, displayName: 'Somebody' }
      case 'owner.remove':
        return { type: 'owner.remove', staffMemberId }
    }
  }
})
