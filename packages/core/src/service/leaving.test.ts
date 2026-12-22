// Leaving ends what a person has here (D141, #1252), on
// a real Postgres as the restro_app role: one transaction ends the roles, the PIN, the membership's
// worth, the installed devices, the place among the alert recipients and the shared devices signed in
// as them; an owner and another organisation keep theirs; a second removal, one later or one at the
// same moment, ends nothing twice; leaving one venue ends only what belonged to that venue.
// Skipped without a database. The sign-ins themselves are the web app's (`leaving.test.ts` there).
import { generateKeyPairSync, randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { provisionVenue } from '../apply/provision'
import { hasDatabase, testSlug } from '../apply/test-database'
import { DEFAULT_ORDERING_SETTINGS, readOrderingSettings } from '../ordering-settings'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor } from './context'
import {
  applyService,
  DEFAULT_ROLE_PERMISSIONS,
  endpointHashOf,
  readVenueAccess,
  type ServiceCommand,
  signInStanding,
} from './index'

const { publicKey } = generateKeyPairSync('x25519')
const OPTIONS = {
  sealPublicKey: publicKey,
  pinPepper: 'a-test-pepper-of-at-least-32-characters',
}
const sm = (value: unknown) => String(value) as `sm_${string}`

describe.skipIf(!hasDatabase)('leaving (as the restro_app role)', () => {
  let world: ServiceWorld
  let other: ServiceWorld
  let secondVenue: string
  let ownerId: string

  beforeAll(async () => {
    world = await openServiceWorld('leaving')
    other = await openServiceWorld('leaving-other')
    ownerId = await world.addUser('owner')
    secondVenue = (
      await provisionVenue(world.app, world.tenantId, { name: 'Second', slug: testSlug('second') })
    ).id
  })

  afterAll(async () => {
    await other?.close()
    await world?.close()
  })

  const owner = (): ServiceActor => ({ kind: 'user', userId: ownerId, sessionId: randomUUID() })
  const run = async (
    command: ServiceCommand,
    actor: ServiceActor = owner(),
    at: { tenantId: string; venueId: string } = world,
  ) =>
    (
      await applyService(
        world.app,
        command,
        {
          tenantId: at.tenantId,
          venueId: at.venueId,
          origin: 'staff',
          actor,
          jobId: `req-${randomUUID()}`,
          signedInAt: new Date(),
        },
        OPTIONS,
      )
    ).result
  const accepted = async (...args: Parameters<typeof run>) => {
    const result = await run(...args)
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    return result.details
  }
  const at = (venueId: string) => ({ tenantId: world.tenantId, venueId })

  /** Puts these accounts on the venue's alert list, as the Alerts settings do. */
  const listFor = (venueId: string, userIds: readonly string[], tenant = world) =>
    tenant.owner.query(
      `update restro.venues set settings = settings || jsonb_build_object('ordering', $2::jsonb)
        where id = $1`,
      [venueId, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, alertRecipientUserIds: userIds })],
    )
  const listOf = async (venueId: string) => {
    const { rows } = await world.owner.query<{ settings: Record<string, unknown> }>(
      'select settings from restro.venues where id = $1',
      [venueId],
    )
    return readOrderingSettings(rows[0]?.settings ?? {}).alertRecipientUserIds
  }
  const subscribe = async (tenantId: string, userId: string) => {
    const endpoint = `https://fcm.googleapis.com/fcm/send/${randomUUID()}`
    await world.owner.query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'restro', 'system', 'test-seed')`,
      [tenantId, userId, endpointHashOf(endpoint), endpoint, 'B'.repeat(87), 'a'.repeat(22)],
    )
  }
  const livePush = async (tenantId: string, userId: string) =>
    (
      await world.owner.query(
        `select 1 from restro.push_subscriptions
          where tenant_id = $1 and user_id = $2 and revoked_at is null`,
        [tenantId, userId],
      )
    ).rowCount
  const signIn = async (userId: string) => {
    const id = `se-${randomUUID()}`
    await world.owner.query(
      `insert into restro.auth_session (id, token, user_id, expires_at, active_organization_id)
       values ($1, $1, $2, now() + interval '1 day', $3)`,
      [id, userId, world.tenantId],
    )
    return id
  }
  const shareAt = async (venueId: string, sessionId: string) => {
    const id = await world.addSharedDevice(sessionId)
    await world.owner.query('update restro.shared_devices set venue_id = $2 where id = $1', [
      id,
      venueId,
    ])
    return id
  }
  const deviceLive = async (id: string) =>
    (
      await world.owner.query<{ live: boolean }>(
        'select revoked_at is null as live from restro.shared_devices where id = $1',
        [id],
      )
    ).rows[0]?.live
  const logOf = async (staffMemberId: string) =>
    (
      await world.owner.query<{
        kind: string
        to_state: string
        venue_id: string
        details: Record<string, unknown>
      }>(
        `select kind, to_state, venue_id, details from restro.log_entries
          where tenant_id = $1 and details ->> 'staffMemberId' = $2 order by seq`,
        [world.tenantId, staffMemberId],
      )
    ).rows
  const access = (userId: string, venueId = world.venueId) =>
    readVenueAccess(world.app, {
      ...at(venueId),
      actor: { kind: 'user', userId, sessionId: randomUUID() },
    })
  const standing = (userId: string, sessionId = 'none', role = 'member') =>
    withTenant(world.app, world.tenantId, (tx) => signInStanding(tx, { userId, sessionId, role }))
  /** A person with their own sign-in and a role at both venues, on both alert lists. */
  async function personAtBoth(orgRole = 'member') {
    const userId = await world.addUser(orgRole)
    const staffId = await world.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, userId)
    await accepted(
      { type: 'staff.assign', staffMemberId: sm(staffId), roleId: 'staff' },
      owner(),
      at(secondVenue),
    )
    await listFor(world.venueId, [ownerId, userId])
    await listFor(secondVenue, [userId, ownerId])
    await subscribe(world.tenantId, userId)
    return { userId, staffId: sm(staffId) }
  }

  it('ends everything the person has here in one step, and the Log says so', async () => {
    const { userId, staffId } = await personAtBoth()
    await accepted({ type: 'pin.reset', staffMemberId: staffId })
    const here = await shareAt(world.venueId, await signIn(userId))
    const there = await shareAt(secondVenue, await signIn(userId))
    expect((await access(userId)).ok).toBe(true)

    await accepted({ type: 'staff.archive', staffMemberId: staffId })

    expect(await access(userId)).toMatchObject({ ok: false, code: 'actor_unknown' })
    expect(await access(userId, secondVenue)).toMatchObject({ ok: false, code: 'actor_unknown' })
    expect(await standing(userId)).toMatchObject({ ended: true })
    expect(await livePush(world.tenantId, userId)).toBe(0)
    expect(await listOf(world.venueId)).toEqual([ownerId])
    expect(await listOf(secondVenue)).toEqual([ownerId])
    expect(await deviceLive(here)).toBe(false)
    expect(await deviceLive(there)).toBe(false)

    const log = await logOf(staffId)
    expect(log.find((entry) => entry.to_state === 'archived')?.details).toEqual({
      staffMemberId: staffId,
      signIn: 'ended',
      phonesEnded: 1,
      alertListsLeft: 2,
      devicesStopped: 2,
    })
    expect(
      log.filter((entry) => entry.kind === 'assignment.changed').map((e) => e.venue_id),
    ).toEqual(expect.arrayContaining([world.venueId, secondVenue]))
    const { rows } = await world.owner.query<{ venue_id: string }>(
      `select venue_id from restro.log_entries
        where kind = 'device.changed' and to_state = 'revoked' and details ->> 'deviceId' = any($1)`,
      [[here, there]],
    )
    expect(rows.map((row) => row.venue_id).sort()).toEqual([world.venueId, secondVenue].sort())
  })

  it('refuses a removed person’s phone and their place on an alert list from then on', async () => {
    const { userId, staffId } = await personAtBoth()
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    expect(
      await run(
        {
          type: 'push.subscribe',
          endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`,
          p256dh: 'B'.repeat(87),
          auth: 'a'.repeat(22),
        },
        { kind: 'user', userId, sessionId: 'left' },
      ),
    ).toMatchObject({ status: 'refused', code: 'actor_unknown' })
    // The screen sends the whole list back: somebody who left drops out of it, the rest is saved.
    await accepted({
      type: 'settings.alerts_set',
      changes: { alertRecipientUserIds: [ownerId, userId] },
    })
    expect(await listOf(world.venueId)).toEqual([ownerId])
  })

  it('leaves an owner who is also staff their club: only the role and the PIN end', async () => {
    const { userId, staffId } = await personAtBoth('owner')
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    expect(await access(userId)).toMatchObject({ ok: true })
    expect(await standing(userId, 'none', 'owner')).toMatchObject({ ended: false })
    expect(await livePush(world.tenantId, userId)).toBe(1)
    expect(await listOf(world.venueId)).toContain(userId)
    const log = await logOf(staffId)
    expect(log.find((entry) => entry.to_state === 'archived')?.details).toMatchObject({
      signIn: 'kept',
      phonesEnded: 0,
      alertListsLeft: 0,
      devicesStopped: 0,
    })
  })

  it('touches nothing the account has in another organisation', async () => {
    const { userId, staffId } = await personAtBoth()
    await other.owner.query(
      `insert into restro.auth_member (id, organization_id, user_id, role) values ($1, $2, $3, 'member')`,
      [`mb2-${userId}`, other.tenantId, userId],
    )
    await other.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, userId)
    await listFor(other.venueId, [userId], other)
    await subscribe(other.tenantId, userId)

    await accepted({ type: 'staff.archive', staffMemberId: staffId })

    expect(
      await readVenueAccess(other.app, {
        tenantId: other.tenantId,
        venueId: other.venueId,
        actor: { kind: 'user', userId, sessionId: 'x' },
      }),
    ).toMatchObject({ ok: true })
    expect(await livePush(other.tenantId, userId)).toBe(1)
    expect(await listOf(other.venueId)).toEqual([userId])
    await other.owner.query('delete from restro.push_subscriptions where user_id = $1', [userId])
  })

  it('removes a person without an account', async () => {
    const { staffMemberId } = await accepted({
      type: 'staff.add',
      displayName: 'Pin only',
      roleId: 'staff',
    })
    await accepted({ type: 'staff.archive', staffMemberId: sm(staffMemberId) })
    const log = await logOf(sm(staffMemberId))
    expect(log.find((entry) => entry.to_state === 'archived')?.details).toMatchObject({
      signIn: 'none',
    })
  })

  it('accepts the same removal again and ends nothing twice', async () => {
    const { staffId } = await personAtBoth()
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    const before = await logOf(staffId)
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    // From the other venue they worked at too: it is the same leaving.
    await accepted({ type: 'staff.archive', staffMemberId: staffId }, owner(), at(secondVenue))
    expect(await logOf(staffId)).toEqual(before)
    // Someone who never worked here is as unknown as before.
    expect(
      await run({ type: 'staff.archive', staffMemberId: sm(`sm_${'0'.repeat(22)}`) }),
    ).toMatchObject({ code: 'staff_missing' })
  })

  it('takes two removals at the same moment as one', async () => {
    const { userId, staffId } = await personAtBoth()
    const command = { type: 'staff.archive', staffMemberId: staffId } as const
    const answers = await world.saveTogether([() => run(command), () => run(command)])
    expect(answers.map((answer) => answer.status)).toEqual(['accepted', 'accepted'])
    expect((await logOf(staffId)).filter((e) => e.to_state === 'archived')).toHaveLength(1)
    expect((await access(userId)).ok).toBe(false)
  })

  it('answers "busy" at worst when two people are removed from two venues at once', async () => {
    for (let round = 0; round < 2; round += 1) {
      const one = await personAtBoth()
      const two = await personAtBoth()
      const [a, b] = await Promise.all([
        run({ type: 'staff.archive', staffMemberId: one.staffId }, owner(), at(world.venueId)),
        run({ type: 'staff.archive', staffMemberId: two.staffId }, owner(), at(secondVenue)),
      ])
      for (const answer of [a, b]) {
        if (answer?.status === 'refused') expect(answer.code).toBe('busy')
      }
      // Whoever was told "busy" is removed by asking again.
      await accepted({ type: 'staff.archive', staffMemberId: one.staffId })
      await accepted({ type: 'staff.archive', staffMemberId: two.staffId })
      expect((await access(one.userId)).ok).toBe(false)
      expect((await access(two.userId)).ok).toBe(false)
    }
  }, 30_000)

  it('ends only one venue’s things when the person leaves one venue', async () => {
    const { userId, staffId } = await personAtBoth()
    const here = await shareAt(world.venueId, await signIn(userId))
    const there = await shareAt(secondVenue, await signIn(userId))
    await accepted({ type: 'staff.unassign', staffMemberId: staffId })

    expect(await access(userId)).toMatchObject({ ok: true, permissions: [] })
    expect((await access(userId, secondVenue)).ok).toBe(true)
    expect(await standing(userId)).toMatchObject({ ended: false })
    expect(await listOf(world.venueId)).toEqual([ownerId])
    expect(await listOf(secondVenue)).toContain(userId)
    expect(await deviceLive(here)).toBe(false)
    expect(await deviceLive(there)).toBe(true)
    expect(await livePush(world.tenantId, userId)).toBe(1)
    const ended = (await logOf(staffId)).filter((entry) => entry.to_state === 'ended')
    expect(ended.map((entry) => entry.details)).toEqual([
      expect.objectContaining({ alertListsLeft: 1, devicesStopped: 1 }),
    ])

    // Again: nothing more, and no refusal.
    await accepted({ type: 'staff.unassign', staffMemberId: staffId })
    expect((await logOf(staffId)).filter((entry) => entry.to_state === 'ended')).toHaveLength(1)
  })

  it('lets a person who comes back use the account they had, whatever it was marked', async () => {
    const { userId, staffId } = await personAtBoth()
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    await world.owner.query(
      `update restro.auth_member set role = 'left' where organization_id = $1 and user_id = $2`,
      [world.tenantId, userId],
    )
    const { staffMemberId } = await accepted({
      type: 'staff.add',
      displayName: 'Back again',
      roleId: 'staff',
    })
    expect((await access(userId)).ok).toBe(false)
    await accepted({ type: 'staff.link_account', staffMemberId: sm(staffMemberId), userId })
    expect(await access(userId)).toMatchObject({ ok: true })
  })

  it('stays ended once the person’s row is erased, by the mark on the membership', async () => {
    const userId = await world.addUser('left')
    expect(await access(userId)).toMatchObject({ ok: false, code: 'actor_unknown' })
    expect(await standing(userId, 'none', 'left')).toMatchObject({ ended: true })
  })

  it('keeps the membership of Restro’s own team, which is how they reach the organisation', async () => {
    const { userId, staffId } = await personAtBoth()
    await world.addOperator(userId)
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    expect(await standing(userId)).toMatchObject({ ended: false })
    expect(await livePush(world.tenantId, userId)).toBe(0)
  })

  it('tells a stopped device’s sign-in from a live one and from an ordinary one', async () => {
    const userId = await world.addUser('member')
    await world.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, userId)
    const session = await signIn(userId)
    expect(await standing(userId, session)).toEqual({ ended: false, deviceStopped: false })
    const device = await shareAt(world.venueId, session)
    expect(await standing(userId, session)).toEqual({ ended: false, deviceStopped: false })
    await accepted({ type: 'device.revoke', deviceId: device as `dv_${string}` })
    expect(await standing(userId, session)).toEqual({ ended: false, deviceStopped: true })
  })
})
