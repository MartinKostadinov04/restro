// Each command of the team asks its own permission (D212, #1277), and a tablet's role is picked
// from those its picker holds themselves, on a real Postgres as the restro_app role. Skipped
// without a database.
import { generateKeyPairSync, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { hasDatabase, NO_OPEN_PAYMENTS, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS } from '../ordering-settings'
import { prepareDeletedVenue, prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  deviceCodeHash,
  deviceCodeSelector,
  deviceKeyHash,
  generateDeviceCode,
} from './device-pairing'
import { applyService, readStaffSettings, type ServiceCommand } from './index'

const { publicKey } = generateKeyPairSync('x25519')
const OPTIONS = { sealPublicKey: publicKey, pinPepper: 'a-test-pepper-of-at-least-32-characters' }
const KEY = 'a-test-device-code-key-of-32-characters-or-more'

describe.skipIf(!hasDatabase)('the team, one permission at a time (as restro_app)', () => {
  let world: ServiceWorld
  let ownerId: string
  /** A role that holds nothing any test needs, and somebody who has it. */
  let plainRole: `rl_${string}`
  let target: `sm_${string}`

  /** A venue role holding exactly these permissions of the new list. */
  const roleWith = async (keys: readonly string[]) => {
    const staffMemberId = await world.addStaff([])
    const { rows } = await world.owner.query<{ id: string }>(
      `update restro.roles set permissions = $2
        where id = (select role_id from restro.role_assignments where staff_member_id = $1)
        returning id`,
      [staffMemberId, keys],
    )
    return { roleId: String(rows[0]?.id) as `rl_${string}`, staffMemberId }
  }
  /** Somebody signed in who holds exactly these here. */
  const holding = async (...keys: string[]): Promise<ServiceActor> => {
    const userId = await world.addUser('member')
    const staffMemberId = await world.addStaff([], userId)
    await world.owner.query(
      `update restro.roles set permissions = $2
        where id = (select role_id from restro.role_assignments where staff_member_id = $1)`,
      [staffMemberId, keys],
    )
    return { kind: 'user', userId, sessionId: `sess-${randomUUID()}` }
  }
  const owner = (): ServiceActor => ({
    kind: 'user',
    userId: ownerId,
    sessionId: `sess-${randomUUID()}`,
  })
  const run = async (command: ServiceCommand, actor: ServiceActor = owner()) => {
    const context: ServiceContext = {
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin:
        command.type === 'device.code_try' || command.type === 'device.pair' ? 'guest' : 'staff',
      actor,
      jobId: `req-${randomUUID()}`,
      signedInAt: new Date(),
    }
    return (await applyService(world.app, command, context, OPTIONS)).result
  }
  const denied = { status: 'refused', code: 'permission_denied' }

  beforeAll(async () => {
    world = await openServiceWorld('team-permissions')
    ownerId = await world.addUser('owner')
    const plain = await roleWith([])
    plainRole = plain.roleId
    target = plain.staffMemberId as `sm_${string}`
  }, 120_000)

  afterAll(async () => {
    await world?.close()
  }, 60_000)

  const commands = (deviceId: `dv_${string}`): Record<string, ServiceCommand> => ({
    'staff.rename': { type: 'staff.rename', staffMemberId: target, displayName: 'Renamed' },
    'staff.assign': { type: 'staff.assign', staffMemberId: target, roleId: plainRole },
    'pin.reveal': { type: 'pin.reveal', staffMemberIds: [target] },
    'role.duplicate': {
      type: 'role.duplicate',
      fromRoleId: plainRole,
      name: `Copy ${randomUUID().slice(0, 8)}`,
    },
    'device.code_cancel': { type: 'device.code_cancel', deviceId: deviceId },
  })

  it.each([
    ['people.edit', 'staff.rename'],
    ['people.give_role', 'staff.assign'],
    ['people.pin', 'pin.reveal'],
    ['roles.edit', 'role.duplicate'],
    ['devices.add', 'device.code_cancel'],
  ])('%s alone does %s and nothing else of the others', async (key, does) => {
    const actor = await holding(key)
    const { deviceId } = await paired()
    for (const [name, command] of Object.entries(commands(deviceId as `dv_${string}`))) {
      const result = await run(command, actor)
      if (name !== does) expect(result, name).toMatchObject(denied)
      else expect(result, name).not.toMatchObject(denied)
    }
  })

  /** Somebody who works here and at another venue, which is then deleted. */
  const worksAlsoAtADeletedVenue = async () => {
    const { staffMemberId } = await roleWith([])
    const gone = await prepareVenue(world.app, world.tenantId, {
      name: 'Gone',
      slug: testSlug('gone'),
    })
    const roleId = newId('rl')
    await world.owner.query(
      `insert into restro.roles (id, tenant_id, venue_id, name, permissions, catalogue_seen, source, actor, job_id)
       values ($2, $1, $3, 'Waiter', '{}', 1, 'restro', 'system', 'test-seed')`,
      [world.tenantId, roleId, gone.id],
    )
    await world.owner.query(
      `insert into restro.role_assignments
         (id, tenant_id, staff_member_id, venue_id, role_id, role_holder, source, actor, job_id)
       values ($2, $1, $3, $4, $5, 'any', 'restro', 'system', 'test-seed')`,
      [world.tenantId, newId('ra'), staffMemberId, gone.id, roleId],
    )
    await prepareDeletedVenue(world.app, world.tenantId, gone.id, NO_OPEN_PAYMENTS)
    return staffMemberId as `sm_${string}`
  }

  it('still manages a person who also has a role at a deleted venue', async () => {
    const staffMemberId = await worksAlsoAtADeletedVenue()
    for (const command of [
      { type: 'staff.rename', staffMemberId, displayName: 'Renamed there' },
      { type: 'staff.assign', staffMemberId, roleId: plainRole },
      { type: 'pin.reset', staffMemberId },
      { type: 'pin.reveal', staffMemberIds: [staffMemberId] },
      { type: 'staff.link_telegram', staffMemberId, telegramUserId: null },
      { type: 'staff.link_account', staffMemberId, userId: null },
      { type: 'staff.archive', staffMemberId },
    ] satisfies ServiceCommand[]) {
      expect(await run(command), command.type).toMatchObject({ status: 'accepted' })
    }
  })

  it('leaves such a person alone when the actor holds their role at one venue only', async () => {
    const staffMemberId = await worksAlsoAtADeletedVenue()
    expect(
      await run(
        { type: 'staff.rename', staffMemberId, displayName: 'No' },
        await holding('people.edit'),
      ),
    ).toMatchObject(denied)
  })

  it('removes a person only with people.remove', async () => {
    const { staffMemberId } = await roleWith([])
    const command = {
      type: 'staff.unassign',
      staffMemberId: staffMemberId as `sm_${string}`,
    } as const
    expect(await run(command, await holding('people.edit', 'people.give_role'))).toMatchObject(
      denied,
    )
    expect(await run(command, await holding('people.remove'))).toMatchObject({
      status: 'accepted',
    })
  })

  it('gives nobody a role that holds what they do not', async () => {
    const more = await roleWith(['tonight.pause'])
    const actor = await holding('people.give_role')
    expect(
      await run({ type: 'staff.assign', staffMemberId: target, roleId: more.roleId }, actor),
    ).toMatchObject({ status: 'refused', code: 'permission_not_held' })
  })

  /** A code for a tablet, then the tablet's pairing with it. */
  const paired = async (roleId?: string, actor = owner()) => {
    const code = generateDeviceCode()
    const issued = await run(
      {
        type: 'device.code_issue',
        name: 'Tablet',
        selector: deviceCodeSelector(code),
        codeHash: deviceCodeHash(KEY, code),
        ...(roleId === undefined ? {} : { roleId: roleId as `rl_${string}` }),
      },
      actor,
    )
    if (issued.status !== 'accepted') return { issued }
    const deviceId = String(issued.details?.deviceId) as `dv_${string}`
    const userId = await world.addUser('member')
    await world.owner.query('update restro.auth_user set email = $2 where id = $1', [
      userId,
      `device-${userId}@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`,
    ])
    await run(
      {
        type: 'device.pair',
        deviceId,
        codeHash: deviceCodeHash(KEY, code),
        credentialHash: deviceKeyHash(randomUUID()),
        accountUserId: userId,
        sessionId: `sess-${randomUUID()}`,
      },
      { kind: 'guest' },
    )
    return { issued, deviceId }
  }
  const roleOfDevice = async (deviceId: string | undefined) => {
    const { rows } = await world.owner.query<{ role_id: string; kind: string | null }>(
      `select d.role_id, r.kind from restro.shared_devices d
         join restro.roles r on r.id = d.role_id where d.id = $1`,
      [deviceId],
    )
    return rows[0]
  }

  it('pairs a tablet with the shipped role, or with the one picked', async () => {
    expect(await roleOfDevice((await paired()).deviceId)).toMatchObject({
      kind: 'shared_tablet',
    })
    const picked = await roleWith(['tonight.pause'])
    expect(await roleOfDevice((await paired(picked.roleId)).deviceId)).toMatchObject({
      role_id: picked.roleId,
    })
  })

  it("gives a tablet no Owner or Admin role, and no venue's own Owner role", async () => {
    await run({
      type: 'role.duplicate',
      fromRoleId: 'owner',
      name: `Made ${randomUUID().slice(0, 8)}`,
    })
    const { rows } = await world.owner.query<{ id: string; kind: string }>(
      `select id, kind from restro.roles
        where tenant_id = $1 and kind in ('owner', 'admin', 'venue_owner')`,
      [world.tenantId],
    )
    expect(rows.map((row) => row.kind)).toContain('venue_owner')
    const { deviceId } = await paired()
    for (const { id, kind } of rows) {
      const roleId = id as `rl_${string}`
      expect((await paired(roleId)).issued, kind).toMatchObject({ code: 'role_missing' })
      expect(
        await run({ type: 'device.set_role', deviceId: deviceId as `dv_${string}`, roleId }),
        kind,
      ).toMatchObject({ status: 'refused', code: 'role_missing' })
    }
  })

  it('gives a tablet only a role whose permissions the picker holds', async () => {
    const more = await roleWith(['tonight.pause'])
    const actor = await holding('devices.add')
    const less = await roleWith(['devices.add'])
    expect((await paired(more.roleId, actor)).issued).toMatchObject({
      code: 'permission_not_held',
    })
    const { deviceId } = await paired(less.roleId, actor)
    const change = (roleId: `rl_${string}`, who: ServiceActor) =>
      run({ type: 'device.set_role', deviceId: deviceId as `dv_${string}`, roleId }, who)
    expect(await change(more.roleId, actor)).toMatchObject({ code: 'permission_not_held' })
    expect(await change(more.roleId, await holding('devices.remove'))).toMatchObject(denied)
    expect(await change(more.roleId, owner())).toMatchObject({ status: 'accepted' })
    expect(await roleOfDevice(deviceId)).toMatchObject({ role_id: more.roleId })
    const { rows } = await world.owner.query(
      `select 1 from restro.log_entries where kind = 'device.changed'
        and to_state = 'role_changed' and details ->> 'deviceId' = $1`,
      [deviceId],
    )
    expect(rows).toHaveLength(1)
    expect(await run({ type: 'role.archive', roleId: more.roleId })).toMatchObject({
      code: 'role_in_use',
    })
  })

  it('shows each list only to who may see it', async () => {
    const read = async (...keys: string[]) =>
      readStaffSettings(world.app, {
        tenantId: world.tenantId,
        venueId: world.venueId,
        actor: await holding(...keys),
      })
    const devicesOnly = await read('devices.see')
    expect(devicesOnly).toMatchObject({
      ok: true,
      settings: { staff: [], roles: [], may: ['devices.see'] },
    })
    const peopleOnly = await read('people.see')
    expect(peopleOnly).toMatchObject({ ok: true, settings: { devices: [] } })
    if (peopleOnly.ok) expect(peopleOnly.settings.staff.length).toBeGreaterThan(0)
    // A permission of the whole organisation does nothing in a role held at one venue.
    expect(await read('org_people.see', 'org_people.give')).toMatchObject({
      ok: false,
      code: 'permission_denied',
    })
  })

  it.each([
    ['venue.hours', 'hours'],
    ['venue.order_rules', 'rules'],
    ['venue.alerts', 'alerts'],
    ['venue.telegram', 'telegram'],
    ['account.minimum', 'minimum'],
  ])('%s alone changes only the %s', async (key, does) => {
    const changes: Record<string, ServiceCommand> = {
      hours: {
        type: 'settings.ordering_set',
        changes: { serviceHours: DEFAULT_ORDERING_SETTINGS.serviceHours },
      },
      rules: { type: 'settings.ordering_set', changes: { callLapseMinutes: 20 } },
      alerts: { type: 'settings.alerts_set', changes: { alertRecipientUserIds: [] } },
      telegram: { type: 'settings.alerts_set', changes: { telegramChatId: null } },
      minimum: {
        type: 'settings.paying_set',
        changes: { minCardMinor: 500 },
        providerMinMinor: 50,
      },
      legal: {
        type: 'settings.paying_set',
        changes: { legalDetails: null },
        providerMinMinor: 50,
      },
    }
    const actor = await holding(key)
    for (const [name, command] of Object.entries(changes)) {
      const result = await run(command, actor)
      if (name === does) expect(result, name).toMatchObject({ status: 'accepted' })
      else expect(result, name).toMatchObject(denied)
    }
  })
})
