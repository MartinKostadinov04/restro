// Leaving ends what a person has here (D141, #1252), on
// a real Postgres as the restro_app role: one transaction ends the roles, the PIN, the membership's
// worth, the installed devices, the place among the alert recipients and the shared devices signed in
// as them; an owner or an admin leaves like anybody else, as long as an owner who can sign in is left
// (D212); another organisation keeps its own; a second removal, one later or one at the
// same moment, ends nothing twice; leaving one venue ends only what belonged to that venue.
// Skipped without a database. The sign-ins themselves are the web app's (`leaving.test.ts` there).

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { withTenant } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hasDatabase, testSlug } from '../apply/test-database'
import { newId } from '../ids'
import { DEFAULT_ORDERING_SETTINGS, readOrderingSettings } from '../ordering-settings'
import { DEFAULT_ROLE_PERMISSIONS } from '../testing/old-permissions/list'
import { prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import { readFacts } from './access/facts'
import type { ServiceActor } from './context'
import {
  applyService,
  endpointHashOf,
  readStaffSettings,
  readTonight,
  readVenueAccess,
  refusalToLinkTelegram,
  type ServiceCommand,
  signInStandingOf,
} from './index'
import { whoOf } from './night-read'
import { keysHeld } from './testing/old-ticks'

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
      await prepareVenue(world.app, world.tenantId, { name: 'Second', slug: testSlug('second') })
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
  const held = (userId: string) =>
    keysHeld(world.app, {
      tenantId: world.tenantId,
      venueId: world.venueId,
      actor: { kind: 'user', userId, sessionId: randomUUID() },
    })
  const standing = (userId: string, sessionId = 'none') =>
    withTenant(world.app, world.tenantId, async (tx) =>
      signInStandingOf(await readFacts(tx, world.tenantId, { userId, sessionId })),
    )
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
      ownPhonesEnded: 0,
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

  /** A password, so the account counts as one that can sign in. */
  const givePassword = (userId: string) =>
    world.owner.query(
      `insert into restro.auth_account (id, account_id, provider_id, user_id, password)
       values ($1, $2, 'credential', $2, 'a-hash') on conflict do nothing`,
      [`ac-${userId}`, userId],
    )

  it.each(['owner', 'admin'] as const)(
    'ends everything an %s has when another owner can sign in, in their open session too',
    async (kind) => {
      await givePassword(ownerId)
      const { userId, staffId } = await personAtBoth(kind)
      const session = await signIn(userId)
      const open = () =>
        readVenueAccess(world.app, {
          ...at(world.venueId),
          actor: { kind: 'user', userId, sessionId: session },
        })
      expect(await open()).toMatchObject({ ok: true })
      await accepted({ type: 'staff.archive', staffMemberId: staffId })
      expect(await open()).toMatchObject({ ok: false, code: 'actor_unknown' })
      expect(await access(userId, secondVenue)).toMatchObject({ ok: false })
      expect(await standing(userId, session)).toMatchObject({ ended: true })
      expect(await livePush(world.tenantId, userId)).toBe(0)
      expect(await listOf(world.venueId)).not.toContain(userId)
      expect(await listOf(secondVenue)).not.toContain(userId)
      expect(
        (await logOf(staffId)).find((entry) => entry.to_state === 'archived')?.details,
      ).toMatchObject({ signIn: 'ended', phonesEnded: 1, alertListsLeft: 2 })
    },
  )

  it('keeps the last owner who can sign in: they are neither removed nor lose their account', async () => {
    const alone = await openServiceWorld('leaving-alone')
    try {
      const userId = await alone.addUser('owner')
      await givePassword(userId)
      const staffMemberId = sm(await alone.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, userId))
      const actor = { kind: 'user', userId, sessionId: randomUUID() } as const
      for (const command of [
        { type: 'staff.archive', staffMemberId },
        { type: 'staff.link_account', staffMemberId, userId: null },
      ] as const) {
        expect(await run(command, actor, alone)).toMatchObject({ code: 'last_owner' })
      }
      expect(await readVenueAccess(alone.app, { ...alone, actor })).toMatchObject({ ok: true })
    } finally {
      await alone.close()
    }
  })

  it('leaves an owner taken off one venue everything they have there', async () => {
    const { userId, staffId } = await personAtBoth('owner')
    const device = await shareAt(world.venueId, await signIn(userId))
    await accepted({ type: 'staff.unassign', staffMemberId: staffId })
    expect(await access(userId)).toMatchObject({ ok: true })
    expect(await held(userId)).toContain('roles.edit')
    expect(await listOf(world.venueId)).toContain(userId)
    expect(await deviceLive(device)).toBe(true)
    expect(await livePush(world.tenantId, userId)).toBe(1)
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
  }, 30_000)

  /** A venue whose id sorts before every other's, so that a command on all of them asks for it first. */
  const withFirstVenue = async (test: (venueId: string) => Promise<void>) => {
    const gate = (
      await prepareVenue(world.app, world.tenantId, { name: 'Gate', slug: testSlug('gate') })
    ).id
    const first = `vn_${'0'.repeat(22)}`
    await world.owner.query('update restro.venues set id = $2 where id = $1', [gate, first])
    try {
      await test(first)
    } finally {
      await world.owner.query(
        `update restro.venues set id = $2, archived_at = now() where id = $1`,
        [first, gate],
      )
    }
  }

  it.each(['staff.archive', 'staff.unassign'] as const)(
    'lets two %s of two venues wait for the same row, never for each other',
    async (type) => {
      const one = await personAtBoth()
      const two = await personAtBoth()
      // Holding the first venue until both wait for it: a command that had already taken its own by
      // then would hold what the other one asks for next.
      await withFirstVenue(async (first) => {
        const holder = await world.owner.connect()
        try {
          await holder.query('begin')
          const { rows: own } = await holder.query<{ pid: number }>(
            'select pg_backend_pid() as pid',
          )
          await holder.query('select 1 from restro.venues where id = $1 for update', [first])
          const answers = Promise.all([
            run({ type, staffMemberId: one.staffId }, owner(), at(world.venueId)),
            run({ type, staffMemberId: two.staffId }, owner(), at(secondVenue)),
          ])
          await expect
            .poll(
              async () =>
                (
                  await world.owner.query<{ n: number }>(
                    `with recursive waits as (
                       select pid from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))
                       union
                       select a.pid from pg_stat_activity a, waits w
                        where w.pid = any(pg_blocking_pids(a.pid)))
                     select count(*)::int as n from waits`,
                    [own[0]?.pid],
                  )
                ).rows[0]?.n,
              { timeout: 10_000 },
            )
            .toBe(2)
          await holder.query('commit')
          expect((await answers).map((a) => (a.status === 'refused' ? a.code : a.status))).toEqual([
            'accepted',
            'accepted',
          ])
        } finally {
          await holder.query('rollback')
          holder.release()
        }
      })
    },
    30_000,
  )

  it('answers "busy" when something else waits for it, and it can be asked again', async () => {
    const { userId, staffId } = await personAtBoth()
    const command = { type: 'staff.archive', staffMemberId: staffId } as const
    await withFirstVenue(async (first) => {
      const holder = await world.owner.connect()
      try {
        await holder.query('begin')
        await holder.query('select 1 from restro.venues where id = $1 for update', [secondVenue])
        // The removal holds the first venue and waits for this one; then this one asks for the first.
        // Postgres ends the one that has waited longest, and without its handling this test fails.
        const answer = run(command)
        await holder.query(
          `do $$ begin
             while not exists (
               select 1 from pg_locks w where not w.granted and pg_backend_pid() = any(pg_blocking_pids(w.pid)))
             loop perform pg_sleep(0.01); end loop;
             -- Well before the removal looks for a deadlock, a second after it began to wait.
             perform pg_sleep(0.3);
             perform 1 from restro.venues where id = '${first}' for update;
           end $$`,
        )
        expect(await answer).toMatchObject({ status: 'refused', code: 'busy' })
      } finally {
        await holder.query('rollback')
        holder.release()
      }
    })
    await accepted(command)
    expect((await access(userId)).ok).toBe(false)
  }, 30_000)

  it('ends only one venue’s things when the person leaves one venue', async () => {
    const { userId, staffId } = await personAtBoth()
    const here = await shareAt(world.venueId, await signIn(userId))
    const there = await shareAt(secondVenue, await signIn(userId))
    await accepted({ type: 'staff.unassign', staffMemberId: staffId })

    expect(await access(userId)).toMatchObject({ ok: true })
    expect(await held(userId)).toEqual([])
    expect((await access(userId, secondVenue)).ok).toBe(true)
    expect(await standing(userId)).toMatchObject({ ended: false })
    expect(await listOf(world.venueId)).toEqual([ownerId])
    expect(await listOf(secondVenue)).toContain(userId)
    expect(await deviceLive(here)).toBe(false)
    expect(await deviceLive(there)).toBe(true)
    expect(await livePush(world.tenantId, userId)).toBe(1)
    const ended = (await logOf(staffId)).filter((entry) => entry.to_state === 'ended')
    // In the organisation's Log and in this venue's.
    expect(ended.map(({ venue_id, details }) => ({ venue_id, ...details }))).toEqual(
      [null, world.venueId].map((venue_id) =>
        expect.objectContaining({ venue_id, alertListsLeft: 1, devicesStopped: 1 }),
      ),
    )

    // Again: nothing more, and no refusal.
    await accepted({ type: 'staff.unassign', staffMemberId: staffId })
    expect((await logOf(staffId)).filter((entry) => entry.to_state === 'ended')).toHaveLength(2)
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
    expect(await standing(userId)).toMatchObject({ ended: true })
  })

  it('ends the membership of an account of Restro’s team like any other: the grant is apart (D211)', async () => {
    const { userId, staffId } = await personAtBoth()
    await world.addOperator(userId)
    await accepted({ type: 'staff.archive', staffMemberId: staffId })
    expect(await standing(userId)).toMatchObject({ ended: true })
    expect(await access(userId)).toMatchObject({ ok: false, code: 'actor_unknown' })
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

  describe('unlinking the account', () => {
    it.each(['unlinked', 'replaced'] as const)(
      'ends what the old account has here (%s), and the person keeps working with their PIN',
      async (how) => {
        const { userId, staffId } = await personAtBoth()
        const device = await shareAt(secondVenue, await signIn(userId))
        const next = how === 'unlinked' ? null : await world.addUser('member')
        const details = await accepted({
          type: 'staff.link_account',
          staffMemberId: staffId,
          userId: next,
        })
        expect(details).toEqual({ staffMemberId: staffId, signIn: 'ended' })

        expect(await access(userId)).toMatchObject({ ok: false, code: 'actor_unknown' })
        expect(await standing(userId)).toMatchObject({ ended: true })
        expect(await livePush(world.tenantId, userId)).toBe(0)
        expect(await listOf(world.venueId)).toEqual([ownerId])
        expect(await listOf(secondVenue)).toEqual([ownerId])
        expect(await deviceLive(device)).toBe(false)
        if (next !== null) expect(await access(next)).toMatchObject({ ok: true })
        const log = (await logOf(staffId)).at(-1)
        expect(log).toMatchObject({
          to_state: how === 'unlinked' ? 'account_unlinked' : 'account_linked',
          details: { signIn: 'ended', phonesEnded: 1, alertListsLeft: 2, devicesStopped: 1 },
        })
        expect(JSON.stringify(log)).not.toContain(userId)

        // The person themselves stays, and removing them for good afterwards leaves both out.
        const team = await readStaffSettings(world.app, { ...world, actor: owner() })
        if (!team.ok) throw new Error(team.code)
        expect(team.settings.staff.filter((person) => person.id === staffId)).toHaveLength(1)
        await accepted({ type: 'staff.archive', staffMemberId: staffId })
        expect((await access(userId)).ok).toBe(false)
        if (next !== null) expect((await access(next)).ok).toBe(false)
      },
    )

    it('brings the person back when the same account is linked again, as often as it happens', async () => {
      const { userId, staffId } = await personAtBoth()
      for (let turn = 0; turn < 2; turn += 1) {
        await accepted({ type: 'staff.link_account', staffMemberId: staffId, userId: null })
        expect((await access(userId)).ok).toBe(false)
        await accepted({ type: 'staff.link_account', staffMemberId: staffId, userId })
        expect(await access(userId)).toMatchObject({ ok: true })
        expect((await access(userId, secondVenue)).ok).toBe(true)
      }
      // The access only: alerts and shared devices are set up again.
      expect(await listOf(world.venueId)).toEqual([ownerId])
      const { rows } = await world.owner.query(
        'select 1 from restro.staff_members where user_id = $1 and archived_at is not null',
        [userId],
      )
      expect(rows).toHaveLength(1)
    })

    /** The name both readers give the account: the Log's, and a pause's on the Tonight screen. */
    const namesOf = async (userId: string) => {
      const logged = await withTenant(world.app, world.tenantId, (tx) =>
        whoOf(tx, [`user:${userId}`]),
      )
      const tonight = await readTonight(world.app, { ...at(world.venueId), actor: owner() })
      if (!tonight.ok) throw new Error(tonight.code)
      const pause = newId('pa')
      await world.owner.query(
        `insert into restro.pauses (id, tenant_id, venue_id, service_date, scope, target_id, cause,
                                    restro_started, source, actor, job_id)
         values ($1, $2, $3, $4, 'venue', $3, 'staff', false, 'staff', $5, 'test-seed')`,
        [pause, world.tenantId, world.venueId, tonight.tonight.serviceDate, `user:${userId}`],
      )
      const paused = await readTonight(world.app, { ...at(world.venueId), actor: owner() })
      await world.owner.query('delete from restro.pauses where id = $1', [pause])
      if (!paused.ok) throw new Error(paused.code)
      return [
        logged.get(`user:${userId}`),
        paused.tonight.pauses.find((row) => row.id === pause)?.startedBy,
      ]
    }
    const called = (name: string) => [{ kind: 'person', name }, name]
    const person = async (name: string, userId?: string) => {
      const id = await world.addStaff(DEFAULT_ROLE_PERMISSIONS.staff, userId)
      await world.owner.query('update restro.staff_members set display_name = $2 where id = $1', [
        id,
        name,
      ])
      return id
    }
    /** Writes one of the account's rows again, so the database returns it last. */
    const rewrite = (userId: string, name: string) =>
      world.owner.query(
        `update restro.staff_members set updated_at = updated_at
          where user_id = $1 and display_name = $2`,
        [userId, name],
      )

    it('names whoever has the account now, or had it last, in the Log and on the Tonight screen', async () => {
      const userId = await world.addUser('member')
      const ana = await person('Ana', userId)
      const boris = await person('Boris')
      const link = (staffMemberId: string, to: string | null) =>
        accepted({ type: 'staff.link_account', staffMemberId: sm(staffMemberId), userId: to })
      await link(ana, null)
      expect(await namesOf(userId)).toEqual(called('Ana'))
      await link(boris, userId)
      for (const last of ['Ana', 'Boris']) {
        await rewrite(userId, last)
        expect(await namesOf(userId), last).toEqual(called('Boris'))
      }
      // Unlinked from Boris too: nobody has it, and Boris had it last.
      await link(boris, null)
      for (const last of ['Ana', 'Boris']) {
        await rewrite(userId, last)
        expect(await namesOf(userId), last).toEqual(called('Boris'))
      }
      // And back to Ana, who then leaves for good.
      await link(ana, userId)
      await accepted({ type: 'staff.archive', staffMemberId: sm(ana) })
      for (const last of ['Boris', 'Ana']) {
        await rewrite(userId, last)
        expect(await namesOf(userId), last).toEqual(called('Ana'))
      }
    })

    it.each(['owner', 'admin'] as const)(
      'ends everything the old account of an %s has here',
      async (kind) => {
        await givePassword(ownerId)
        const { userId, staffId } = await personAtBoth(kind)
        expect(
          await accepted({ type: 'staff.link_account', staffMemberId: staffId, userId: null }),
        ).toEqual({ staffMemberId: staffId, signIn: 'ended' })
        expect(await access(userId)).toMatchObject({ ok: false, code: 'actor_unknown' })
        expect(await livePush(world.tenantId, userId)).toBe(0)
        expect(await listOf(world.venueId)).not.toContain(userId)
      },
    )
  })

  describe('a person with no role at any venue', () => {
    /** A user whose role at the venue holds just these. */
    const holder = async (permissions: string[]): Promise<ServiceActor> => {
      const userId = await world.addUser('member')
      await world.addStaff(permissions as never, userId)
      return { kind: 'user', userId, sessionId: randomUUID() }
    }
    const roleless = async () => {
      const userId = await world.addUser('member')
      const staffId = sm(await world.addStaff(['alerts.answer', 'sold_out'], userId))
      await accepted({ type: 'staff.unassign', staffMemberId: staffId })
      return { userId, staffId }
    }
    const listed = async (actor: ServiceActor, venueId = world.venueId) => {
      const team = await readStaffSettings(world.app, { ...at(venueId), actor })
      if (!team.ok) throw new Error(team.code)
      return team.settings.withoutRole.map((person) => person.id)
    }

    it('is listed at their last venue and can be removed for good there', async () => {
      const { userId, staffId } = await roleless()
      const manager = await holder(['settings.roles', 'alerts.answer', 'sold_out'])
      expect(await listed(manager)).toContain(staffId)
      await accepted({ type: 'staff.archive', staffMemberId: staffId }, manager)
      expect((await access(userId)).ok).toBe(false)
      expect(await listed(manager)).not.toContain(staffId)
      expect(await listed(owner())).not.toContain(staffId)
      // The same removal again is the same removal.
      await accepted({ type: 'staff.archive', staffMemberId: staffId }, manager)
    })

    it('is named as who signs in with their account only to a reader who is shown them', async () => {
      const { userId, staffId } = await roleless()
      const less = await holder(['settings.roles', 'alerts.answer'])
      const team = await readStaffSettings(world.app, { ...at(world.venueId), actor: less })
      if (!team.ok) throw new Error(team.code)
      expect(await listed(less)).not.toContain(staffId)
      const { rows } = await world.owner.query<{ display_name: string }>(
        'select display_name from restro.staff_members where id = $1',
        [staffId],
      )
      expect(team.settings.accountHolders.has(userId)).toBe(false)
      expect(team.settings.hiddenAccounts.has(userId)).toBe(true)
      const whole = await readStaffSettings(world.app, { ...at(world.venueId), actor: owner() })
      if (!whole.ok) throw new Error(whole.code)
      expect(whole.settings.accountHolders.get(userId)).toBe(rows[0]?.display_name)
      await accepted({ type: 'staff.archive', staffMemberId: staffId })
      const after = await readStaffSettings(world.app, { ...at(world.venueId), actor: less })
      expect(after.ok && after.settings.hiddenAccounts.has(userId)).toBe(false)
    })

    it('needs settings.roles and everything the last role held', async () => {
      const { staffId } = await roleless()
      const command = { type: 'staff.archive', staffMemberId: staffId } as const
      const less = await holder(['settings.roles', 'alerts.answer'])
      expect(await run(command, less)).toMatchObject({ code: 'permission_denied' })
      expect(await listed(less)).not.toContain(staffId)
      const without = await holder(['alerts.answer', 'sold_out'])
      expect(await run(command, without)).toMatchObject({ code: 'permission_denied' })
    })

    it('is another venue’s to remove for nobody but an owner or admin', async () => {
      const { staffId } = await roleless()
      const command = { type: 'staff.archive', staffMemberId: staffId } as const
      const manager = await holder(['settings.roles', 'alerts.answer', 'sold_out'])
      const managerId = manager.kind === 'user' ? manager.userId : ''
      const { rows } = await world.owner.query<{ id: string }>(
        'select id from restro.staff_members where user_id = $1',
        [managerId],
      )
      await accepted(
        { type: 'staff.assign', staffMemberId: sm(rows[0]?.id), roleId: 'owner' },
        owner(),
        at(secondVenue),
      )
      expect(await run(command, manager, at(secondVenue))).toMatchObject({ code: 'staff_missing' })
      expect(await listed(manager, secondVenue)).not.toContain(staffId)
      expect(await listed(owner(), secondVenue)).toContain(staffId)
      await accepted(command, owner(), at(secondVenue))
      await accepted(command, owner(), at(secondVenue))
    })

    it('covers a last venue that was deleted: an owner removes them from a venue that is left', async () => {
      const gone = (
        await prepareVenue(world.app, world.tenantId, { name: 'Gone', slug: testSlug('gone') })
      ).id
      const { staffMemberId } = await accepted(
        { type: 'staff.add', displayName: 'From the old place', roleId: 'staff' },
        owner(),
        at(gone),
      )
      const staffId = sm(staffMemberId)
      expect(await listed(owner())).not.toContain(staffId)
      await world.owner.query('update restro.venues set archived_at = now() where id = $1', [gone])
      expect(await listed(owner())).toContain(staffId)
      await accepted({ type: 'staff.archive', staffMemberId: staffId })
      expect(await listed(owner())).not.toContain(staffId)
    })

    it('stays another venue’s person while they have a role there', async () => {
      const { staffId } = await personAtBoth()
      await accepted({ type: 'staff.unassign', staffMemberId: staffId })
      expect(await listed(owner())).not.toContain(staffId)
      expect(await run({ type: 'staff.archive', staffMemberId: staffId })).toMatchObject({
        code: 'staff_missing',
      })
    })

    describe('who has a role for the whole organisation', () => {
      /** An owner or admin who works at no venue. */
      const everywhere = async (kind: 'owner' | 'admin') => {
        const userId = await world.addUser(kind)
        const { rows } = await world.owner.query<{ id: string }>(
          'select id from restro.staff_members where user_id = $1',
          [userId],
        )
        return { userId, staffId: sm(rows[0]?.id) }
      }
      const as = (userId: string): ServiceActor => ({
        kind: 'user',
        userId,
        sessionId: randomUUID(),
      })
      const row = async (actor: ServiceActor, staffId: string, venueId = world.venueId) => {
        const team = await readStaffSettings(world.app, { ...at(venueId), actor })
        if (!team.ok) throw new Error(team.code)
        return team.settings.withoutRole.find((person) => person.id === staffId)
      }
      /** A manager who may also give roles here. */
      const manager = () => holder([...DEFAULT_ROLE_PERMISSIONS.manager, 'settings.roles'])
      const linkRefusal = (actor: ServiceActor, staffMemberId: string) =>
        refusalToLinkTelegram(world.app, {
          ...at(world.venueId),
          actor,
          signedInAt: new Date(),
          staffMemberId,
        })

      it.each([
        ['owner', 'Owner'],
        ['admin', 'Admin'],
      ] as const)(
        'lists an %s, who gets a role here, keeps the one they have and can link Telegram',
        async (kind, name) => {
          const { userId, staffId } = await everywhere(kind)
          const giver = await manager()
          expect(await row(giver, staffId)).toMatchObject({ organizationRole: name })
          const before = await access(userId)
          const link = () =>
            applyService(world.app, telegram, {
              ...at(world.venueId),
              origin: 'worker',
              actor: { kind: 'system' },
              jobId: `tg-${randomUUID()}`,
            }).then(({ result }) => result)
          const telegram = {
            type: 'telegram.link',
            what: 'person',
            staffMemberId: staffId,
            telegramUserId: String(Math.floor(Math.random() * 1e12)),
          } as const
          expect(await link()).toMatchObject({ code: 'staff_missing' })

          // The manager holds less than they do, so only an owner changes what they have.
          const covered = async (actor: ServiceActor) => {
            const team = await readStaffSettings(world.app, { ...at(world.venueId), actor })
            return team.ok && team.settings.coveredPeople.has(staffId)
          }
          expect([await covered(giver), await covered(owner())]).toEqual([false, true])
          const assign = { type: 'staff.assign', staffMemberId: staffId, roleId: 'staff' } as const
          expect(await run(assign, giver)).toMatchObject({ code: 'permission_denied' })
          await accepted(assign)

          expect(await row(giver, staffId)).toBeUndefined()
          const { rows } = await world.owner.query<{ kind: string; venue_id: string | null }>(
            `select r.kind, a.venue_id from restro.role_assignments a
               join restro.roles r on r.id = a.role_id
              where a.staff_member_id = $1 and a.ended_at is null order by a.venue_id nulls first`,
            [staffId],
          )
          expect(rows).toEqual([
            { kind, venue_id: null },
            { kind: 'staff', venue_id: world.venueId },
          ])
          expect(await access(userId)).toEqual(before)
          expect(await link()).toMatchObject({ status: 'accepted' })
        },
      )

      it('is given a role only by whoever may give one here', async () => {
        const { staffId } = await everywhere('admin')
        const command = { type: 'staff.assign', staffMemberId: staffId, roleId: 'manager' } as const
        const waiter = await holder(['alerts.answer', 'sold_out'])
        expect(await run(command, waiter)).toMatchObject({ code: 'permission_denied' })
        const less = await holder(['settings.roles', 'alerts.answer'])
        expect(await run(command, less)).toMatchObject({ code: 'permission_not_held' })
        expect(await row(less, staffId)).toMatchObject({ id: staffId })
      })

      it('is on no list while they work at another venue, and on it once that is over', async () => {
        const { staffId } = await everywhere('admin')
        const assign = { type: 'staff.assign', staffMemberId: staffId, roleId: 'staff' } as const
        await accepted(assign, owner(), at(secondVenue))
        expect(await row(owner(), staffId)).toBeUndefined()
        await accepted({ type: 'staff.unassign', staffMemberId: staffId }, owner(), at(secondVenue))
        expect(await row(owner(), staffId)).toMatchObject({ removable: true })
      })

      it('offers the removal to nobody the server would refuse', async () => {
        await givePassword(ownerId)
        const people = { owner: await everywhere('owner'), admin: await everywhere('admin') }
        const otherAdmin = as((await everywhere('admin')).userId)
        const answers: [ServiceActor, 'owner' | 'admin', boolean][] = [
          [await manager(), 'owner', false],
          [await manager(), 'admin', false],
          [otherAdmin, 'owner', false],
          [otherAdmin, 'admin', true],
          [owner(), 'owner', true],
        ]
        for (const [actor, kind, removable] of answers) {
          const { staffId } = people[kind]
          expect(await row(actor, staffId)).toMatchObject({ removable })
          const result = await run({ type: 'staff.archive', staffMemberId: staffId }, actor)
          expect(result).toMatchObject(
            removable ? { status: 'accepted' } : { code: 'permission_denied' },
          )
        }
      })

      it('keeps the last owner on the list, and in the organisation', async () => {
        const alone = await openServiceWorld('leaving-listed')
        try {
          const userId = await alone.addUser('owner')
          await givePassword(userId)
          const actor = as(userId)
          const team = await readStaffSettings(alone.app, { ...alone, actor })
          if (!team.ok) throw new Error(team.code)
          const [self] = team.settings.withoutRole
          expect(self).toMatchObject({ accountUserId: userId, removable: false })
          expect(
            await run({ type: 'staff.archive', staffMemberId: sm(self?.id) }, actor, alone),
          ).toMatchObject({ code: 'last_owner' })
        } finally {
          await alone.close()
        }
      })

      it.each(['owner', 'admin'] as const)(
        'leaves an %s who also works here out of a manager’s hands',
        async (kind) => {
          await givePassword(ownerId)
          const { userId, staffId } = await everywhere(kind)
          const giver = await manager()
          await accepted({ type: 'staff.assign', staffMemberId: staffId, roleId: 'staff' })
          const commands: readonly ServiceCommand[] = [
            { type: 'staff.archive', staffMemberId: staffId },
            { type: 'staff.link_account', staffMemberId: staffId, userId: null },
            { type: 'staff.link_telegram', staffMemberId: staffId, telegramUserId: null },
            { type: 'pin.reset', staffMemberId: staffId },
            { type: 'pin.reveal', staffMemberIds: [staffId] },
            { type: 'staff.rename', staffMemberId: staffId, displayName: 'Another name' },
          ]
          for (const command of commands) {
            expect(await run(command, giver), command.type).toMatchObject({
              code: 'permission_denied',
            })
          }
          expect(await linkRefusal(giver, staffId)).toBe('permission_denied')
          // They do these for themselves, and an owner does them for anybody.
          for (const actor of [as(userId), owner()]) {
            for (const command of commands.slice(2)) await accepted(command, actor)
            expect(await linkRefusal(actor, staffId)).toBeNull()
          }
        },
      )
    })
  })

  it('compares what both hold at every venue when a Telegram link is made', async () => {
    const { userId, staffId } = await personAtBoth()
    const makerId = await world.addUser('member')
    await world.addStaff([...DEFAULT_ROLE_PERMISSIONS.manager, 'settings.alerts'], makerId)
    const refusal = (accountId: string, venueId = world.venueId) =>
      refusalToLinkTelegram(world.app, {
        ...at(venueId),
        actor: { kind: 'user', userId: accountId, sessionId: randomUUID() },
        signedInAt: new Date(),
        staffMemberId: staffId,
      })
    // They have a role at the second venue as well, where the maker has none.
    expect(await refusal(makerId)).toBe('permission_denied')
    expect(await refusal(userId)).toBeNull()
    expect(await refusal(ownerId)).toBeNull()
    await accepted({ type: 'staff.unassign', staffMemberId: staffId }, owner(), at(secondVenue))
    expect(await refusal(makerId)).toBeNull()
    expect(await refusal(ownerId, secondVenue)).toBe('staff_missing')
  })

  it('tells which people have a role where a Telegram group is linked', async () => {
    const { staffId } = await personAtBoth()
    const group = async () => {
      const team = await readStaffSettings(world.app, { ...world, actor: owner() })
      if (!team.ok) throw new Error(team.code)
      const person = team.settings.staff.find((candidate) => candidate.id === staffId)
      return [team.settings.telegramGroup, person?.telegramGroup]
    }
    expect(await group()).toEqual([false, false])
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering,telegramChatId}', '"-100"')
        where id = $1`,
      [secondVenue],
    )
    expect(await group()).toEqual([false, true])
    await listFor(world.venueId, [])
    await world.owner.query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering,telegramChatId}', '"-200"')
        where id = $1`,
      [world.venueId],
    )
    expect(await group()).toEqual([true, true])
  })
})
