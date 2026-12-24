// Restro's team at the door, on a real Postgres as restro_app (D211, #1226): real sign-ins with a
// password and the real `getAccess` behind the page guard, a server action and a live refresh. The
// team enters any organisation without a membership, and its Log says so first; nobody else enters
// one that way, whatever they had before; ending the grant, or 12 hours, ends it at the next request.

import { DEVICE_ACCOUNT_EMAIL_DOMAIN } from '@restro/core/service'
import { roleRows } from '@restro/core/service/role-rows-testing'
import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { enterOrganization, leaveOrganization, returnToOrganization } from '../actions'
import { createAuth } from '../auth'
import { getPool } from '../db'
import { getAccess, requireTenant } from '../session'
import { TEAM_SIGN_IN_HOURS, teamSignInOf } from '../staff/team'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { sentOrdersAction } from '../tonight/night-actions'
import { venuePageGuard } from '../venue-page-guard'
import { refusingFetch } from './attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'

/** The browser asking: its cookies. */
const browser = vi.hoisted(() => ({ cookie: '' }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: browser.cookie }),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}))
// The seed makes its menus as a made-up owner (`asked`); with nobody asked, every request here goes
// through the real session check.
vi.mock('@/server/session', async (original) => {
  const real = await original<typeof import('../session')>()
  const { asked, sessionModule } = await import('./attack-session')
  const which = () => (asked.person === null ? real : sessionModule)
  return {
    ...real,
    getAccess: () => which().getAccess(),
    requireAccess: () => which().requireAccess(),
    requireTenant: () => which().requireTenant(),
  }
})
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

/** The Log cannot be written: what the entry's own transaction meets. */
const log = vi.hoisted(() => ({ fails: false }))
vi.mock('@restro/core/service', async (original) => {
  const real = await original<typeof import('@restro/core/service')>()
  return {
    ...real,
    recordTeamEntry: (...args: Parameters<typeof real.recordTeamEntry>) => {
      if (log.fails) throw new Error('connection lost')
      return real.recordTeamEntry(...args)
    },
  }
})

const PASSWORD = 'a-test-password-1'
const HOUR = 3_600_000

describe('how long a sign-in of the team lasts', () => {
  const grantedAt = new Date('2026-12-20T10:00:00Z')
  const team = { memberships: [], email: 'person@example.test', teamSince: grantedAt }
  const standing = (signedInAt: string, now: string, account = team) =>
    teamSignInOf(account, { sessionId: 's1', signedInAt: new Date(signedInAt) }, new Date(now))

  it('12 hours from the password, and never one that began before the grant', async () => {
    expect(TEAM_SIGN_IN_HOURS).toBe(12)
    expect(await standing('2026-12-21T10:00:00Z', '2026-12-21T21:59:59Z')).toBe('live')
    expect(await standing('2026-12-21T10:00:00Z', '2026-12-21T22:00:00Z')).toBe('over')
    expect(await standing('2026-12-20T09:59:59Z', '2026-12-20T10:00:01Z')).toBe('over')
  })

  it('is none for an account with no live grant, and for a paired tablet’s own account', async () => {
    const at = ['2026-12-21T10:00:00Z', '2026-12-21T10:00:01Z'] as const
    expect(await standing(...at, { ...team, teamSince: null as never })).toBe('none')
    expect(
      await standing(...at, { ...team, email: `device-1@${DEVICE_ACCOUNT_EMAIL_DOMAIN}` }),
    ).toBe('none')
  })
})

describe.skipIf(!hasDatabase)('entering an organisation as Restro’s team (as restro_app)', () => {
  let owner: pg.Pool
  let app: DbPool
  let auth: ReturnType<typeof createAuth>
  let a: SeededOrg
  let b: SeededOrg
  const people: string[] = []

  /** What a redirecting page, action or read answered: the address, or what it returned. */
  const outcome = async (work: () => Promise<unknown>): Promise<unknown> => {
    try {
      return await work()
    } catch (error) {
      const digest = (error as { digest?: unknown }).digest
      if (typeof digest !== 'string') throw error
      return digest.startsWith('NEXT_REDIRECT') ? digest.split(';')[2] : digest
    }
  }
  const as = async <T>(cookie: string, work: () => Promise<T>): Promise<T> => {
    browser.cookie = cookie
    try {
      return await work()
    } finally {
      browser.cookie = ''
    }
  }

  /** A new account with a password, in no organisation unless one is named. */
  async function account(
    org?: SeededOrg,
    role: 'owner' | 'admin' | 'member' = 'member',
  ): Promise<string> {
    const userId = `te-${crypto.randomUUID()}`
    people.push(userId)
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'A person',
      `${userId}@example.test`,
    ])
    const context = await auth.$context
    await context.internalAdapter.linkAccount({
      userId,
      providerId: 'credential',
      accountId: userId,
      password: await context.password.hash(PASSWORD),
    })
    if (org !== undefined) {
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${crypto.randomUUID()}`, org.tenantId, userId],
      )
      if (role !== 'member') await roleRows(owner, org.tenantId).holdEverywhere(userId, role)
    }
    return userId
  }
  const grant = (userId: string) =>
    owner.query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [userId])
  const endGrant = (userId: string) =>
    owner.query('update restro.operators set revoked_at = now() where user_id = $1', [userId])
  /** Somebody on the team, signed in. */
  async function team(org?: SeededOrg) {
    const userId = await account(org)
    await grant(userId)
    return { userId, cookie: await signIn(userId) }
  }
  const signIn = async (userId: string): Promise<string> => {
    const { headers } = await auth.api.signInEmail({
      body: { email: `${userId}@example.test`, password: PASSWORD },
      returnHeaders: true,
    })
    return headers
      .getSetCookie()
      .map((line) => line.split(';')[0])
      .join('; ')
  }
  const sessionsOf = async (userId: string) =>
    (
      await owner.query<{ id: string; at: string | null }>(
        'select id, active_organization_id as at from restro.auth_session where user_id = $1',
        [userId],
      )
    ).rows
  const enter = (cookie: string, organizationId: unknown) =>
    as(cookie, () => outcome(() => enterOrganization(organizationId as string)))
  /** Which venues' Logs say that this person entered, oldest first. */
  const entries = async (userId: string) =>
    (
      await owner.query<{ venue_id: string }>(
        "select venue_id from restro.log_entries where kind = 'restro.entered' and actor = $1 order by seq",
        [`operator:${userId}`],
      )
    ).rows
      .map((row) => row.venue_id)
      .sort()
  const venuesOf = (...orgs: SeededOrg[]) =>
    orgs.flatMap((org) => org.venues.map((venue) => venue.id)).sort()
  const memberships = async (userId: string) =>
    (await owner.query('select 1 from restro.auth_member where user_id = $1', [userId])).rowCount

  /** The next request, on a page and as a live refresh, from this browser. */
  const next = (cookie: string, org: SeededOrg) =>
    as(cookie, async () => ({
      page: await outcome(async () => (await venuePageGuard(org.venues[0].id, 'tonight')).venue.id),
      refresh: await outcome(
        async () => (await sentOrdersAction({ venueId: org.venues[0].id })).ok,
      ),
    }))
  const sentTo = (address: string) => ({ page: address, refresh: address })
  const inside = (org: SeededOrg) => ({ page: org.venues[0].id, refresh: true })

  beforeAll(async () => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    auth = createAuth({ scripts: true })
    a = await seedOrg(app, owner, 'ENTERA')
    b = await seedOrg(app, owner, 'ENTERB')
    await owner.query(
      `update restro.venues set settings = settings || '{"modules":{"ordering":true}}'::jsonb
        where tenant_id = any($1)`,
      [[a.tenantId, b.tenantId]],
    )
  }, 120_000)

  beforeEach(() => {
    log.fails = false
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    if (owner === undefined) return
    await owner.query('delete from restro.auth_session where user_id = any($1)', [people])
    await owner.query('delete from restro.auth_account where user_id = any($1)', [people])
    await owner.query('delete from restro.operators where user_id = any($1)', [people])
    await removeOrgs(
      owner,
      [a, b].filter((org) => org !== undefined),
    )
    await owner.query('delete from restro.auth_user where id = any($1)', [people])
    await owner.end()
  }, 120_000)

  it('starts in no organisation, whatever the account belongs to', async () => {
    const { userId, cookie } = await team(a)
    expect(await sessionsOf(userId)).toMatchObject([{ at: null }])
    expect(await as(cookie, getAccess)).toMatchObject({
      restroTeam: true,
      organization: null,
      organizations: [],
    })
    expect(await next(cookie, a)).toEqual(sentTo('/organizations'))
  })

  it('enters without becoming a member, and the Log of every venue says so', async () => {
    const { userId, cookie } = await team()
    expect(await enter(cookie, a.tenantId)).toEqual({ ok: true })
    expect(await entries(userId)).toEqual(venuesOf(a))
    expect(await next(cookie, a)).toEqual(inside(a))
    expect((await next(cookie, b)).page, 'it reached the other organisation').not.toBe(
      b.venues[0].id,
    )
    expect(await memberships(userId)).toBe(0)
    // Pressed again, or in a second tab: they are there already.
    expect(await enter(cookie, a.tenantId)).toEqual({ ok: true })
    expect(await entries(userId)).toEqual(venuesOf(a))

    expect(await enter(cookie, b.tenantId)).toEqual({ ok: true })
    expect(await entries(userId)).toEqual(venuesOf(a, b))
    expect(await next(cookie, b)).toEqual(inside(b))
    expect((await next(cookie, a)).page).not.toBe(a.venues[0].id)
  })

  it('leaves, and has to enter again', async () => {
    const { userId, cookie } = await team()
    await enter(cookie, a.tenantId)
    expect(await as(cookie, leaveOrganization)).toEqual({ ok: true })
    expect(await next(cookie, a)).toEqual(sentTo('/organizations'))
    // The password typed again on a page of the organisation: a new sign-in, and an entry like any.
    const again = await signIn(userId)
    expect(await as(again, () => returnToOrganization(a.tenantId))).toEqual({ ok: true })
    expect(await next(again, a)).toEqual(inside(a))
    expect(await entries(userId)).toEqual([...venuesOf(a), ...venuesOf(a)].sort())
  })

  it('lets nobody in when the Log can’t be written', async () => {
    const { userId, cookie } = await team()
    log.fails = true
    await expect(enter(cookie, a.tenantId)).rejects.toThrow('connection lost')
    expect(await sessionsOf(userId)).toMatchObject([{ at: null }])
    expect(await next(cookie, a)).toEqual(sentTo('/organizations'))
  })

  it('refuses an organisation that isn’t there', async () => {
    const { userId, cookie } = await team()
    for (const id of ['tn_nothing', '', null, { id: a.tenantId }]) {
      expect(await enter(cookie, id)).toEqual({ ok: false })
    }
    expect(await sessionsOf(userId)).toMatchObject([{ at: null }])
  })

  it('opens nothing to a waiter, a manager or an owner of another organisation', async () => {
    for (const role of ['member', 'admin', 'owner'] as const) {
      const userId = await account(b, role)
      const cookie = await signIn(userId)
      expect(await enter(cookie, a.tenantId), role).toEqual({ ok: false })
      expect(await as(cookie, leaveOrganization), role).toEqual({ ok: false })
      expect(await sessionsOf(userId), role).toMatchObject([{ at: b.tenantId }])
      expect((await next(cookie, a)).page, role).not.toBe(a.venues[0].id)
      expect((await as(cookie, requireTenant)).restroTeam, role).toBe(false)
      expect(await entries(userId), role).toEqual([])
    }
  })

  it('is out at the next request once the grant ends', async () => {
    const { userId, cookie } = await team()
    await enter(cookie, a.tenantId)
    expect(await next(cookie, a)).toEqual(inside(a))
    await endGrant(userId)
    expect(await next(cookie, a)).toEqual(sentTo('/no-organization'))
    expect(await enter(cookie, a.tenantId)).toEqual({ ok: false })
    expect(await next(await signIn(userId), a)).toEqual(sentTo('/no-organization'))
  })

  it('has to sign in again after 12 hours, inside or not', async () => {
    const { userId, cookie } = await team()
    await enter(cookie, a.tenantId)
    const began = (ago: number) =>
      owner.query('update restro.auth_session set created_at = $2 where user_id = $1', [
        userId,
        new Date(Date.now() - ago),
      ])
    await owner.query('update restro.operators set granted_at = $2 where user_id = $1', [
      userId,
      new Date(Date.now() - 48 * HOUR),
    ])
    await began(12 * HOUR - 60_000)
    expect(await next(cookie, a)).toEqual(inside(a))
    await began(12 * HOUR)
    expect(await next(cookie, a)).toEqual(sentTo('/login'))
    expect(await sessionsOf(userId)).toEqual([])
  })

  it('doesn’t make a sign-in from before the grant one of the team', async () => {
    const userId = await account(b)
    const cookie = await signIn(userId)
    await grant(userId)
    expect(await enter(cookie, a.tenantId)).toBe('/login')
    expect(await sessionsOf(userId)).toEqual([])
    expect(await entries(userId)).toEqual([])
  })

  it('never on a shared device, live or stopped', async () => {
    const { userId, cookie } = await team(a)
    const [session] = await sessionsOf(userId)
    await owner.query(
      `insert into restro.shared_devices
         (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
       values ($1, $2, $3, 'Bar tablet', $4, 'restro', 'system', 'test-seed')`,
      [`dv_${userId.replaceAll('-', '')}`, a.tenantId, a.venues[0].id, session?.id],
    )
    // It is the account's own membership there, and no way into another organisation.
    expect((await as(cookie, getAccess))?.restroTeam).toBe(false)
    expect(await enter(cookie, b.tenantId)).toEqual({ ok: false })
    await owner.query('update restro.shared_devices set revoked_at = now() where session_id = $1', [
      session?.id,
    ])
    expect(await enter(cookie, b.tenantId)).toBe('/login')
    expect(await entries(userId)).toEqual([])
  })
})
