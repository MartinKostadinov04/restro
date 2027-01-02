// The organisation form of the service path (D212; ticket #1270) on a real Postgres, as the
// restro_app role: owners are made and ended, the last one who can sign in stays, a half-made
// owner is repaired, and neither form takes the other one's commands. Skipped without a database.

import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PERMISSION_LIST_VERSION, SHIPPED_ROLES, type ShippedRole, shippedRole } from '../../access'
import { hasDatabase, testSlug } from '../../apply/test-database'
import { newId } from '../../ids'
import { newPermissionsOfRole } from '../../testing/old-permissions/convert'
import { withoutTimeLimits } from '../../testing/overlap'
import { prepareVenue } from '../../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../../testing/service-world'
import type { ServiceActor, ServiceContext } from '../context'
import { DEVICE_ACCOUNT_EMAIL_DOMAIN } from '../device-pairing'
import { applyOrganization, applyService, type ServiceCommand } from '../index'
import type { OrganizationCommand } from './commands'
import type { OrganizationContext } from './context'

type Person = Extract<ServiceActor, { kind: 'user' | 'operator' }>

describe.skipIf(!hasDatabase)('the organisation form (as the restro_app role)', () => {
  let world: ServiceWorld

  beforeEach(async () => {
    world = await openServiceWorld('organization')
  })

  afterEach(async () => {
    await world?.close()
  })

  const user = (userId: string): Person => ({
    kind: 'user',
    userId,
    sessionId: `sess-${randomUUID()}`,
  })
  const asPerson = (actor: Person, signedInAt = new Date()): OrganizationContext => ({
    origin: 'staff',
    tenantId: world.tenantId,
    actor,
    jobId: `req-${randomUUID()}`,
    signedInAt,
  })
  const asWorker = (): OrganizationContext => ({
    origin: 'worker',
    tenantId: world.tenantId,
    actor: { kind: 'system' },
    jobId: `job-${randomUUID()}`,
  })
  const first = (userId: string) =>
    applyOrganization(world.app, { type: 'owner.first', userId, displayName: 'Ana' }, asWorker())
  const add = (userId: string, actor: Person) =>
    applyOrganization(
      world.app,
      { type: 'owner.add', userId, displayName: 'Boris' },
      asPerson(actor),
    )
  const remove = (staffMemberId: string, actor: Person) =>
    applyOrganization(
      world.app,
      { type: 'owner.remove', staffMemberId: staffMemberId as `sm_${string}` },
      asPerson(actor),
    )

  /** An account of the organisation that signs in with a password, unless told otherwise. */
  const member = async (role = 'member') => {
    const userId = await world.addUser(role)
    await world.owner.query(
      `insert into restro.auth_account (id, account_id, provider_id, user_id, password)
       values ($1, $2, 'credential', $2, $3)`,
      [`ac-${userId}`, userId, 'a-hash'],
    )
    return userId
  }
  const made = async (result: Awaited<ReturnType<typeof first>>) => {
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    return String(result.details?.staffMemberId)
  }
  /** Two owners who can both sign in. */
  const twoOwners = async () => {
    const [ana, boris] = [await member(), await member()]
    const anaId = await made(await first(ana))
    const borisId = await made(await add(boris, user(ana)))
    return { ana, anaId, boris, borisId }
  }

  const rows = async <T extends object>(text: string, values: unknown[] = []) =>
    (await world.owner.query<T>(text, [world.tenantId, ...values])).rows
  const liveOwners = async () =>
    (
      await rows<{ staff_member_id: string }>(
        `select staff_member_id from restro.role_assignments
          where tenant_id = $1 and role_holder = 'owner' and ended_at is null
          order by staff_member_id`,
      )
    ).map((row) => row.staff_member_id)
  const counts = async () => {
    const [row] = await rows(
      `select (select count(*)::int from restro.staff_members where tenant_id = $1) as people,
              (select count(*)::int from restro.roles where tenant_id = $1) as roles,
              (select count(*)::int from restro.role_assignments where tenant_id = $1) as held,
              (select count(*)::int from restro.log_entries
                where tenant_id = $1 and venue_id is null) as entries`,
    )
    return row
  }
  const WHOLE = { people: 1, roles: 1, held: 1, entries: 3 }

  it('makes the person, the Owner role as shipped, and the assignment, with their Log', async () => {
    const ana = await member()
    const second = await prepareVenue(world.app, world.tenantId, {
      name: 'Bar',
      slug: testSlug('bar'),
    })
    const staffMemberId = await made(await first(ana))

    const [role] = await rows<{ id: string }>('select * from restro.roles where tenant_id = $1')
    expect(role).toMatchObject({
      kind: 'owner',
      name: shippedRole('owner').name,
      permissions: [...shippedRole('owner').permissions],
      edited_at: null,
      catalogue_seen: PERMISSION_LIST_VERSION,
    })
    expect(await rows('select * from restro.role_assignments where tenant_id = $1')).toEqual([
      expect.objectContaining({
        staff_member_id: staffMemberId,
        role_id: role?.id,
        venue_id: null,
        ended_at: null,
      }),
    ])

    const entries = await rows<{ venue_id: string | null; service_date: unknown }>(
      `select venue_id, service_date, kind, to_state, retention, details from restro.log_entries
        where tenant_id = $1 and kind in ('staff.changed', 'role.changed', 'assignment.changed')
        order by seq`,
    )
    const ofOrganization = entries.filter((entry) => entry.venue_id === null)
    expect(ofOrganization).toMatchObject([
      { kind: 'staff.changed', to_state: 'added', service_date: null, retention: 'record' },
      { kind: 'role.changed', to_state: 'created', service_date: null },
      {
        kind: 'assignment.changed',
        to_state: 'assigned',
        service_date: null,
        details: { staffMemberId, rolesAfter: role?.id },
      },
    ])
    expect(ofOrganization[2]).not.toHaveProperty('details.rolesBefore')
    // It reaches every venue, so each venue's Log says it too, on that venue's service day.
    const ofVenues = entries.filter((entry) => entry.venue_id !== null)
    expect(ofVenues.map((entry) => entry.venue_id).sort()).toEqual(
      [world.venueId, second.id].sort(),
    )
    for (const entry of ofVenues) {
      expect(entry.service_date).not.toBeNull()
      expect(entry).toMatchObject({ kind: 'assignment.changed', to_state: 'assigned' })
    }
  })

  it('repeats without a second row, and never adds an owner beside a different one', async () => {
    const ana = await member()
    const staffMemberId = await made(await first(ana))
    expect(await made(await first(ana))).toBe(staffMemberId)
    expect(await counts()).toEqual(WHOLE)
    expect(await first(await member())).toMatchObject({ status: 'refused', code: 'owner_exists' })
    expect(await liveOwners()).toEqual([staffMemberId])
  })

  it('is stopped between its writes and repeated, and ends whole', async () => {
    const ana = await member()
    const holder = await world.owner.connect()
    try {
      // Another transaction is making the same role, so the command writes the person and then
      // waits: the moment between its writes, held still.
      await holder.query('begin')
      await holder.query(
        `insert into restro.roles
           (id, tenant_id, name, kind, permissions, catalogue_seen, source, actor, job_id)
         values ($1, $2, 'Owner', 'owner', '{}', 1, 'restro', 'system', 'test-seed')`,
        [newId('rl'), world.tenantId],
      )
      const { rows: self } = await holder.query<{ pid: number }>('select pg_backend_pid() as pid')
      const stopped = first(ana)
      const deadline = Date.now() + 10_000
      let waiting: number | undefined
      while (waiting === undefined) {
        if (Date.now() > deadline) throw new Error('the command never waited for the role')
        const { rows: blocked } = await world.owner.query<{ pid: number }>(
          `select pid from pg_stat_activity
            where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
          [self[0]?.pid],
        )
        waiting = blocked[0]?.pid
      }
      await world.owner.query('select pg_cancel_backend($1)', [waiting])
      expect(await stopped).toMatchObject({ status: 'refused', code: 'busy' })
      await holder.query('rollback')
    } finally {
      holder.release()
    }
    expect(await counts()).toEqual({ people: 0, roles: 0, held: 0, entries: 0 })

    await made(await first(ana))
    expect(await counts()).toEqual(WHOLE)
  })

  it.each(['person', 'role', 'person and role'])('repairs an owner left at: %s', async (left) => {
    const ana = await member()
    if (left.includes('person')) {
      await rows(
        `insert into restro.staff_members
           (id, tenant_id, display_name, user_id, source, actor, job_id)
         values ($2, $1, 'Ana', $3, 'restro', 'system', 'test-seed')`,
        [newId('sm'), ana],
      )
    }
    if (left.includes('role')) {
      await rows(
        `insert into restro.roles
           (id, tenant_id, name, kind, permissions, catalogue_seen, source, actor, job_id)
         values ($2, $1, 'Owner', 'owner', $3, $4, 'restro', 'system', 'test-seed')`,
        [newId('rl'), [...shippedRole('owner').permissions], PERMISSION_LIST_VERSION],
      )
    }
    await made(await first(ana))
    expect(await counts()).toMatchObject({ people: 1, roles: 1, held: 1 })
  })

  it('makes nobody an owner whose account is not a person of the organisation', async () => {
    const outsider = await world.addUser()
    const team = await member()
    await world.addOperator(team)
    const tablet = await member()
    await rows(`update restro.auth_user set email = $2 where id = $3 and $1::text is not null`, [
      `${tablet}@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`,
      tablet,
    ])
    await rows(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, account_user_id, credential_hash,
          source, actor, job_id)
       values ($2, $1, $3, 'Bar', 'sess-tablet', $4, repeat('a', 64), 'restro', 'system', 'test-seed')`,
      [newId('dv'), world.venueId, tablet],
    )
    for (const userId of [outsider, team, tablet, 'nobody-at-all']) {
      expect(await first(userId)).toMatchObject({ status: 'refused', code: 'account_unknown' })
    }
    expect(await counts()).toEqual({ people: 0, roles: 0, held: 0, entries: 0 })
  })

  it('lets an owner and Restro’s team add an owner, and nobody else', async () => {
    const ana = await member()
    await made(await first(ana))
    const operatorId = await world.addUser()
    await world.addOperator(operatorId)
    const operator: Person = { kind: 'operator', userId: operatorId, sessionId: 'sess-team' }
    await made(await add(await member(), operator))
    await made(await add(await member(), user(ana)))

    const admin = await member('admin')
    const target = await member()
    expect(await add(target, user(admin))).toMatchObject({ code: 'permission_denied' })
    const stranger = await world.addUser()
    expect((await add(target, user(stranger))).status).toBe('refused')
    const stale = new Date(Date.now() - 60 * 60_000)
    expect(
      await applyOrganization(
        world.app,
        { type: 'owner.add', userId: target, displayName: 'Vera' },
        asPerson(user(ana), stale),
      ),
    ).toMatchObject({ code: 'sign_in_again' })
    expect(await liveOwners()).toHaveLength(3)
  })

  it('ends an owner’s role, and refuses to end the last one', async () => {
    const { ana, anaId, borisId } = await twoOwners()
    await made(await remove(borisId, user(ana)))
    expect(await liveOwners()).toEqual([anaId])
    expect(await remove(anaId, user(ana))).toMatchObject({ status: 'refused', code: 'last_owner' })
    expect(await remove(borisId, user(ana))).toMatchObject({ code: 'owner_missing' })
    expect(await remove(newId('sm'), user(ana))).toMatchObject({ code: 'staff_missing' })
    expect(await liveOwners()).toEqual([anaId])
  })

  /** How many of the commands wait for a lock now. */
  const waitingForLock = async () =>
    (
      await world.owner.query(
        `select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and application_name = 'restro-core-organization-tests'`,
      )
    ).rows.length
  /** Waits until `met`; the deadline only stops a test that would hang. */
  const untilTheyMeet = async (met: () => Promise<boolean>) => {
    const deadline = Date.now() + 20_000
    while (!(await met())) {
      if (Date.now() > deadline) throw new Error('the commands never met')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  /**
   * Starts the command while another transaction has run `statement`, and lets that one commit only
   * when the command waits for a lock.
   */
  const startedDuring = <T>(
    [statement, values]: readonly [string, unknown[]],
    start: () => Promise<T>,
  ) =>
    withoutTimeLimits(async () => {
      const holder = await world.owner.connect()
      let running: Promise<T> | undefined
      try {
        await holder.query('begin')
        await holder.query(statement, values)
        running = start()
        await untilTheyMeet(async () => (await waitingForLock()) === 1)
        await holder.query('commit')
      } catch (error) {
        await holder.query('rollback')
        await running
        throw error
      } finally {
        holder.release()
      }
      return running
    })
  /**
   * Runs both until neither can go on: a command that has ended its owner stands still before its
   * first entry in the Log, so before it commits. Without a lock they share, both would get that
   * far, each still counting the other one's owner.
   */
  const bothBeforeEitherCommits = async <T>(
    starts: readonly (() => Promise<T>)[],
    // Each starts only once the one before it holds its locks.
    inTurn = false,
  ) => {
    let atTheLog = 0
    let letGo = () => {}
    const open = new Promise<void>((resolve) => {
      letGo = resolve
    })
    return withoutTimeLimits(
      async () => {
        const running = Promise.all(
          starts.map(async (start, turn) => {
            if (inTurn) await untilTheyMeet(async () => atTheLog >= turn)
            return start()
          }),
        )
        try {
          await untilTheyMeet(async () => atTheLog + (await waitingForLock()) === starts.length)
        } finally {
          letGo()
          await running
        }
        return running
      },
      (text) => {
        if (!text.startsWith('insert into "restro"."log_entries"')) return null
        atTheLog += 1
        return open
      },
    )
  }

  it('refuses one of two owners ended at the same moment', async () => {
    const { anaId, borisId } = await twoOwners()
    const team = await restroTeam()
    const results = await bothBeforeEitherCommits([
      () => remove(borisId, team),
      () => remove(anaId, team),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    expect(results.find(({ status }) => status === 'refused')).toMatchObject({ code: 'last_owner' })
    expect(await liveOwners()).toHaveLength(1)
  }, 60_000)

  it.each([
    ['has no password', 'update restro.auth_account set password = null where user_id = $1'],
    ['is not a member any more', 'delete from restro.auth_member where user_id = $1'],
    [
      'is on Restro’s team',
      `insert into restro.operators (user_id, granted_by) values ($1, 'test-seed')`,
    ],
    ['has no account', 'update restro.staff_members set user_id = null where user_id = $1'],
  ])('does not count an owner who %s', async (_why, statement) => {
    const { ana, anaId, boris } = await twoOwners()
    await world.owner.query(statement, [boris])
    expect(await remove(anaId, user(ana))).toMatchObject({ status: 'refused', code: 'last_owner' })
    expect(await liveOwners()).toContain(anaId)
  })

  const atVenue = (actor: ServiceActor, venueId = world.venueId) =>
    ({
      tenantId: world.tenantId,
      venueId,
      origin: 'staff',
      actor,
      jobId: `req-${randomUUID()}`,
      signedInAt: new Date(),
    }) satisfies ServiceContext
  const archive = (staffMemberId: string, actor: ServiceActor, venueId = world.venueId) =>
    applyService(
      world.app,
      { type: 'staff.archive', staffMemberId: staffMemberId as `sm_${string}` },
      atVenue(actor, venueId),
    ).then(({ result }) => result)
  const link = (
    staffMemberId: string,
    userId: string | null,
    actor: ServiceActor,
    venueId = world.venueId,
  ) =>
    applyService(
      world.app,
      { type: 'staff.link_account', staffMemberId: staffMemberId as `sm_${string}`, userId },
      atVenue(actor, venueId),
    ).then(({ result }) => result)
  const restroTeam = async (): Promise<Person> => {
    const userId = await world.addUser()
    await world.addOperator(userId)
    return { kind: 'operator', userId, sessionId: 'sess-team' }
  }
  /** Gives people a role of a venue, without permissions: the venue form reaches only its staff. */
  const workAt = async (venueId: string, ...staffMemberIds: string[]) => {
    const venueRoleId = newId('rl')
    await rows(
      `insert into restro.roles (id, tenant_id, venue_id, name, permissions, catalogue_seen, source, actor, job_id)
       values ($2, $1, $3, 'Waiter', '{}', 1, 'restro', 'system', 'test-seed')`,
      [venueRoleId, venueId],
    )
    await rows(
      `insert into restro.role_assignments
         (id, tenant_id, staff_member_id, venue_id, role_id, role_holder, source, actor, job_id)
       select 'ra_' || md5(id || $3), $1, id, $2, $3, 'any', 'restro', 'system', 'test-seed'
         from restro.staff_members where id = any($4)`,
      [venueId, venueRoleId, staffMemberIds],
    )
    return venueRoleId
  }
  const GIVE_ROLE = `insert into restro.role_assignments
       (id, tenant_id, staff_member_id, role_id, role_holder, venue_id, source, actor, job_id)
     select $2, $1, $3, id, holder, $5, 'restro', 'system', 'test-seed'
       from restro.roles where id = $4`
  /** A role of the organisation: the one there is of a shipped kind, or a new one. */
  const roleOf = async (kind: ShippedRole | null, permissions?: readonly string[]) => {
    const [found] = await rows<{ id: string }>(
      'select id from restro.roles where tenant_id = $1 and kind = $2',
      [kind],
    )
    if (found !== undefined) return found.id
    const roleId = newId('rl')
    const keys = permissions ?? (kind === null ? [] : shippedRole(kind).permissions)
    await rows(
      `insert into restro.roles
         (id, tenant_id, name, kind, permissions, catalogue_seen, source, actor, job_id)
       values ($2, $1, $3, $4, $5, $6, 'restro', 'system', 'test-seed')`,
      [roleId, kind ?? 'Made here', kind, [...keys], PERMISSION_LIST_VERSION],
    )
    return roleId
  }
  const giveRole = async (
    staffMemberId: string,
    kind: ShippedRole | null,
    venueId: string | null,
    permissions?: readonly string[],
  ) => {
    const roleId = await roleOf(kind, permissions)
    await rows(GIVE_ROLE, [newId('ra'), staffMemberId, roleId, venueId])
    return roleId
  }
  /** Somebody who manages the venue's staff and holds nothing of the organisation. */
  const manager = async () => {
    const userId = await member('member')
    await world.addStaff(['settings.roles'], userId)
    return user(userId)
  }
  const DENIED = { status: 'refused', code: 'permission_denied' }

  /** What the manager above holds, in the new permissions. */
  const AS_THE_MANAGER = newPermissionsOfRole(['settings.roles'])
  /** Somebody at the venue with an account, and one of the organisation's roles. */
  const personWith = async (
    kind: ShippedRole | null,
    venueId: string | null,
    permissions?: readonly string[],
  ) => {
    const personId = await world.addStaff([], await member('member'))
    await giveRole(personId, kind, venueId, permissions)
    return personId
  }
  const leavesAlone = async (personId: string, actor: ServiceActor) => {
    const other = await member('member')
    expect(await archive(personId, actor)).toMatchObject(DENIED)
    expect(await link(personId, null, actor)).toMatchObject(DENIED)
    expect(await link(personId, other, actor)).toMatchObject(DENIED)
  }
  const relinksAndRemoves = async (personId: string, actor: ServiceActor) => {
    expect((await link(personId, await member('member'), actor)).status).toBe('accepted')
    expect((await link(personId, null, actor)).status).toBe('accepted')
    expect((await archive(personId, actor)).status).toBe('accepted')
  }
  const endWorkAtVenues = (personId: string) =>
    rows(
      `update restro.role_assignments set ended_at = now()
        where tenant_id = $1 and staff_member_id = $2 and venue_id is not null`,
      [personId],
    )

  it('leaves an owner to an owner, and to Restro’s team', async () => {
    const ana = await member()
    await made(await first(ana))
    const [maria, admin] = [await manager(), user(await member('admin'))]
    const personId = await personWith('owner', null)
    for (const actor of [maria, admin]) await leavesAlone(personId, actor)
    // The same person with no role at any venue: they are still every venue's, and still an owner.
    await endWorkAtVenues(personId)
    for (const actor of [maria, admin]) {
      expect(await archive(personId, actor)).toMatchObject(DENIED)
      expect(await link(personId, null, actor)).toMatchObject(DENIED)
    }
    expect((await archive(personId, user(ana))).status).toBe('accepted')
    await relinksAndRemoves(await personWith('owner', null), await restroTeam())
  })

  it('lets an admin remove another admin and change their sign-in, and a manager neither', async () => {
    const [maria, admin] = [await manager(), user(await member('admin'))]
    const personId = await personWith('admin', null)
    await leavesAlone(personId, maria)
    await relinksAndRemoves(personId, admin)
    await relinksAndRemoves(await personWith('admin', null), await restroTeam())

    const atNoVenue = await personWith('admin', null)
    await endWorkAtVenues(atNoVenue)
    expect(await archive(atNoVenue, maria)).toMatchObject(DENIED)
    expect((await archive(atNoVenue, admin)).status).toBe('accepted')
  })

  it('leaves a person whose role holds more, at any place, to somebody who holds it too', async () => {
    const maria = await manager()
    const second = await prepareVenue(world.app, world.tenantId, {
      name: 'Bar',
      slug: testSlug('bar'),
    })
    const admin = user(await member('admin'))
    const roles: readonly Parameters<typeof personWith>[] = [
      ['manager', world.venueId],
      ['admin', world.venueId],
      // No more than the manager holds, but where they hold nothing.
      [null, second.id, AS_THE_MANAGER],
      [null, null, AS_THE_MANAGER],
    ]
    for (const role of roles) {
      const personId = await personWith(...role)
      await leavesAlone(personId, maria)
      await relinksAndRemoves(personId, admin)
    }
  })

  it('leaves a person who holds the same as the manager, or nothing, to the manager', async () => {
    const maria = await manager()
    expect(AS_THE_MANAGER).not.toEqual([])
    await relinksAndRemoves(await personWith(null, world.venueId, AS_THE_MANAGER), maria)
    await relinksAndRemoves(await world.addStaff([], await member('member')), maria)
  })

  it('gives an owner who has no sign-in one only when an owner asks', async () => {
    const ana = await member()
    await made(await first(ana))
    const personId = await world.addStaff([])
    await giveRole(personId, 'owner', null)
    const account = await member('member')
    expect(await link(personId, account, await manager())).toMatchObject(DENIED)
    expect((await link(personId, account, user(ana))).status).toBe('accepted')
  })

  it('counts a role given while the command waited for the person', async () => {
    const maria = await manager()
    const personId = await world.addStaff([])
    const roleId = await roleOf('owner')
    const result = await startedDuring(
      [
        `with person as (select id from restro.staff_members where id = $3 for update) ${GIVE_ROLE}
            and exists (select 1 from person)`,
        [world.tenantId, newId('ra'), personId, roleId, null],
      ],
      () => archive(personId, maria),
    )
    expect(result).toMatchObject(DENIED)
    expect(await liveOwners()).toEqual([personId])
  }, 60_000)

  it('writes every role that ends with the person in the Logs it reaches', async () => {
    const { ana, borisId } = await twoOwners()
    const second = await prepareVenue(world.app, world.tenantId, {
      name: 'Bar',
      slug: testSlug('bar'),
    })
    const owner = await roleOf('owner')
    const managing = await giveRole(borisId, 'manager', second.id)
    expect((await archive(borisId, user(ana))).status).toBe('accepted')

    const entries = await rows<{ venue_id: string | null; service_date: unknown }>(
      `select venue_id, service_date, details, via, actor from restro.log_entries
        where tenant_id = $1 and kind = 'assignment.changed' and to_state = 'ended'
        order by seq`,
    )
    const there = `${managing}:${second.id}`
    const of = (venueId: string | null) => entries.filter((entry) => entry.venue_id === venueId)
    const said = (roleId: string, rolesBefore: string[]) => ({
      details: { staffMemberId: borisId, roleId, rolesBefore: rolesBefore.join(',') },
      via: 'tonight',
      actor: `user:${ana}`,
    })
    const both = expect.stringMatching(new RegExp(`^(${owner},${there}|${there},${owner})$`))
    const inBoth = (roleId: string) => {
      const one = said(roleId, [])
      return { ...one, details: { ...one.details, rolesBefore: both } }
    }
    const byRole = (roleId: string) => expect.objectContaining(inBoth(roleId))
    expect(of(null)).toHaveLength(2)
    expect(of(null)).toEqual(expect.arrayContaining([byRole(owner), byRole(managing)]))
    expect(of(null).every((entry) => entry.service_date === null)).toBe(true)
    expect(of(world.venueId)).toMatchObject([said(owner, [owner])])
    expect(of(second.id)).toHaveLength(2)
    expect(of(second.id)).toEqual(expect.arrayContaining([byRole(owner), byRole(managing)]))
    for (const entry of entries) expect(entry).not.toHaveProperty('details.rolesAfter')
  })

  it('keeps the last owner when the person is removed from the team', async () => {
    const { ana, anaId, borisId } = await twoOwners()
    expect((await archive(borisId, user(ana))).status).toBe('accepted')
    expect(await liveOwners()).toEqual([anaId])
    expect(await archive(anaId, user(ana))).toMatchObject({ status: 'refused' })
    // The rule holds whoever asks, and Restro's team may ask for more than the owner may.
    expect(await archive(anaId, await restroTeam())).toMatchObject({
      status: 'refused',
      code: 'last_owner',
    })
    expect(await liveOwners()).toEqual([anaId])
  })

  it('keeps the last owner’s sign-in linked to them', async () => {
    const { ana, anaId, boris, borisId } = await twoOwners()
    await workAt(world.venueId, anaId, borisId)
    const accountOf = async (staffMemberId: string) =>
      (
        await rows<{ user_id: string | null }>(
          'select user_id from restro.staff_members where tenant_id = $1 and id = $2',
          [staffMemberId],
        )
      )[0]?.user_id
    expect(await accountOf(borisId)).toBe(boris)
    expect((await link(borisId, null, user(ana))).status).toBe('accepted')
    // Another account that can sign in is no loss; none at all is.
    const next = await member()
    expect((await link(borisId, next, user(ana))).status).toBe('accepted')
    expect((await remove(borisId, user(ana))).status).toBe('accepted')
    expect(await link(anaId, null, await restroTeam())).toMatchObject({
      status: 'refused',
      code: 'last_owner',
    })
    expect(await accountOf(anaId)).toBe(ana)
  })

  // Both wait for the venues they share before the organisation's row, so this proves the answer of
  // the second command, not that lock.
  it('refuses one of two when a role is ended and the sign-in of the other is taken together', async () => {
    const { anaId, borisId } = await twoOwners()
    await workAt(world.venueId, borisId)
    const team = await restroTeam()
    const results = await bothBeforeEitherCommits([
      () => remove(anaId, team),
      () => link(borisId, null, team),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    expect(results.find(({ status }) => status === 'refused')).toMatchObject({ code: 'last_owner' })
  }, 60_000)

  it('refuses one of two owners whose sign-ins are taken together at two venues', async () => {
    const { anaId, borisId } = await twoOwners()
    const second = await prepareVenue(world.app, world.tenantId, {
      name: 'Bar',
      slug: testSlug('bar'),
    })
    await workAt(world.venueId, anaId)
    await workAt(second.id, borisId)
    const team = await restroTeam()
    // In turn: started together, each can hold its own venue and wait for the other's, and the
    // one that gives way is answered "busy" and asked again.
    const results = await bothBeforeEitherCommits(
      [() => link(anaId, null, team), () => link(borisId, null, team, second.id)],
      true,
    )
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    expect(results.find(({ status }) => status === 'refused')).toMatchObject({ code: 'last_owner' })
  }, 60_000)

  // Proves the venues' locks: ending a role and removing a person both take them first, so the two
  // queue there. Without them the two deadlock at the organisation's row; without that row's lock
  // too, both are accepted and no owner is left.
  it('refuses the second of two when a role is ended and the other person is removed', async () => {
    const { ana, anaId, boris, borisId } = await twoOwners()
    const results = await bothBeforeEitherCommits<{ status: string }>([
      () => remove(borisId, user(ana)),
      () => archive(anaId, user(boris)),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    expect(results.map((result) => ('code' in result ? result.code : null))).not.toContain('busy')
    expect(await liveOwners()).toHaveLength(1)
  }, 60_000)

  // An organisation with no live venue has no venue row to queue at, and adding one waits for
  // nobody: only the organisation's own row stands between the two, so this proves that lock.
  it.each([
    ['is removed', (id: string, team: Person, venueId: string) => archive(id, team, venueId)],
    [
      'loses their sign-in',
      (id: string, team: Person, venueId: string) => link(id, null, team, venueId),
    ],
  ])(
    'refuses the second of two when a role is ended and the other person %s at a venue added meanwhile',
    async (_what, end) => {
      const { anaId, borisId } = await twoOwners()
      const team = await restroTeam()
      await rows('update restro.venues set archived_at = now() where tenant_id = $1')
      const organizationIsHeld = async () =>
        (await rows('select 1 from restro.tenants where id = $1 for no key update skip locked'))
          .length === 0
      const [removed, ended] = await bothBeforeEitherCommits([
        () => remove(anaId, team),
        async () => {
          await untilTheyMeet(organizationIsHeld)
          const added = await prepareVenue(world.app, world.tenantId, {
            name: 'Bar',
            slug: testSlug('bar'),
          })
          await workAt(added.id, borisId)
          return end(borisId, team, added.id)
        },
      ])
      expect(removed).toMatchObject({ status: 'accepted' })
      expect(ended).toMatchObject({ status: 'refused', code: 'last_owner' })
      expect(await liveOwners()).toEqual([borisId])
    },
    60_000,
  )

  it('takes no command of a venue, and the venue form takes none of the organisation', async () => {
    const ana = await member()
    const venueCommand = { type: 'staff.archive', staffMemberId: newId('sm') } as const
    expect(
      // @ts-expect-error a venue's command is not an organisation's
      await applyOrganization(world.app, venueCommand, asPerson(user(ana))),
    ).toMatchObject({ code: 'invalid_command', details: { reason: 'unknown_type' } })
    const inherited = { type: 'constructor' } as unknown as OrganizationCommand
    expect(await applyOrganization(world.app, inherited, asPerson(user(ana)))).toMatchObject({
      code: 'invalid_command',
    })
    // @ts-expect-error an organisation's command is not a venue's
    const asVenue: ServiceCommand = { type: 'owner.first', userId: ana, displayName: 'Ana' }
    const { result } = await applyService(world.app, asVenue, atVenue(user(ana)))
    expect(result).toMatchObject({ status: 'refused', code: 'invalid_command' })
    // A venue in the context is refused as well: this form has no place for one.
    await expect(
      applyOrganization(world.app, { type: 'owner.first', userId: ana, displayName: 'Ana' }, {
        ...asWorker(),
        venueId: world.venueId,
      } as unknown as OrganizationContext),
    ).rejects.toThrow()
    expect(await counts()).toEqual({ people: 0, roles: 0, held: 0, entries: 0 })
  })

  it('keeps each command to its sender', async () => {
    const ana = await member()
    expect(
      await applyOrganization(
        world.app,
        { type: 'owner.first', userId: ana, displayName: 'Ana' },
        asPerson(user(ana)),
      ),
    ).toMatchObject({ code: 'origin_not_allowed' })
    expect(
      await applyOrganization(
        world.app,
        { type: 'owner.add', userId: ana, displayName: 'Ana' },
        asWorker(),
      ),
    ).toMatchObject({ code: 'origin_not_allowed' })
  })

  it('ships exactly the kinds of role the table takes', async () => {
    const [check] = await rows<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint
        where conname = 'roles_kind' and $1::text is not null`,
    )
    const kinds = [...(check?.def ?? '').matchAll(/'([a-z_]+)'/g)].map(([, kind]) => kind)
    expect(kinds.sort()).toEqual([...SHIPPED_ROLES].sort())
  })
})
