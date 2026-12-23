// The organisation form of the service path (D212; ticket #1270) on a real Postgres, as the
// restro_app role: owners are made and ended, the last one who can sign in stays, a half-made
// owner is repaired, and neither form takes the other one's commands. Skipped without a database.
import { randomUUID } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { PERMISSION_LIST_VERSION, SHIPPED_ROLES, shippedRole } from '../../access'
import { provisionVenue } from '../../apply/provision'
import { hasDatabase, testSlug } from '../../apply/test-database'
import { newId } from '../../ids'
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
  const member = async (role = 'owner', withPassword = true) => {
    const userId = await world.addUser(role as Parameters<ServiceWorld['addUser']>[0])
    await world.owner.query(
      `insert into restro.auth_account (id, account_id, provider_id, user_id, password)
       values ($1, $2, 'credential', $2, $3)`,
      [`ac-${userId}`, userId, withPassword ? 'a-hash' : null],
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
    const second = await provisionVenue(world.app, world.tenantId, {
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

  /**
   * Runs both until neither can go on, with the Log closed to writers: a command that has ended
   * its owner stands still before it commits. Without the organisation's lock both would get that
   * far, each still counting the other one's owner.
   */
  const bothBeforeEitherCommits = async <T>(starts: readonly (() => Promise<T>)[]) => {
    const holder = await world.owner.connect()
    try {
      await holder.query('begin')
      await holder.query('lock table restro.log_entries in share mode')
      const running = starts.map((start) => start())
      const deadline = Date.now() + 1500
      for (;;) {
        const { rows: stuck } = await world.owner.query(
          `select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and application_name = 'restro-core-organization-tests'`,
        )
        if (stuck.length === starts.length) break
        if (Date.now() > deadline) throw new Error('the commands never met')
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await holder.query('commit')
      return await Promise.all(running)
    } finally {
      holder.release()
    }
  }

  it('refuses one of two owners ended at the same moment', async () => {
    const { ana, anaId, boris, borisId } = await twoOwners()
    const results = await bothBeforeEitherCommits([
      () => remove(borisId, user(ana)),
      () => remove(anaId, user(boris)),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    expect(results.find(({ status }) => status === 'refused')).toMatchObject({ code: 'last_owner' })
    expect(await liveOwners()).toHaveLength(1)
  })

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

  const atVenue = (actor: ServiceActor) =>
    ({
      tenantId: world.tenantId,
      venueId: world.venueId,
      origin: 'staff',
      actor,
      jobId: `req-${randomUUID()}`,
      signedInAt: new Date(),
    }) satisfies ServiceContext
  const archive = (staffMemberId: string, actor: ServiceActor) =>
    applyService(
      world.app,
      { type: 'staff.archive', staffMemberId: staffMemberId as `sm_${string}` },
      atVenue(actor),
    ).then(({ result }) => result)

  it('keeps the last owner when the person is removed from the team', async () => {
    const { ana, anaId, borisId } = await twoOwners()
    expect((await archive(borisId, user(ana))).status).toBe('accepted')
    expect(await liveOwners()).toEqual([anaId])
    expect(await archive(anaId, user(ana))).toMatchObject({ status: 'refused' })
    // The rule holds whoever asks, and Restro's team may ask for more than the owner may.
    const operatorId = await world.addUser()
    await world.addOperator(operatorId)
    expect(
      await archive(anaId, { kind: 'operator', userId: operatorId, sessionId: 'sess-team' }),
    ).toMatchObject({ status: 'refused', code: 'last_owner' })
    expect(await liveOwners()).toEqual([anaId])
  })

  it('keeps the last owner’s sign-in linked to them', async () => {
    const { ana, anaId, boris, borisId } = await twoOwners()
    // Today's command reaches only a person with a role at the venue it is given at.
    const venueRoleId = `rl_${randomUUID().replaceAll('-', '')}`
    await world.owner.query(
      `insert into restro.venue_roles (id, tenant_id, venue_id, name, source, actor, job_id)
       values ($1, $2, $3, 'Waiter', 'restro', 'system', 'test-seed')`,
      [venueRoleId, world.tenantId, world.venueId],
    )
    await world.owner.query(
      `insert into restro.staff_assignments
         (tenant_id, staff_member_id, venue_id, role_id, source, actor, job_id)
       select $1, id, $2, $3, 'restro', 'system', 'test-seed'
         from restro.staff_members where id = any($4)`,
      [world.tenantId, world.venueId, venueRoleId, [anaId, borisId]],
    )
    const link = (staffMemberId: string, userId: string | null) =>
      applyService(
        world.app,
        { type: 'staff.link_account', staffMemberId: staffMemberId as `sm_${string}`, userId },
        atVenue(user(ana)),
      ).then(({ result }) => result)
    const accountOf = async (staffMemberId: string) =>
      (
        await rows<{ user_id: string | null }>(
          'select user_id from restro.staff_members where tenant_id = $1 and id = $2',
          [staffMemberId],
        )
      )[0]?.user_id
    expect(await accountOf(borisId)).toBe(boris)
    expect((await link(borisId, null)).status).toBe('accepted')
    // Another account that can sign in is no loss; none at all is.
    const next = await member('admin')
    expect((await link(borisId, next)).status).toBe('accepted')
    expect((await remove(borisId, user(ana))).status).toBe('accepted')
    const operatorId = await world.addUser()
    await world.addOperator(operatorId)
    const { result } = await applyService(
      world.app,
      { type: 'staff.link_account', staffMemberId: anaId as `sm_${string}`, userId: null },
      atVenue({ kind: 'operator', userId: operatorId, sessionId: 'sess-team' }),
    )
    expect(result).toMatchObject({ status: 'refused', code: 'last_owner' })
    expect(await accountOf(anaId)).toBe(ana)
  })

  it('refuses one of two when a role is ended and the other person removed together', async () => {
    const { ana, anaId, boris, borisId } = await twoOwners()
    const results = await world.saveTogether([
      () => remove(borisId, user(ana)),
      () => archive(anaId, user(boris)),
    ])
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    expect(await liveOwners()).toHaveLength(1)
  })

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
