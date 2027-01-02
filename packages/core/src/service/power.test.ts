// Who may change whom (D212; the permissions plan, §5), on a real Postgres as the restro_app role:
// every command that acts on a person, a role or a tablet, against everybody who must be refused,
// and the cases where two changes meet. What everybody holds is read from the rows by the tests' own
// account (`testing/team-world.ts`). The random cases are in `power-random.test.ts`.
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { type PermissionKey, SHIPPED_ROLES, shippedRole } from '../access'
import { hasDatabase } from '../apply/test-database'
import { openTeamRows } from '../testing/team-world'
import { newPermissionsOfRole } from './access'
import { SERVICE_COMMANDS, type ServiceCommand } from './commands'
import {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  deviceCodeHash,
  deviceCodeSelector,
  generateDeviceCode,
} from './device-pairing'
import { applyService, readStaffSettings, readTonight } from './index'
import { ORGANIZATION_COMMANDS } from './organization/commands'
import { withCommands } from './team-testing'

const openTeamWorld = async (name: string) => withCommands(await openTeamRows(name))
type TeamWorld = Awaited<ReturnType<typeof openTeamWorld>>

type Type = ServiceCommand['type']
type Person = Awaited<ReturnType<TeamWorld['person']>>

const MANAGING = [
  'people.see',
  'people.edit',
  'people.give_role',
  'people.remove',
  'people.pin',
  'people.phone',
  'roles.see',
  'roles.edit',
  'devices.see',
  'devices.add',
  'devices.remove',
  'tonight.see',
  'calls.see',
] as const satisfies readonly PermissionKey[]

/**
 * The commands that touch a person, and what each sends for one. A new command whose fields name a
 * person fails the first test below until it is here, and with that is asked everything the others
 * are.
 */
const ON_A_PERSON: Partial<Record<Type, (who: Person, role: `rl_${string}`) => ServiceCommand>> = {
  'staff.rename': ({ id }) => ({
    type: 'staff.rename',
    staffMemberId: id,
    displayName: 'Another name',
  }),
  'staff.assign': ({ id }, roleId) => ({ type: 'staff.assign', staffMemberId: id, roleId }),
  'staff.unassign': ({ id }) => ({ type: 'staff.unassign', staffMemberId: id }),
  'staff.archive': ({ id }) => ({ type: 'staff.archive', staffMemberId: id }),
  'staff.link_account': ({ id }) => ({
    type: 'staff.link_account',
    staffMemberId: id,
    userId: null,
  }),
  'staff.link_telegram': ({ id }) => ({
    type: 'staff.link_telegram',
    staffMemberId: id,
    telegramUserId: null,
  }),
  'staff.give_role': ({ id }, roleId) => ({
    type: 'staff.give_role',
    staffMemberId: id,
    roleId,
    where: 'organization',
  }),
  'staff.end_role': ({ id }, roleId) => ({
    type: 'staff.end_role',
    staffMemberId: id,
    roleId,
    where: 'organization',
  }),
  'pin.reset': ({ id }) => ({ type: 'pin.reset', staffMemberId: id }),
  'pin.reset_many': ({ id }) => ({ type: 'pin.reset_many', staffMemberIds: [id] }),
  'pin.reveal': ({ id }) => ({ type: 'pin.reveal', staffMemberIds: [id] }),
  'phone.code_issue': ({ id }) => ({
    type: 'phone.code_issue',
    staffMemberId: id,
    selector: deviceCodeSelector(generateDeviceCode()),
    codeHash: 'c'.repeat(64),
  }),
}

/** Only somebody without an account of their own gets a code for their phone (#1280). */
const madeFor = (world: TeamWorld, type: Type) =>
  type === 'phone.code_issue' ? world.withoutAccount : world.person

/** Named here because they only look like it, each with why the comparison isn't theirs. */
const NOT_ON_A_PERSON: readonly Type[] = [
  // The worker's, for a link the web app made after asking `refusalToLinkTelegram`.
  'telegram.link',
]

/** The commands that change a role or who has one, by the permission that opens them. */
const ON_A_ROLE: readonly Type[] = [
  'role.copy',
  'role.update',
  'role.reset',
  'role.archive',
  'role.save',
  'role.duplicate',
]

describe('the one rule', () => {
  it('knows one role by name, the Owner’s: every other is what it contains', () => {
    const files = ['power', 'role-use', 'roles-held', 'team', 'team-read', 'leaving']
    for (const file of files) {
      const text = readFileSync(new URL(`./${file}.ts`, import.meta.url), 'utf8')
      const named = SHIPPED_ROLES.filter((kind) => new RegExp(`['"\`]${kind}['"\`]`).test(text))
      expect(
        named.filter((kind) => kind !== 'owner'),
        file,
      ).toEqual([])
    }
  })
})

describe.skipIf(!hasDatabase)('who may change whom (as the restro_app role)', () => {
  let world: TeamWorld
  let first: string
  let second: string
  let owner: Person
  /** Holds all of MANAGING, for the whole organisation. */
  let managing: `rl_${string}`
  let small: `rl_${string}`

  beforeAll(async () => {
    world = await openTeamWorld('power')
    ;({ first, second } = world)
    owner = await world.everywhere('owner')
    managing = await world.role([...MANAGING, 'org_people.see', 'org_people.give'])
    small = await world.role(['tonight.see'])
  })
  afterAll(() => world?.close())

  const refusedAndUnchanged = async (
    command: ServiceCommand,
    actor: Parameters<TeamWorld['run']>[1],
    code: string,
    options?: Parameters<TeamWorld['run']>[2],
  ) => {
    const before = await world.rowsNow()
    expect(await world.run(command, actor, options), command.type).toMatchObject({
      status: 'refused',
      code,
    })
    expect(await world.rowsNow(), command.type).toBe(before)
  }

  describe('every command that acts on a person', () => {
    it('is in the table', () => {
      const naming = Object.entries(SERVICE_COMMANDS).flatMap(([type, { schema }]) => {
        const fields = 'shape' in schema ? Object.keys(schema.shape as object) : []
        return fields.some((field) => /staffmember/i.test(field)) ? [type] : []
      })
      expect(naming.sort()).toEqual([...Object.keys(ON_A_PERSON), ...NOT_ON_A_PERSON].sort())
      // And the ones that go by the same permission: each of them is asked below.
      const byRole = Object.entries(SERVICE_COMMANDS).flatMap(([type, { permission }]) =>
        permission === 'settings.roles' && !naming.includes(type) ? [type] : [],
      )
      expect(byRole.sort()).toEqual(
        [
          ...ON_A_ROLE,
          'staff.add',
          'device.revoke',
          'device.code_issue',
          'device.code_cancel',
          'device.set_role',
          // In `own-phones.test.ts`, with the phones and codes they name.
          'phone.code_cancel',
          'phone.end',
        ].sort(),
      )
      expect(Object.keys(ORGANIZATION_COMMANDS).sort()).toEqual([
        'owner.add',
        'owner.first',
        'owner.remove',
      ])
    })

    const commands = Object.entries(ON_A_PERSON) as [
      Type,
      (who: Person, role: string) => ServiceCommand,
    ][]

    it.each(commands)('%s: not on somebody who holds more at any place', async (type, of) => {
      const somebody = madeFor(world, type)
      const actor = await world.person([managing, null])
      const more = await world.role(['tonight.see', 'menu.item_price'])
      for (const target of [
        await somebody([more, first]),
        // The same at a venue the command does not name, and for the whole organisation.
        await somebody([small, first], [more, second]),
        await somebody([small, first], [more, null]),
      ]) {
        await refusedAndUnchanged(of(target, small), actor.as, 'permission_denied')
      }
      // It is the comparison that stopped them: with one role less it goes through.
      const same = await somebody([small, first], [small, second])
      await world.accepted(of(same, small), actor.as)
    })

    it.each(commands)(
      '%s: a role at a deleted venue counts, and is theirs again once it is back',
      async (type, of) => {
        const gone = await world.thirdVenue()
        const more = await world.role(['tonight.see', 'menu.item_price'])
        const target = await madeFor(world, type)([small, first], [more, gone.id])
        const before = (await world.holdings()).get(target.id)
        const wide = await world.person([managing, null])
        const here = await world.person([managing, first], [more, first])
        const code = type === 'staff.give_role' ? 'permission_not_held' : 'permission_denied'
        const refusedToBoth = async () => {
          await refusedAndUnchanged(of(target, small), wide.as, 'permission_denied')
          await refusedAndUnchanged(of(target, small), here.as, code)
        }
        await refusedToBoth()
        await gone.remove()
        await refusedToBoth()
        await gone.bringBack()
        await refusedToBoth()
        expect((await world.holdings()).get(target.id)).toEqual(before)
        expect(before).toContain(`${gone.id}|menu.item_price`)
        await gone.remove()
        // Whoever holds it all for the whole organisation manages them meanwhile.
        const all = await world.person([managing, null], [more, null])
        await world.accepted(of(target, small), all.as)
      },
    )

    it.each(commands)('%s: on an owner only by an owner', async (_type, of) => {
      const admin = await world.everywhere('admin')
      const boss = await world.everywhere('owner')
      await world.rows.holdAtVenue(boss.id, first, small)
      await refusedAndUnchanged(of(boss, small), admin.as, 'permission_denied')
      await refusedAndUnchanged(
        of(boss, small),
        (await world.person([managing, null])).as,
        'permission_denied',
      )
    })

    it.each(commands)('%s: not with everything held at this venue alone', async (type, of) => {
      const here = await world.role([...MANAGING], { venueId: first })
      const actor = await world.person([here, first])
      const target = await world.person([small, first], [small, second])
      // What it gives for the whole organisation is asked before whom it touches.
      const code = type === 'staff.give_role' ? 'permission_not_held' : 'permission_denied'
      await refusedAndUnchanged(of(target, small), actor.as, code)
    })

    it.each(commands)(
      '%s: not with an old sign-in, nor by somebody who left',
      async (_type, of) => {
        const actor = await world.person([managing, null])
        const target = await world.person([small, first])
        const signedInAt = new Date(Date.now() - 20 * 60_000)
        await refusedAndUnchanged(of(target, small), actor.as, 'sign_in_again', { signedInAt })
        await world.accepted({ type: 'staff.archive', staffMemberId: actor.id }, owner.as)
        await refusedAndUnchanged(of(target, small), actor.as, 'actor_unknown')
      },
    )

    it.each(commands)('%s: by Restro’s team, who hold everything, on anybody', async (type, of) => {
      const team = await world.operator()
      const boss = await world.everywhere('owner')
      await world.rows.holdAtVenue(boss.id, first, small)
      if (type === 'phone.code_issue') {
        await world.owner.query('update restro.staff_members set user_id = null where id = $1', [
          boss.id,
        ])
      }
      for (const target of [await madeFor(world, type)([small, first]), boss]) {
        await world.accepted(of(target, small), team)
      }
    })
  })

  describe('giving', () => {
    it('gives nobody what the giver lacks at that place, themself included', async () => {
      const price = await world.role(['menu.item_price'])
      const here = await world.role([...MANAGING, 'menu.item_price'], { venueId: first })
      const actor = await world.person([managing, null], [here, first])
      const target = await world.person([small, first])
      const give = (staffMemberId: `sm_${string}`, where: 'organization' | `vn_${string}`[]) =>
        ({ type: 'staff.give_role', staffMemberId, roleId: price, where }) as const
      for (const who of [target.id, actor.id]) {
        await refusedAndUnchanged(
          give(who, [second as `vn_${string}`]),
          actor.as,
          'permission_not_held',
        )
        await refusedAndUnchanged(give(who, 'organization'), actor.as, 'permission_not_held')
      }
      await world.accepted(give(target.id, [first as `vn_${string}`]), actor.as)
      expect((await world.holdings()).get(target.id)).toEqual(
        new Set([`${first}|tonight.see`, `${first}|menu.item_price`]),
      )
    })

    it('needs a role held for the whole organisation to give one so, not one at every venue', async () => {
      const both = await world.person([managing, first], [managing, second], [managing, null])
      const price = await world.role(['menu.item_price'])
      await world.rows.holdAtVenue(both.id, first, price)
      await world.rows.holdAtVenue(both.id, second, price)
      const target = await world.person([small, first])
      const give = { type: 'staff.give_role', staffMemberId: target.id, roleId: price } as const
      await refusedAndUnchanged({ ...give, where: 'organization' }, both.as, 'permission_not_held')
      await world.accepted(
        { ...give, where: [first as `vn_${string}`, second as `vn_${string}`] },
        both.as,
      )
    })

    it('never gives the Owner role, a tablet’s, an archived one or another venue’s own', async () => {
      const target = await world.person([small, first])
      const gone = await world.role(['tonight.see'])
      await world.accepted({ type: 'role.archive', roleId: gone }, owner.as)
      const theirs = await world.role(['tonight.see'], { venueId: second })
      const ownerRole = (await world.rows.organizationRole('owner')) as `rl_${string}`
      const tablet = (await world.rows.organizationRole('shared_tablet')) as `rl_${string}`
      for (const roleId of [gone, theirs, ownerRole, tablet]) {
        const at = { type: 'staff.give_role', staffMemberId: target.id, roleId } as const
        await refusedAndUnchanged(
          { ...at, where: [first as `vn_${string}`] },
          owner.as,
          'role_missing',
        )
        await refusedAndUnchanged(
          { type: 'staff.assign', staffMemberId: target.id, roleId },
          owner.as,
          'role_missing',
        )
        await refusedAndUnchanged(
          { type: 'staff.add', displayName: 'New', roleId },
          owner.as,
          'role_missing',
        )
      }
    })

    it('asks for both permissions when a person is added, and for all the role holds', async () => {
      const without = (key: PermissionKey) => world.role(MANAGING.filter((one) => one !== key))
      const add = { type: 'staff.add', displayName: 'New', roleId: small } as const
      for (const key of ['people.edit', 'people.give_role'] as const) {
        const actor = await world.person([await without(key), null])
        await refusedAndUnchanged(add, actor.as, 'permission_denied')
      }
      const actor = await world.person([managing, first])
      await refusedAndUnchanged(
        { ...add, roleId: await world.role(['menu.item_price']) },
        actor.as,
        'permission_not_held',
      )
      await world.accepted(add, actor.as)
    })
  })

  describe('a role', () => {
    const save = (
      roleId: string,
      version: number,
      change: { add?: PermissionKey[]; remove?: PermissionKey[] },
    ): ServiceCommand => ({
      type: 'role.save',
      roleId: roleId as `rl_${string}`,
      version,
      add: change.add ?? [],
      remove: change.remove ?? [],
    })

    it('is edited only by somebody who may at every venue it is used at', async () => {
      const used = await world.role(['tonight.see', 'calls.see'])
      await world.person([used, first], [used, second])
      const here = await world.person([managing, first])
      for (const command of [
        save(used, 1, { remove: ['calls.see'] }),
        { type: 'role.update', roleId: used, permissions: [] } satisfies ServiceCommand,
      ]) {
        await refusedAndUnchanged(command, here.as, 'permission_denied')
      }
      // For the whole organisation it has to be held there, not at each venue.
      const wide = await world.role(['tonight.see', 'calls.see'])
      await world.person([wide, null])
      const both = await world.person([managing, first], [managing, second])
      for (const roleId of [wide, used]) {
        await refusedAndUnchanged(
          save(roleId, 1, { remove: ['calls.see'] }),
          both.as,
          'permission_denied',
        )
        await world.accepted(
          save(roleId, 1, { remove: ['calls.see'] }),
          (await world.person([managing, null])).as,
        )
      }
    })

    it('of the organisation is changed only by somebody who may for all of it', async () => {
      const here = await world.person([managing, first])
      const wide = await world.person([managing, null])
      const staff = await world.role(['tonight.see'])
      const unused = await world.role(['tonight.see'])
      await world.person([staff, first])
      const changes = (roleId: `rl_${string}`): ServiceCommand[] => [
        save(roleId, 1, { add: ['calls.see'] }),
        { type: 'role.update', roleId, name: 'Renamed' },
        { type: 'role.archive', roleId },
      ]
      for (const command of [...changes(staff), ...changes(unused)]) {
        await refusedAndUnchanged(command, here.as, 'permission_denied')
      }
      // What the Staff page locks is what the commands refuse.
      for (const [actor, may] of [
        [here, false],
        [wide, true],
      ] as const) {
        const page = await readStaffSettings(world.app, {
          tenantId: world.tenantId,
          venueId: first,
          actor: actor.as,
        })
        if (!page.ok) throw new Error(page.code)
        expect(page.settings.roles.map(({ id }) => id)).toContain(staff)
        expect(page.settings.changeableRoles.has(staff)).toBe(may)
      }
      const shipped = await world.role(['tonight.see'], { kind: 'manager' })
      const reset = { type: 'role.reset', roleId: shipped } as const
      const all = await world.person([(await world.rows.organizationRole('admin')) ?? '', first])
      await refusedAndUnchanged(reset, all.as, 'permission_denied')
      await world.accepted(reset, owner.as)
      // The organisation has one Manager role, and a test further on makes its own.
      await world.owner.query('update restro.roles set kind = null where id = $1', [shipped])
      await world.accepted(save(staff, 1, { add: ['calls.see'] }), wide.as)
      await world.accepted({ type: 'role.archive', roleId: unused }, wide.as)
    })

    it('is copied by somebody of one venue as that venue’s own, which they then change', async () => {
      const answering = newPermissionsOfRole(['alerts.answer'])
      const shared = await world.role(answering)
      const here = await world.person([managing, first], [shared, first])
      const wide = await world.person([managing, null])
      for (const type of ['role.copy', 'role.duplicate'] as const) {
        const { roleId } = await world.accepted(
          { type, fromRoleId: shared, name: `Ours ${type}` },
          here.as,
        )
        const { rows } = await world.owner.query(
          'select venue_id, permissions from restro.roles where id = $1',
          [roleId],
        )
        expect(rows).toEqual([{ venue_id: first, permissions: answering }])
        await world.accepted(save(String(roleId), 1, { add: ['people.see'] }), here.as)
        await refusedAndUnchanged(
          save(String(roleId), 2, { add: ['menu.item_price'] }),
          here.as,
          'permission_not_held',
        )
      }
      const { roleId } = await world.accepted(
        { type: 'role.duplicate', fromRoleId: small, name: 'Everybody’s' },
        wide.as,
      )
      const { rows } = await world.owner.query('select venue_id from restro.roles where id = $1', [
        roleId,
      ])
      expect(rows).toEqual([{ venue_id: null }])
    })

    it('gets only what the editor holds everywhere it is used, tablets counted', async () => {
      const price = await world.role(['menu.item_price'], { venueId: first })
      const actor = await world.person([managing, null], [price, first])
      const used = await world.role(['tonight.see'])
      const target = await world.person([used, second])
      await refusedAndUnchanged(
        save(used, 1, { add: ['menu.item_price'] }),
        actor.as,
        'permission_not_held',
      )
      const onTablet = await world.role(['tonight.see'])
      const device = await world.tablet(second)
      await world.owner.query(
        'update restro.shared_devices set role_id = $2, role_holder = $3 where id = $1',
        [device, onTablet, 'any'],
      )
      await refusedAndUnchanged(
        save(onTablet, 1, { add: ['menu.item_price'] }),
        actor.as,
        'permission_not_held',
      )
      // One that counts for the whole organisation is given only by somebody who holds it there.
      await refusedAndUnchanged(
        save(used, 1, { add: ['styles.save'] }),
        actor.as,
        'permission_not_held',
      )
      expect((await world.holdings()).get(target.id)).toEqual(new Set([`${second}|tonight.see`]))
    })

    it('loses nothing while somebody who has it holds more than the editor', async () => {
      const shared = await world.role(['tonight.see', 'calls.see'])
      const more = await world.role(['menu.item_price'])
      await world.person([shared, first], [more, second])
      const less = await world.person([shared, first])
      const actor = await world.person([managing, null])
      for (const command of [
        save(shared, 1, { remove: ['calls.see'] }),
        { type: 'role.update', roleId: shared, permissions: [] } satisfies ServiceCommand,
      ]) {
        await refusedAndUnchanged(command, actor.as, 'permission_denied')
      }
      // Adding takes nothing from them, and reaches everybody who has the role.
      await world.accepted(save(shared, 1, { add: ['people.see'] }), actor.as)
      expect((await world.holdings()).get(less.id)).toContain(`${first}|people.see`)
      await world.accepted(save(shared, 2, { remove: ['calls.see'] }), owner.as)
      expect((await world.holdings()).get(less.id)).not.toContain(`${first}|calls.see`)
    })

    it('is not reset past what the one who resets holds', async () => {
      const staff = await world.role(['tonight.see'], { venueId: first, kind: 'staff' })
      await world.person([staff, first])
      const actor = await world.person([managing, null])
      await refusedAndUnchanged(
        { type: 'role.reset', roleId: staff },
        actor.as,
        'permission_not_held',
      )
      await world.accepted({ type: 'role.reset', roleId: staff }, owner.as)
    })

    it('is copied only by somebody who holds all of it', async () => {
      const wide = await world.role(['tonight.see', 'menu.item_price'])
      const actor = await world.person([managing, null])
      for (const type of ['role.copy', 'role.duplicate'] as const) {
        await refusedAndUnchanged(
          { type, fromRoleId: wide, name: `Copy ${type}` },
          actor.as,
          'permission_not_held',
        )
      }
      const { roleId } = await world.accepted(
        { type: 'role.duplicate', fromRoleId: wide, name: 'Copied' },
        owner.as,
      )
      const { rows } = await world.owner.query(
        'select venue_id, kind, permissions from restro.roles where id = $1',
        [roleId],
      )
      expect(rows).toEqual([
        { venue_id: null, kind: null, permissions: ['tonight.see', 'menu.item_price'] },
      ])
    })

    it('opens people to nobody through the Owner role, whoever copies it', async () => {
      const ownerRole = (await world.rows.organizationRole('owner')) as `rl_${string}`
      const { roleId } = await world.accepted(
        { type: 'role.duplicate', fromRoleId: ownerRole, name: 'Nearly owner' },
        owner.as,
      )
      const nearly = await world.person([String(roleId), null])
      const boss = await world.everywhere('owner')
      await world.rows.holdAtVenue(boss.id, first, small)
      await refusedAndUnchanged(
        { type: 'staff.archive', staffMemberId: boss.id },
        nearly.as,
        'permission_denied',
      )
      expect(
        await world.runWide({ type: 'owner.remove', staffMemberId: boss.id }, nearly.as),
      ).toMatchObject({
        status: 'refused',
      })
      expect(
        await world.runWide(
          { type: 'owner.add', userId: nearly.userId, displayName: 'X' },
          nearly.as,
        ),
      ).toMatchObject({ status: 'refused' })
    })
  })

  describe('two at once', () => {
    const edit = (roleId: `rl_${string}`, version: number, change: object) =>
      ({ type: 'role.save', roleId, version, add: [], remove: [], ...change }) as ServiceCommand

    it('compares the second with what the first one left', async () => {
      // B raises C with what A takes from B in the same moment: one of the two is refused or comes first.
      const price = await world.role(['menu.item_price'])
      const b = await world.person([managing, null], [price, first])
      const c = await world.person([small, first])
      const [lowered, raised] = await world.saveTogether([
        () =>
          world.run(
            {
              type: 'staff.end_role',
              staffMemberId: b.id,
              roleId: price,
              where: [first as `vn_${string}`],
            },
            owner.as,
          ),
        () =>
          world.run(
            {
              type: 'staff.give_role',
              staffMemberId: c.id,
              roleId: price,
              where: [first as `vn_${string}`],
            },
            b.as,
          ),
      ])
      expect(lowered).toMatchObject({ status: 'accepted' })
      const has = (await world.holdings()).get(c.id)?.has(`${first}|menu.item_price`) ?? false
      expect(has).toBe(raised?.status === 'accepted')
      if (raised?.status === 'refused') expect(raised.code).toBe('permission_not_held')
      // Once the first is through, the second always gets a no.
      expect(
        await world.run(
          { type: 'staff.give_role', staffMemberId: b.id, roleId: price, where: 'organization' },
          b.as,
        ),
      ).toMatchObject({ code: 'permission_not_held' })
    }, 30_000)

    it('gives a role as it is once an edit at the same moment is through', async () => {
      const role = await world.role(['tonight.see'])
      const giver = await world.person([managing, null])
      const target = await world.person([small, first])
      const [edited, given] = await world.saveTogether([
        () => world.run(edit(role, 1, { add: ['menu.item_price'] }), owner.as),
        () =>
          world.run(
            {
              type: 'staff.give_role',
              staffMemberId: target.id,
              roleId: role,
              where: [first as `vn_${string}`],
            },
            giver.as,
          ),
      ])
      expect(edited).toMatchObject({ status: 'accepted' })
      // Either it was given while it was small, and the owner raised whoever had it; or it was
      // raised first, and the giver, who lacks the new one, was refused.
      const has = (await world.holdings()).get(target.id)?.has(`${first}|menu.item_price`) ?? false
      expect(has).toBe(given?.status === 'accepted')
      if (given?.status === 'refused') expect(given.code).toBe('permission_not_held')
    }, 30_000)

    it('saves one of two edits of the same version', async () => {
      const role = await world.role(['tonight.see'])
      const results = await world.saveTogether([
        () => world.run(edit(role, 1, { add: ['calls.see'] }), owner.as),
        () => world.run(edit(role, 1, { add: ['people.see'] }), owner.as),
      ])
      expect(
        results.map((one) => (one.status === 'refused' ? one.code : one.status)).sort(),
      ).toEqual(['accepted', 'role_changed'])
    }, 30_000)

    it('leaves one owner when the last two remove each other', async () => {
      const alone = await openTeamWorld('power-owners')
      try {
        const a = await alone.everywhere('owner')
        const b = await alone.everywhere('owner')
        const remove = (who: Person, by: Person) => () =>
          alone.run({ type: 'staff.archive', staffMemberId: who.id }, by.as)
        for (const person of [a, b])
          await alone.rows.holdAtVenue(person.id, alone.first, await alone.role(['tonight.see']))
        const results = await alone.saveTogether([remove(a, b), remove(b, a)])
        expect(results.filter(({ status }) => status === 'accepted')).toHaveLength(1)
        const { rows } = await alone.owner.query(
          `select 1 from restro.role_assignments a join restro.roles r on r.id = a.role_id
            where a.tenant_id = $1 and r.kind = 'owner' and a.ended_at is null`,
          [alone.tenantId],
        )
        expect(rows).toHaveLength(1)
      } finally {
        await alone.close()
      }
    }, 30_000)
  })

  describe('a tablet', () => {
    const paired = async (
      maker: Parameters<TeamWorld['run']>[1],
      roleId: `rl_${string}`,
      between: (code: { selector: string }) => Promise<unknown>,
    ) => {
      const code = generateDeviceCode()
      const codeHash = deviceCodeHash('x'.repeat(32), code)
      const { deviceId } = await world.accepted(
        {
          type: 'device.code_issue',
          name: 'Tablet',
          selector: deviceCodeSelector(code),
          codeHash,
          roleId,
        },
        maker,
      )
      await between({ selector: deviceCodeSelector(code) })
      const userId = await world.addUser('member')
      await world.owner.query('update restro.auth_user set email = $2 where id = $1', [
        userId,
        `device-${userId}@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`,
      ])
      const result = await asGuest({
        type: 'device.pair',
        deviceId: deviceId as `dv_${string}`,
        codeHash,
        credentialHash: 'a'.repeat(64),
        accountUserId: userId,
        sessionId: `sess-${randomUUID()}`,
      })
      expect(result).toMatchObject({ status: 'accepted' })
      const { rows } = await world.owner.query<{ role_id: string | null }>(
        'select role_id from restro.shared_devices where id = $1',
        [deviceId],
      )
      return rows[0]?.role_id
    }
    const asGuest = async (command: ServiceCommand) =>
      (
        await applyService(world.app, command, {
          tenantId: world.tenantId,
          venueId: first,
          origin: 'guest',
          actor: { kind: 'guest' },
          jobId: `req-${randomUUID()}`,
        })
      ).result

    it('pairing checks the maker’s role again', async () => {
      const role = await world.role(['tonight.see', 'calls.see'])
      const maker = await world.person([managing, first])
      const nothing = async () => {}
      expect(await paired(maker.as, role, nothing)).toBe(role)
      // A wrong try in between changes nothing about who made it.
      expect(
        await paired(maker.as, role, ({ selector }) =>
          asGuest({ type: 'device.code_try', selector, codeHash: 'b'.repeat(64) }),
        ),
      ).toBe(role)
      expect(await paired(await world.operator(), role, nothing)).toBe(role)
      // The role holds more by now than whoever made the code.
      expect(
        await paired(maker.as, role, () =>
          world.accepted(edit(role, 1, { add: ['menu.item_price'] }), owner.as),
        ),
      ).toBeNull()
      const other = await world.role(['tonight.see'])
      expect(
        await paired(maker.as, other, () =>
          world.accepted({ type: 'staff.archive', staffMemberId: maker.id }, owner.as),
        ),
      ).toBeNull()
    })

    it('takes the organisation’s role when the code’s own was joined into it meanwhile', async () => {
      const maker = await world.person([managing, first])
      const own = await world.role(['tonight.see'], { venueId: first, kind: 'manager' })
      let joined: string | undefined
      const join = async () => {
        await world.owner.query('update restro.roles set archived_at = now() where id = $1', [own])
        joined = await world.role(['tonight.see'], { kind: 'manager' })
      }
      expect(await paired(maker.as, own, join)).toBe(joined)
      expect(joined).toBeDefined()
      // Another role that ended leaves the tablet with none.
      const made = await world.role(['tonight.see'])
      const end = () =>
        world.owner.query('update restro.roles set archived_at = now() where id = $1', [made])
      expect(await paired(maker.as, made, end)).toBeNull()
    })
    const edit = (roleId: `rl_${string}`, version: number, change: object) =>
      ({ type: 'role.save', roleId, version, add: [], remove: [], ...change }) as ServiceCommand

    it('runs only on a role whose permissions the one who picks it holds', async () => {
      const device = await world.tablet(first)
      const actor = await world.person([managing, first])
      const wide = await world.role(['tonight.see', 'menu.item_price'])
      await refusedAndUnchanged(
        { type: 'device.set_role', deviceId: device, roleId: wide },
        actor.as,
        'permission_not_held',
      )
      await world.accepted({ type: 'device.set_role', deviceId: device, roleId: small }, actor.as)
      for (const kind of ['owner', 'admin'] as const) {
        await refusedAndUnchanged(
          {
            type: 'device.set_role',
            deviceId: device,
            roleId: (await world.rows.organizationRole(kind)) as `rl_${string}`,
          },
          owner.as,
          'role_missing',
        )
      }
    })

    it('is changed and paired with both roles in the Log', async () => {
      const device = await world.tablet(first)
      const before = (await world.rows.organizationRole('shared_tablet')) as `rl_${string}`
      const set = (roleId: `rl_${string}`) =>
        world.accepted({ type: 'device.set_role', deviceId: device, roleId }, owner.as)
      await set(small)
      await world.owner.query(
        'update restro.shared_devices set role_id = null, role_holder = null where id = $1',
        [device],
      )
      await set(small)
      expect((await world.logOf('deviceId', device)).map(({ details }) => details)).toEqual([
        { deviceId: device, fromRoleId: before, roleId: small },
        { deviceId: device, fromRoleId: 'none', roleId: small },
      ])
      const maker = await world.person([managing, first])
      const kept = await world.role(['tonight.see'])
      const pairedWith = async (roleId: string) =>
        (await world.logOf('roleId', roleId)).filter(({ to_state }) => to_state === 'paired')
      await paired(maker.as, kept, async () => {})
      expect(await pairedWith(kept)).toHaveLength(1)
      const none = (await pairedWith('none')).length
      await paired(maker.as, kept, () =>
        world.accepted({ type: 'staff.archive', staffMemberId: maker.id }, owner.as),
      )
      expect(await pairedWith('none')).toHaveLength(none + 1)
    })

    it('marking a tablet asks what pairing asks', async () => {
      const tablet = (await world.rows.organizationRole('shared_tablet')) as `rl_${string}`
      const shipped = shippedRole('staff').permissions
      const holding = async (keys: readonly PermissionKey[]) =>
        (await world.person([await world.role(keys), first])).as
      const mark = (name: string) => ({ type: 'device.mark_shared', name }) as const
      const offered = async (actor: Parameters<TeamWorld['run']>[1]) => {
        const answer = await readTonight(world.app, {
          tenantId: world.tenantId,
          venueId: first,
          actor,
        })
        return answer.ok && answer.tonight.mayBecomeTablet
      }

      const staff = await world.role(shipped, { kind: 'staff' })
      const waiter = await world.person([staff, first])
      expect(await offered(waiter.as)).toBe(true)
      await world.accepted(mark('Bar'), waiter.as)

      // The night and nothing else, and the shipped Staff role without one thing a tablet does.
      const nightOnly = newPermissionsOfRole(['night.view'])
      for (const keys of [nightOnly, shipped.filter((key) => key !== 'bookings.tables')]) {
        const actor = await holding(keys)
        expect(await offered(actor)).toBe(false)
        await refusedAndUnchanged(mark('Bar 2'), actor, 'permission_not_held')
      }

      // The one a waiter needn't hold is the one the shipped Staff role lacks.
      expect(
        shippedRole('shared_tablet').permissions.filter((key) => !shipped.includes(key)),
      ).toEqual(['payments.todo_see'])

      await world.accepted(edit(tablet, 1, { add: ['menu.item_price'] }), owner.as)
      const next = { ...waiter.as, sessionId: randomUUID() }
      await refusedAndUnchanged(mark('Bar 3'), next, 'permission_not_held')
      await world.accepted({ type: 'role.reset', roleId: tablet }, owner.as)
      await world.accepted(mark('Bar 3'), next)
    })
  })
})
