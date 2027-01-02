// Leaving and stopping a shared device, end to end on a real Postgres as restro_app (D141, #1252):
// real sign-ins with a password, the real `getAccess` behind the page guard, a server action and a
// live refresh, and the owner's own Team actions. A removed person's next request is refused on all
// three; an owner and an account of another organisation keep what they have; a stopped tablet has
// to sign in again while the person on it stays signed in elsewhere; and when the sign-out itself
// fails they are out all the same, and the next request or the same removal finishes it.
import { generateKeyPairSync } from 'node:crypto'
import { newId } from '@restro/core'
import { roleRows } from '@restro/core/role-rows-testing'
import type { DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createAuth } from '../auth'
import { getPool } from '../db'
import { getAccess } from '../session'
import {
  addPersonAction,
  linkAccountAction,
  removeForGoodAction,
  removeFromVenueAction,
  revokeSharedDeviceAction,
} from '../settings/staff-actions'
import { loadStaffView } from '../settings/staff-view'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { openTableAction, subscribePushAction } from '../tonight/actions'
import { sentOrdersAction } from '../tonight/night-actions'
import { venuePageGuard } from '../venue-page-guard'
import { refusingFetch } from './attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'

/** The browser asking: its cookies. The fakes of next/headers read it. */
const browser = vi.hoisted(() => ({ cookie: '' }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: browser.cookie }),
  cookies: async () => ({
    get: (name: string) => {
      const found = browser.cookie
        .split('; ')
        .map((part) => part.split('='))
        .find(([key]) => key === name)
      return found === undefined ? undefined : { value: decodeURIComponent(found[1] ?? '') }
    },
    set: () => undefined,
  }),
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

// What goes wrong, or in between, while a leaving is finished: a write to Better Auth's tables fails
// (deleting sessions, marking the membership), or something happens right after a delete.
const during = vi.hoisted(() => ({
  signOutFails: false,
  markFails: false,
  afterSignOut: null as (() => Promise<unknown>) | null,
}))
vi.mock('@/server/db', async (original) => {
  const db = await original<typeof import('../db')>()
  const { authMember } = await import('@restro/db')
  const lost = () => {
    throw new Error('connection lost')
  }
  return {
    ...db,
    getAuthDb: () =>
      new Proxy(db.getAuthDb(), {
        get(target, key) {
          if (key === 'delete') {
            if (during.signOutFails) return lost
            return (table: Parameters<typeof target.delete>[0]) => ({
              where: async (condition: never) => {
                await target.delete(table).where(condition)
                const then = during.afterSignOut
                during.afterSignOut = null
                await then?.()
              },
            })
          }
          if (key === 'update') {
            return (table: Parameters<typeof target.update>[0]) =>
              during.markFails && (table as unknown) === authMember ? lost() : target.update(table)
          }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        },
      }),
  }
})

const PASSWORD = 'a-test-password-1'
/** What `getAccess` asks on every request; more is traffic every open screen pays (#1203). */
const QUERIES_PER_REQUEST = 7

describe.skipIf(!hasDatabase)(
  'leaving, and stopping a shared device (as restro_app; #1252)',
  () => {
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
      const before = browser.cookie
      browser.cookie = cookie
      try {
        return await work()
      } finally {
        browser.cookie = before
      }
    }

    const givePassword = async (userId: string) => {
      const context = await auth.$context
      await context.internalAdapter.linkAccount({
        userId,
        providerId: 'credential',
        accountId: userId,
        password: await context.password.hash(PASSWORD),
      })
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
    /**
     * A browser of a person's own made into a shared device, as the ones marked before marking was
     * taken away (#1281) still are: their rows stay until somebody stops them.
     */
    async function markedBrowser(cookie: string, venueId: string, name: string): Promise<string> {
      const token = decodeURIComponent(cookie.split('session_token=')[1] ?? '').split('.')[0]
      const { rows } = await owner.query<{ id: string }>(
        'select id from restro.auth_session where token = $1',
        [token],
      )
      const role = await roleRows(owner, a.tenantId).organizationRole('shared_tablet')
      const deviceId = newId('dv')
      await owner.query(
        `insert into restro.shared_devices
           (id, tenant_id, venue_id, name, session_id, role_id, role_holder, source, actor, job_id)
         values ($1, $2, $3, $4, $5, $6, 'tablet', 'restro', 'system', 'test-seed')`,
        [deviceId, a.tenantId, venueId, name, rows[0]?.id, role],
      )
      return deviceId
    }

    const sessionsOf = async (userId: string) =>
      (
        await owner.query<{ id: string; active_organization_id: string | null }>(
          'select id, active_organization_id from restro.auth_session where user_id = $1',
          [userId],
        )
      ).rows
    const memberRole = async (userId: string, tenantId: string) =>
      (
        await owner.query<{ role: string }>(
          'select role from restro.auth_member where user_id = $1 and organization_id = $2',
          [userId, tenantId],
        )
      ).rows[0]?.role

    const ownerCookies = new Map<string, string>()
    const asOwner = <T>(org: SeededOrg, work: () => Promise<T>) =>
      as(ownerCookies.get(org.tenantId) ?? '', work)

    type Role = 'owner' | 'admin' | 'member'
    /** A new account with a password: a plain member of `org`, or its owner or admin. */
    async function account(org: SeededOrg, role: Role = 'member'): Promise<string> {
      const userId = `lv-${crypto.randomUUID()}`
      people.push(userId)
      await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
        userId,
        'A person',
        `${userId}@example.test`,
      ])
      await join(org, userId, role)
      await givePassword(userId)
      return userId
    }
    async function join(org: SeededOrg, userId: string, role: Role = 'member'): Promise<void> {
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${crypto.randomUUID()}`, org.tenantId, userId],
      )
      if (role !== 'member') await roleRows(owner, org.tenantId).holdEverywhere(userId, role)
    }
    /** The person this account already is also works at the first venue; answers with them. */
    async function alsoAtVenue(org: SeededOrg, userId: string): Promise<string> {
      const roles = roleRows(owner, org.tenantId)
      const staffMemberId = await roles.personOf(userId)
      await roles.holdAtVenue(staffMemberId, org.venues[0].id, org.venues[0].role)
      return staffMemberId
    }
    /** The account is a waiter with Staff's rights at these venues, added by the owner. */
    async function hire(org: SeededOrg, userId: string, venues = [0]): Promise<string> {
      const added = await asOwner(org, () =>
        addPersonAction({
          venueId: org.venues[0].id,
          displayName: 'Waiter',
          roleId: 'staff',
        }),
      )
      if (!added.ok) throw new Error(`not added: ${added.error}`)
      const staffMemberId = added.staffMemberId
      const linked = await asOwner(org, () =>
        linkAccountAction({ venueId: org.venues[0].id, staffMemberId, userId }),
      )
      expect(linked).toMatchObject({ ok: true })
      if (venues.includes(1)) {
        await roleRows(owner, org.tenantId).holdAtVenue(
          staffMemberId,
          org.venues[1].id,
          org.venues[1].role,
        )
      }
      return staffMemberId
    }

    const page = (org: SeededOrg, at: 0 | 1 = 0) =>
      outcome(async () => (await venuePageGuard(org.venues[at].id, 'tonight')).venue.id)
    const action = (org: SeededOrg) =>
      outcome(() => openTableAction({ venueId: org.venues[0].id, tableId: org.venues[0].table2 }))
    const refresh = (org: SeededOrg) =>
      outcome(async () => (await sentOrdersAction({ venueId: org.venues[0].id })).ok)
    /** The next request, each of the three ways, from this browser. */
    const next = (cookie: string, org: SeededOrg) =>
      as(cookie, async () => ({
        page: await page(org),
        action: await action(org),
        refresh: await refresh(org),
      }))
    const REFUSED = { page: '/login', action: '/login', refresh: '/login' }
    const remove = (org: SeededOrg, staffMemberId: string) =>
      asOwner(org, () => removeForGoodAction({ venueId: org.venues[0].id, staffMemberId }))
    const http = (cookie: string, path: string) =>
      auth.handler(new Request(`http://localhost:3000/api/auth${path}`, { headers: { cookie } }))

    beforeAll(async () => {
      useTestServerEnvironment()
      // Made for this run: what a new person's PIN is sealed and looked up with.
      process.env.STAFF_PIN_PEPPER = 'a-test-pepper-of-at-least-32-characters'
      process.env.SEAL_PUBLIC_KEY = generateKeyPairSync('x25519')
        .publicKey.export({ type: 'spki', format: 'der' })
        .toString('base64url')
      vi.stubGlobal('fetch', refusingFetch)
      owner = openOwnerPool()
      app = getPool()
      auth = createAuth({ scripts: true })
      a = await seedOrg(app, owner, 'LEAVEA')
      b = await seedOrg(app, owner, 'LEAVEB')
      for (const org of [a, b]) {
        await owner.query(
          `update restro.venues set settings = settings || '{"modules":{"ordering":true}}'::jsonb
          where tenant_id = $1`,
          [org.tenantId],
        )
        // Better Auth looks an email up in lower case; the seed's ids are mixed.
        await owner.query('update restro.auth_user set email = lower(email) where id = $1', [
          org.ownerId,
        ])
        await givePassword(org.ownerId)
        ownerCookies.set(org.tenantId, await signIn(org.ownerId))
      }
    }, 120_000)

    beforeEach(() => {
      during.signOutFails = false
      during.markFails = false
      during.afterSignOut = null
    })

    afterAll(async () => {
      vi.unstubAllGlobals()
      if (owner === undefined) return
      const orgs = [a, b].filter((org) => org !== undefined)
      const ids = [...people, ...orgs.map((org) => org.ownerId)]
      await owner.query('delete from restro.auth_session where user_id = any($1)', [ids])
      await owner.query('delete from restro.auth_account where user_id = any($1)', [ids])
      await removeOrgs(owner, orgs)
      await owner.query('delete from restro.auth_user where id = any($1)', [people])
      await owner.end()
    }, 120_000)

    it('refuses a removed person’s next request on a page, an action and a live refresh', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const phone = await signIn(userId)
      const laptop = await signIn(userId)
      expect(await next(phone, a)).toMatchObject({ page: a.venues[0].id, refresh: true })

      expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })

      expect(await sessionsOf(userId)).toEqual([])
      expect(await next(phone, a)).toEqual(REFUSED)
      expect(await next(laptop, a)).toEqual(REFUSED)
      expect(await memberRole(userId, a.tenantId)).toBe('left')
      // Removed again, from a screen that still showed them: accepted, and nothing changes.
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })
    }, 60_000)

    it('gives nothing to somebody who left and signs in again with the password they know', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      await remove(a, staffMemberId)

      const again = await signIn(userId)
      expect(await next(again, a)).toEqual({
        page: '/no-organization',
        action: '/no-organization',
        refresh: '/no-organization',
      })
      for (const path of ['list-members', 'get-full-organization', 'list'].map(
        (name) => `/organization/${name}?organizationId=${a.tenantId}`,
      )) {
        const answer = await http(again, path)
        expect(answer.status, path).toBe(404)
        expect(await answer.text(), path).not.toContain(a.ownerId)
      }
    }, 60_000)

    it('keeps the person out when signing them out fails, and their next request finishes it', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const phone = await signIn(userId)
      during.signOutFails = true
      expect(await remove(a, staffMemberId)).toEqual({ ok: false, error: 'failed' })
      expect(await sessionsOf(userId)).toHaveLength(1)
      // Still failing: no page, no action, no read, whatever the answer looks like.
      for (const ask of [page, action, refresh]) {
        const answer = await as(phone, () => ask(a).catch(() => 'no answer'))
        expect(['no answer', '/login', false]).toContainEqual(
          typeof answer === 'object' ? (answer as { ok: boolean }).ok : answer,
        )
      }
      during.signOutFails = false
      expect(await next(phone, a)).toEqual(REFUSED)
      expect(await sessionsOf(userId)).toEqual([])
      expect(await memberRole(userId, a.tenantId)).toBe('left')
    }, 60_000)

    it('finishes a removal that failed halfway when it is asked again', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      await signIn(userId)
      during.signOutFails = true
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: false })
      during.signOutFails = false
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })
      expect(await sessionsOf(userId)).toEqual([])
    }, 60_000)

    it('leaves nothing to an owner or an admin removed for good, in an open session too', async () => {
      for (const role of ['owner', 'admin'] as const) {
        const userId = await account(a, role)
        const staffMemberId = await alsoAtVenue(a, userId)
        const phone = await signIn(userId)
        expect(await next(phone, a), role).toMatchObject({ page: a.venues[0].id, refresh: true })
        expect(await remove(a, staffMemberId), role).toMatchObject({ ok: true })
        expect(await sessionsOf(userId), role).toEqual([])
        expect(await memberRole(userId, a.tenantId), role).toBe('left')
        expect(await next(phone, a), role).toEqual(REFUSED)
        expect(await as(await signIn(userId), () => page(a)), role).toBe('/no-organization')
      }
    }, 60_000)

    it('leaves an owner taken off one venue everything they have there', async () => {
      const userId = await account(a, 'owner')
      const staffMemberId = await alsoAtVenue(a, userId)
      const phone = await signIn(userId)
      const venueId = a.venues[0].id
      expect(
        await asOwner(a, () => removeFromVenueAction({ venueId, staffMemberId })),
      ).toMatchObject({ ok: true })
      expect(await sessionsOf(userId)).toHaveLength(1)
      expect(await next(phone, a)).toMatchObject({ page: venueId, refresh: true })
    }, 60_000)

    it('leaves an account’s other organisation, and its sign-in there, alone', async () => {
      const userId = await account(a)
      await join(b, userId, 'owner')
      const staffMemberId = await hire(a, userId)
      const phone = await signIn(userId)
      expect((await as(phone, getAccess))?.organization?.id).toBe(a.tenantId)

      expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })

      const access = await as(phone, getAccess)
      expect(access?.organizations.map((org) => org.id)).toEqual([b.tenantId])
      expect(access?.organization).toMatchObject({ id: b.tenantId, role: 'owner' })
      expect(await as(phone, () => page(b))).toBe(b.venues[0].id)
      expect(await as(phone, () => page(a))).toBe('NEXT_HTTP_ERROR_FALLBACK;404')
      // The password prompt puts a new sign-in back in the organisation the old one names.
      expect((await sessionsOf(userId)).map((row) => row.active_organization_id)).toEqual([
        b.tenantId,
      ])
      await signIn(userId)
      expect((await sessionsOf(userId)).map((row) => row.active_organization_id)).toEqual([
        b.tenantId,
        b.tenantId,
      ])
    }, 60_000)

    it('signs a stopped tablet out, and nobody out anywhere else', async () => {
      const userId = await account(a)
      await hire(a, userId)
      const tablet = await signIn(userId)
      const phone = await signIn(userId)
      const venueId = a.venues[0].id
      const deviceId = await markedBrowser(tablet, venueId, 'Bar')
      expect(await as(tablet, () => page(a))).toBe(venueId)

      // The sign-out fails first: the tablet is refused all the same.
      during.signOutFails = true
      expect(await asOwner(a, () => revokeSharedDeviceAction({ venueId, deviceId }))).toEqual({
        ok: false,
        error: 'failed',
      })
      expect(await as(tablet, () => page(a).catch(() => 'no answer'))).toBe('no answer')
      during.signOutFails = false
      expect(await asOwner(a, () => revokeSharedDeviceAction({ venueId, deviceId }))).toMatchObject(
        { ok: true },
      )

      expect(await next(tablet, a)).toEqual(REFUSED)
      expect(await next(phone, a)).toMatchObject({ page: venueId, refresh: true })
      expect(await sessionsOf(userId)).toHaveLength(1)
      // Signing in on it again is an ordinary sign-in.
      expect(await as(await signIn(userId), () => page(a))).toBe(venueId)
    }, 60_000)

    it('ends one venue only: its shared browser goes, the person’s own sign-in and other venue stay', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId, [0, 1])
      const tablet = await signIn(userId)
      const phone = await signIn(userId)
      const venueId = a.venues[0].id
      await markedBrowser(tablet, venueId, 'Door')

      expect(
        await asOwner(a, () => removeFromVenueAction({ venueId, staffMemberId })),
      ).toMatchObject({ ok: true })

      expect(await as(tablet, () => page(a))).toBe('/login')
      expect(await as(phone, () => page(a, 1))).toBe(a.venues[1].id)
      expect(await as(phone, () => page(a, 0))).not.toBe(venueId)
      expect(await memberRole(userId, a.tenantId)).toBe('member')
    }, 60_000)

    it('keeps a phone from asking for alerts again after its person left', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const phone = await signIn(userId)
      const venueId = a.venues[0].id
      const device = {
        venueId,
        endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
        p256dh: `B${'p'.repeat(86)}`,
        auth: 'a'.repeat(22),
      }
      expect(await as(phone, () => subscribePushAction(device))).toMatchObject({ ok: true })
      await remove(a, staffMemberId)
      expect(await as(phone, () => outcome(() => subscribePushAction(device)))).toBe('/login')
      const { rows } = await owner.query(
        'select 1 from restro.push_subscriptions where user_id = $1 and revoked_at is null',
        [userId],
      )
      expect(rows).toEqual([])
    }, 60_000)

    it.each(['unlinked', 'replaced'] as const)(
      'signs the old account out when it is %s, and removing the person afterwards leaves nobody in',
      async (how) => {
        const userId = await account(a)
        const other = await account(a)
        const staffMemberId = await hire(a, userId, [0, 1])
        const phone = await signIn(userId)
        const venueId = a.venues[0].id
        const next_ = how === 'unlinked' ? null : other
        const link = () =>
          asOwner(a, () => linkAccountAction({ venueId, staffMemberId, userId: next_ }))
        during.signOutFails = true
        expect(await link()).toEqual({ ok: false, error: 'failed' })
        // Out already: the sign-in is there and opens nothing.
        expect(await sessionsOf(userId)).toHaveLength(1)
        expect(await as(phone, () => page(a).catch(() => 'no answer'))).toBe('no answer')
        during.signOutFails = false
        // Asked again it changes nothing more and finishes the sign-out.
        expect(await link()).toMatchObject({ ok: true })
        expect(await sessionsOf(userId)).toEqual([])
        expect(await memberRole(userId, a.tenantId)).toBe('left')
        expect(await next(phone, a)).toEqual(REFUSED)

        const mine = await signIn(other)
        if (how === 'replaced') expect(await as(mine, () => page(a))).toBe(venueId)
        expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })
        expect(await as(await signIn(userId), () => page(a))).toBe('/no-organization')
        if (how === 'replaced') expect(await as(mine, () => page(a))).toBe('/login')
      },
      60_000,
    )

    it('signs an unlinked account out and says so, an owner’s and an admin’s too', async () => {
      const venueId = a.venues[0].id
      for (const role of ['member', 'owner', 'admin'] as const) {
        const userId = await account(a, role)
        const staffMemberId =
          role === 'member' ? await hire(a, userId) : await alsoAtVenue(a, userId)
        await signIn(userId)
        const answer = await asOwner(a, () =>
          linkAccountAction({ venueId, staffMemberId, userId: null }),
        )
        expect(answer, role).toMatchObject({ ok: true, details: { signIn: 'ended' } })
        expect(await sessionsOf(userId), role).toEqual([])
      }
    }, 60_000)

    it('brings the person back when the same account is linked again, and a second leaving ends all again', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const venueId = a.venues[0].id
      const link = (to: string | null) =>
        asOwner(a, () => linkAccountAction({ venueId, staffMemberId, userId: to }))
      await link(null)
      expect(await memberRole(userId, a.tenantId)).toBe('left')
      expect(await link(userId)).toMatchObject({ ok: true })
      expect(await memberRole(userId, a.tenantId)).toBe('member')
      const phone = await signIn(userId)
      expect(await next(phone, a)).toMatchObject({ page: venueId, refresh: true })

      during.signOutFails = true
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: false })
      during.signOutFails = false
      expect(await next(phone, a)).toEqual(REFUSED)
      expect(await sessionsOf(userId)).toEqual([])
    }, 60_000)

    it('finishes a second leaving that failed halfway though the row still says "left"', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const phone = await signIn(userId)
      // As when the mark of an earlier leaving was never taken off.
      await owner.query(`update restro.auth_member set role = 'left' where user_id = $1`, [userId])
      expect(await as(phone, () => page(a))).toBe(a.venues[0].id)
      await owner.query(`update restro.auth_member set role = 'left' where user_id = $1`, [userId])
      during.signOutFails = true
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: false })
      during.signOutFails = false
      expect(await sessionsOf(userId)).toHaveLength(1)
      expect(await as(phone, () => page(a))).toBe('/login')
      expect(await sessionsOf(userId)).toEqual([])
    }, 60_000)

    it('gives nothing to a sign-in made while the leaving is being finished', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const late: string[] = []
      during.afterSignOut = async () => {
        // One that saw the leaving, and one that had read the organisation just before it.
        late.push(await signIn(userId), await signIn(userId))
        await owner.query(
          `update restro.auth_session set active_organization_id = $2
            where id = (select id from restro.auth_session where user_id = $1
                         order by created_at desc limit 1)`,
          [userId, a.tenantId],
        )
      }
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })
      expect(late).toHaveLength(2)
      for (const cookie of late) {
        const answer = await next(cookie, a)
        for (const where of Object.values(answer)) {
          expect(['/login', '/no-organization']).toContain(where)
        }
      }
      // The one that still named the organisation is gone, not only refused.
      expect(
        (await sessionsOf(userId)).filter((row) => row.active_organization_id === a.tenantId),
      ).toEqual([])
    }, 60_000)

    it('keeps the person out when marking the membership fails, and finishes it later', async () => {
      for (const later of ['their next sign-in', 'the same removal again'] as const) {
        const userId = await account(a)
        const staffMemberId = await hire(a, userId)
        const phone = await signIn(userId)
        during.markFails = true
        expect(await remove(a, staffMemberId), later).toEqual({ ok: false, error: 'failed' })
        expect(await memberRole(userId, a.tenantId), later).toBe('member')
        expect(await next(phone, a), later).toEqual(REFUSED)
        during.markFails = false
        if (later === 'the same removal again') {
          expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })
        } else {
          expect(await as(await signIn(userId), () => page(a))).toBe('/login')
        }
        expect(await memberRole(userId, a.tenantId), later).toBe('left')
        expect(await as(await signIn(userId), () => page(a)), later).toBe('/no-organization')
      }
    }, 60_000)

    it('never turns a stopped shared browser into a sign-in of another organisation', async () => {
      const userId = await account(a)
      await join(b, userId, 'owner')
      const staffMemberId = await hire(a, userId)
      const tablet = await signIn(userId)
      const phone = await signIn(userId)
      const venueId = a.venues[0].id
      await markedBrowser(tablet, venueId, 'Bar')
      during.signOutFails = true
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: false })
      during.signOutFails = false
      // The phone's request finishes the leaving, for the tablet too.
      expect(await as(phone, () => page(b))).toBe(b.venues[0].id)
      expect(await as(tablet, () => page(b))).toBe('/login')
    }, 60_000)

    it('removes for good a person who has no role left', async () => {
      const userId = await account(a)
      const staffMemberId = await hire(a, userId)
      const phone = await signIn(userId)
      const venueId = a.venues[0].id
      await asOwner(a, () => removeFromVenueAction({ venueId, staffMemberId }))
      const listed = async () =>
        (
          await loadStaffView({
            tenantId: a.tenantId,
            venueId,
            venueName: 'Club',
            userId: a.ownerId,
            sessionId: 'the-owner',
            email: 'owner@example.test',
          })
        )?.withoutRole.find((person) => person.id === staffMemberId)
      expect(await listed()).toEqual({
        id: staffMemberId,
        name: 'Waiter',
        hasAccount: true,
        telegramGroup: false,
        organizationRoles: [],
        manageable: true,
        removable: true,
      })
      expect(await remove(a, staffMemberId)).toMatchObject({ ok: true })
      expect(await sessionsOf(userId)).toEqual([])
      expect(await as(phone, () => page(a))).toBe('/login')
    }, 60_000)

    it('serves a reader the accounts and names of only the people they are shown', async () => {
      const [first, second] = a.venues
      const rows = roleRows(owner, a.tenantId)
      const works = async (name: string, venueId: string, roleId: string) => {
        const userId = await account(a)
        await rows.holdAtVenue(await rows.personOf(userId, name), venueId, roleId)
        return userId
      }
      const boss = await rows.venueRole({ venueId: first.id, name: 'Boss', kind: 'venue_owner' })
      const runs = await rows.venueRole({
        venueId: first.id,
        name: 'Runs the floor',
        permissions: ['settings.roles'],
      })
      const oneOwner = await works('One Owner', first.id, boss)
      const manager = await works('The Manager', first.id, runs)
      const here = await works('Works Here', first.id, first.role)
      const there = await works('Works Elsewhere', second.id, second.role)
      const admin = await account(a, 'admin')
      const read = (userId: string) =>
        loadStaffView({
          tenantId: a.tenantId,
          venueId: first.id,
          venueName: 'Club',
          userId,
          sessionId: 'a-reader',
          email: 'reader@example.test',
        })
      for (const reader of [oneOwner, manager]) {
        const served = JSON.stringify(await read(reader))
        expect(served).toContain('Works Here')
        for (const secret of [there, 'Works Elsewhere']) expect(served).not.toContain(secret)
      }
      const theirs = await read(oneOwner)
      expect(theirs?.accounts.find(({ userId }) => userId === here)?.linkedTo).toBe('Works Here')
      const whole = await read(admin)
      expect(whole?.accounts.find(({ userId }) => userId === there)?.linkedTo).toBe(
        'Works Elsewhere',
      )
      // Taking an account somebody unseen has: refused, and nobody is named.
      const staffMemberId = await rows.personOf(here)
      const refused = await as(await signIn(oneOwner), () =>
        linkAccountAction({ venueId: first.id, staffMemberId, userId: there }),
      )
      expect(refused).toMatchObject({ ok: false, error: 'account_taken' })
      expect(JSON.stringify(refused)).not.toContain('Works Elsewhere')
    }, 60_000)

    it('asks the database as often however many organisations an account has', async () => {
      const one = await account(a)
      await hire(a, one)
      const three = await account(a)
      await hire(a, three)
      await join(b, three)
      const count = async (userId: string) => {
        const cookie = await signIn(userId)
        await as(cookie, getAccess)
        const query = vi.spyOn(pg.Client.prototype, 'query')
        try {
          expect((await as(cookie, getAccess))?.organization?.id).toBe(a.tenantId)
          return query.mock.calls.map(([asked_]) =>
            (typeof asked_ === 'string' ? asked_ : (asked_ as { text: string }).text).slice(0, 60),
          )
        } finally {
          query.mockRestore()
        }
      }
      const single = await count(one)
      expect(await count(three)).toHaveLength(single.length)
      // The session (two), the memberships, and one tenant transaction with one statement of ours:
      // begin, set_config, the statement, commit.
      expect(single.filter((text) => /^begin/i.test(text))).toHaveLength(1)
      expect(single, single.join('\n')).toHaveLength(QUERIES_PER_REQUEST)
    }, 60_000)
  },
)
