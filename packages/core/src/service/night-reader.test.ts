// Who reads the night's screens, and what of them (D212): what `open` answers for each way in, and
// the reads themselves for a shared tablet whose role holds nothing of theirs. On a real Postgres as
// restro_app.
import { randomUUID } from 'node:crypto'

import { type DbPool, withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  PERMISSION_KEYS,
  PERMISSION_LIST,
  type PermissionKey,
  shippedRole,
  type VenueKey,
} from '../access'
import { hasDatabase } from '../apply/test-database'
import { newId } from '../ids'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor } from './context'
import { readNightPayments, readPaymentDetail } from './night-payments'
import {
  nightKeysOf,
  open,
  readLog,
  readNight,
  readSentOrderDetail,
  readSentOrders,
} from './night-read'
import { readTonight } from './read'

const own = (keys: readonly PermissionKey[], ...levels: readonly string[]) =>
  keys.filter((key) => levels.includes(PERMISSION_LIST[key].signIn))

describe.skipIf(!hasDatabase)('who reads the night (D212)', () => {
  let world: ServiceWorld
  let app: DbPool
  let manager: string
  let managerPerson: string
  let owner: string
  const device = `s-${randomUUID()}`

  /** What the reader holds of what the night's screens ask, or why they read nothing. */
  const reads = (actor: ServiceActor, venueId = world.venueId) =>
    withTenant(app, world.tenantId, async (tx) => {
      const opened = await open(tx, { tenantId: world.tenantId, venueId, actor })
      return opened.ok ? nightKeysOf(opened.reader) : opened.code
    })
  /** Every permission these screens ask about, in the list's order. */
  let asked: readonly VenueKey[]
  const ofTheNight = (keys: readonly PermissionKey[]) => asked.filter((key) => keys.includes(key))

  beforeAll(async () => {
    world = await openServiceWorld('night-reader')
    app = world.app
    owner = await world.addUser('owner')
    asked = nightKeysOf({ may: () => true })
    manager = await world.addUser('member')
    managerPerson = await world.addStaff([], manager)
    await world.owner.query(
      `update restro.roles set permissions = $2, kind = 'manager' where id =
         (select role_id from restro.role_assignments where staff_member_id = $1)`,
      [managerPerson, [...shippedRole('manager').permissions]],
    )
    await world.addSharedDevice(device)
  }, 60_000)
  afterAll(() => world?.close())

  const user = (userId: string, sessionId = `s-${userId}`): ServiceActor => ({
    kind: 'user',
    userId,
    sessionId,
  })

  it('asks of a person on their own sign-in what their role holds, whatever its age', async () => {
    const held = shippedRole('manager').permissions
    expect(await reads(user(manager))).toEqual(ofTheNight(held))
    expect(await reads(user(owner))).toEqual(ofTheNight(PERMISSION_KEYS))
  })

  it('asks of a tablet with nobody named its own role alone, whoever paired it', async () => {
    const held = own(shippedRole('shared_tablet').permissions, 'tap')
    for (const account of [owner, manager]) {
      expect(await reads(user(account, device))).toEqual(ofTheNight(held))
    }
  })

  it('asks of the person a PIN names their own role, up to what a PIN opens', async () => {
    const held = own(shippedRole('manager').permissions, 'tap', 'pin')
    expect(await reads({ kind: 'staff', staffMemberId: managerPerson, sessionId: device })).toEqual(
      ofTheNight(held),
    )
  })

  it('changes nothing of it while Ordering is off: the screens answer for their module', async () => {
    const before = await reads(user(manager))
    const settings = `update restro.venues set settings = jsonb_set(settings, '{modules}', $2::jsonb) where id = $1`
    await world.owner.query(settings, [world.venueId, JSON.stringify({ ordering: false })])
    try {
      expect(await reads(user(manager))).toEqual(before)
      expect(await reads(user(owner, device))).toEqual(
        ofTheNight(own(shippedRole('shared_tablet').permissions, 'tap')),
      )
    } finally {
      await world.owner.query(settings, [world.venueId, JSON.stringify({ ordering: true })])
    }
  })

  it('opens every part to Restro’s team, and nothing once their access has ended', async () => {
    const operator = await world.addUser()
    await world.addOperator(operator)
    const gone = await world.addUser()
    await world.addOperator(gone, true)
    const team = (userId: string): ServiceActor => ({
      kind: 'operator',
      userId,
      sessionId: `s-${userId}`,
    })
    expect(await reads(team(operator))).toEqual(ofTheNight(PERMISSION_KEYS))
    expect(typeof (await reads(team(gone)))).toBe('string')
  })

  it('opens nothing to somebody who left, at another venue or at a deleted one', async () => {
    expect(typeof (await reads(user(await world.addUser('left'))))).toBe('string')
    const other = newId('vn')
    await world.owner.query(
      `insert into restro.venues (id, tenant_id, name, slug, public_id, settings)
       select $1, tenant_id, 'Second', $2, $2, settings from restro.venues where id = $3`,
      [other, other.slice(3, 15).toLowerCase(), world.venueId],
    )
    expect(await reads(user(manager), other)).toBe('permission_denied')
    expect(await reads(user(owner, device), other)).not.toBeInstanceOf(Array)
    await world.owner.query('update restro.venues set archived_at = now() where id = $1', [other])
    expect(await reads(user(owner), other)).toBe('venue_archived')
  })

  it('refuses a tablet whose role holds only songs every read of Tonight and the night', async () => {
    const songs = `s-${randomUUID()}`
    const deviceId = await world.addSharedDevice(songs)
    const roleId = newId('rl')
    await world.owner.query(
      `insert into restro.roles
         (id, tenant_id, name, permissions, catalogue_seen, source, actor, job_id)
       select $1, tenant_id, 'Songs tablet', $3, catalogue_seen, source, actor, job_id
         from restro.roles where tenant_id = $2 and kind = 'shared_tablet'`,
      [
        roleId,
        world.tenantId,
        PERMISSION_KEYS.filter((key) => PERMISSION_LIST[key].area === 'songs'),
      ],
    )
    await world.owner.query(
      `update restro.shared_devices set role_id = $2, role_holder = 'any' where id = $1`,
      [deviceId, roleId],
    )
    const input = {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: user(owner, songs),
    }
    const refused = { ok: false, code: 'permission_denied' }
    expect(await readTonight(app, input)).toEqual(refused)
    expect(await readSentOrders(app, input)).toEqual(refused)
    const sentOrderId = await world.addSentOrder({
      tableId: world.tables[0] as string,
      sittingId: await world.openSitting(world.tables[0] as string),
      actionId: randomUUID(),
      reference: 'K7F',
    })
    expect(await readSentOrderDetail(app, { ...input, sentOrderId })).toEqual(refused)
    expect(await readNight(app, input)).toEqual(refused)
    expect(await readNightPayments(app, input)).toEqual(refused)
    expect(await readPaymentDetail(app, { ...input, paymentId: newId('py') })).toEqual(refused)
    expect(await readLog(app, input)).toEqual(refused)
  })
})
