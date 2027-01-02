// What a sign-in is and holds in an organisation, read in one statement, as the restro_app role
// (D212). Skipped without a database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { TABLET_PERMISSIONS } from '../../access'
import { hasDatabase } from '../../apply/test-database'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import { type ActorFacts, factsOf, loadFacts } from './facts'

const session = () => `sess-${randomUUID()}`

describe.skipIf(!hasDatabase)('the facts of a sign-in', () => {
  let world: ServiceWorld
  let elsewhere: ServiceWorld

  beforeAll(async () => {
    world = await openServiceWorld('facts')
    elsewhere = await openServiceWorld('facts-elsewhere')
  })

  afterAll(async () => {
    await world?.close()
    await elsewhere?.close()
  })

  const read = (userId: string, sessionId = session()) =>
    loadFacts(world.app, world.tenantId, { userId, sessionId })

  it('names the person and every live role they have, with where', async () => {
    const userId = await world.addUser('admin')
    const staffMemberId = await world.addStaff(['log.view'], userId)
    const facts = await read(userId)

    expect(facts).toMatchObject({ team: false, member: true, ended: false, tablet: null })
    expect(facts.person).toEqual({ id: staffMemberId, userId, name: 'Test person' })
    expect(facts.roles.map(({ kind, venueId }) => ({ kind, venueId }))).toHaveLength(2)
    expect(facts.roles).toContainEqual(expect.objectContaining({ kind: 'admin', venueId: null }))
    expect(facts.roles).toContainEqual(
      expect.objectContaining({ kind: null, venueId: world.venueId }),
    )

    await world.owner.query(
      'update restro.role_assignments set ended_at = now() where staff_member_id = $1 and venue_id is null',
      [staffMemberId],
    )
    expect((await read(userId)).roles.map(({ kind }) => kind)).toEqual([null])
  })

  it('gives nothing to somebody who left, and nothing for what a membership’s own word says', async () => {
    const left = await world.addUser('member')
    const staffMemberId = await world.addStaff(['log.view'], left)
    await world.owner.query('update restro.staff_members set archived_at = now() where id = $1', [
      staffMemberId,
    ])
    expect(await read(left)).toMatchObject({ member: true, ended: true, person: null, roles: [] })

    const named = await world.addUser('member')
    await world.owner.query(`update restro.auth_member set role = 'owner' where user_id = $1`, [
      named,
    ])
    expect(await read(named)).toMatchObject({ member: true, person: null, roles: [] })
  })

  it('knows Restro’s team by its grant, and nobody of another organisation', async () => {
    const team = await world.addUser()
    await world.addOperator(team)
    expect(await read(team)).toMatchObject({ team: true, member: false, person: null, roles: [] })

    const stranger = await elsewhere.addUser('owner')
    expect(await read(stranger)).toMatchObject({
      team: false,
      member: false,
      person: null,
      roles: [],
    })
  })

  it('reads a shared tablet by its session: its own role, who its PIN named, and that it was stopped', async () => {
    const userId = await world.addUser('owner')
    const sessionId = session()
    const id = await world.addSharedDevice(sessionId)
    const bare = (await read(userId, sessionId)).tablet
    expect(bare).toMatchObject({ id, venueId: world.venueId, name: 'Bar tablet', person: null })
    expect(new Set(bare?.keys)).toEqual(new Set(TABLET_PERMISSIONS))

    const staffMemberId = await world.addStaff(['log.view'])
    await world.owner.query(
      'update restro.shared_devices set person_staff_member_id = $2, person_at = now() where id = $1',
      [id, staffMemberId],
    )
    // Only while the PIN they typed is theirs.
    expect((await read(userId, sessionId)).tablet?.person).toBeNull()
    await world.owner.query(
      `update restro.staff_members set pin_hmac = $2, pin_sealed = 'sealed',
              pin_set_at = now() - interval '1 hour' where id = $1`,
      [staffMemberId, 'f'.repeat(64)],
    )
    expect((await read(userId, sessionId)).tablet?.person).toEqual({
      staffMemberId,
      name: 'Waiter',
      at: expect.any(Date),
    })

    await world.owner.query('update restro.shared_devices set revoked_at = now() where id = $1', [
      id,
    ])
    expect(await read(userId, sessionId)).toMatchObject({ tablet: null, tabletStopped: true })
    expect(await read(userId)).toMatchObject({ tablet: null, tabletStopped: false })
  })

  it('uses facts already read only for the same sign-in in the same organisation', async () => {
    const userId = await world.addUser('owner')
    const sessionId = session()
    const known = await read(userId, sessionId)
    const actor = { kind: 'user', userId, sessionId } as const
    const ask = (as: typeof actor, facts: ActorFacts, at = world) =>
      withTenant(at.app, at.tenantId, (tx) => factsOf(tx, at.tenantId, as, facts))

    expect(await ask(actor, known)).toBe(known)
    expect(await ask({ ...actor, sessionId: session() }, known)).not.toBe(known)
    const other = await world.addUser('member')
    expect((await ask({ ...actor, userId: other }, known)).roles).toEqual([])
    expect((await ask(actor, known, elsewhere)).roles).toEqual([])
    // Somebody's own object is not facts, whatever it says.
    expect(await ask(actor, { ...known })).not.toBe(known)
  })
})
