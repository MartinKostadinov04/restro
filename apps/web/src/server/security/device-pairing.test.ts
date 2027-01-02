// Pairing a bar tablet with a one-time code (D153, #311), end to end on a real Postgres as
// restro_app: the owner's "Add a device" action, the tablet's `POST /api/auth/device/pair` through
// Better Auth's own handler, and the check every request of the paired tablet passes
// (`deviceAccountHolds`, from `getAccess`). Only the owner adds or removes; another
// organisation's owner reaches nothing; a used, expired, locked or cancelled code pairs nothing;
// a network's wrong codes block it; a removed device is refused at its next request; the device's
// account is in no list of people; nothing logged holds the code or the key. A pairing refused for
// a reason known before it starts makes no account at all (#873); one refused in the moment
// between the code's check and the pairing leaves an inert account, the limitation #935 tracks.
import { createHash, createHmac } from 'node:crypto'

import type { DbPool } from '@restro/db'
import type pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createAuth } from '../auth'
import { getPool } from '../db'
import {
  addDeviceAction,
  cancelDeviceCodeAction,
  revokeSharedDeviceAction,
} from '../settings/staff-actions'
import { loadStaffView } from '../settings/staff-view'
import {
  DEVICE_COOKIE_MAX_AGE_SECONDS,
  deviceAccountHolds,
  isDeviceAccountEmail,
  pairingBadCodes,
} from '../staff/device-pairing'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { asked, refusingFetch, seen } from './attack-session'
import { linkAccount, removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'

vi.mock('@/server/session', async () => (await import('./attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('./attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('./attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('./attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('./attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('./attack-session')).logModule)

// Something to do between the code's check and the pairing, for the one test of that moment.
const beforePair = vi.hoisted(() => ({ run: null as null | (() => Promise<void>) }))
vi.mock('@restro/core/service', async (original) => {
  const service = await original<typeof import('@restro/core/service')>()
  return {
    ...service,
    applyService: async (...args: Parameters<typeof service.applyService>) => {
      const run = beforePair.run
      if ((args[1] as { readonly type?: string }).type === 'device.pair' && run !== null) {
        beforePair.run = null
        await run()
      }
      return service.applyService(...args)
    },
  }
})

/** What the tablet got back: the answer and its cookies by name. */
interface Paired {
  readonly answer: { ok: boolean; error?: string }
  readonly cookies: Map<string, { value: string; line: string }>
}

describe.skipIf(!hasDatabase)('pairing a bar tablet with a code (as restro_app; #311)', () => {
  let owner: pg.Pool
  let app: DbPool
  let auth: ReturnType<typeof createAuth>
  let a: SeededOrg
  let b: SeededOrg
  /** Every code and key the tests saw, to look for in the Log and the logs. */
  const secrets: string[] = []
  /** A network per scenario, so Better Auth's per-address limit never meets another test's. */
  let lastOctet = 10
  const network = () => `198.51.100.${lastOctet++}`

  const as = (org: SeededOrg, who: 'owner' | 'admin') => {
    const userId = who === 'owner' ? org.ownerId : org.adminId
    asked.person = { userId, tenantId: org.tenantId, role: who, sessionId: `s-${userId}` }
  }

  /** The raw answer of a pairing request, with headers of the test's choosing on top. */
  const pairRequest = (
    code: string,
    from: string,
    over: Record<string, string> = {},
    said: { readonly alerts?: string } = {},
  ) =>
    auth.handler(
      new Request('http://localhost:3000/api/auth/device/pair', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
          'sec-fetch-site': 'same-origin',
          'x-forwarded-for': from,
          ...over,
        },
        body: JSON.stringify({ code, ...said }),
      }),
    )

  async function pair(code: string, from: string): Promise<Paired> {
    const response = await pairRequest(code, from)
    const cookies = new Map<string, { value: string; line: string }>()
    for (const line of response.headers.getSetCookie()) {
      const [pairPart = ''] = line.split(';')
      const at = pairPart.indexOf('=')
      cookies.set(pairPart.slice(0, at), {
        value: decodeURIComponent(pairPart.slice(at + 1)),
        line,
      })
    }
    return { answer: (await response.json()) as Paired['answer'], cookies }
  }

  /** A new code at the organisation's first venue, as its owner. */
  async function addAt(org: SeededOrg, name: string) {
    as(org, 'owner')
    const added = await addDeviceAction({ venueId: org.venues[0].id, name })
    if (!added.ok) throw new Error(`no code: ${added.error}`)
    secrets.push(added.code, added.code.replaceAll('-', ''))
    return added
  }

  const deviceRow = async (deviceId: string) =>
    (
      await owner.query<{
        venue_id: string
        tenant_id: string
        account_user_id: string | null
        session_id: string
        credential_hash: string | null
        revoked_at: Date | null
      }>(
        `select venue_id, tenant_id, account_user_id, session_id, credential_hash, revoked_at
           from restro.shared_devices where id = $1`,
        [deviceId],
      )
    ).rows[0]

  const codeRow = async (deviceId: string) =>
    (
      await owner.query<{ ended_at: Date | null; end_reason: string | null; wrong_tries: number }>(
        'select ended_at, end_reason, wrong_tries from restro.device_pairing_codes where device_id = $1',
        [deviceId],
      )
    ).rows[0]

  /**
   * The device accounts made since `since`: members of the organisation, and accounts on the
   * device domain that belong to no organisation (made, then stopped before their member row).
   */
  const accountsSince = async (org: SeededOrg, since: Date) => {
    const members = await owner.query<{ id: string }>(
      `select u.id from restro.auth_user u join restro.auth_member m on m.user_id = u.id
        where m.organization_id = $1 and u.created_at >= $2`,
      [org.tenantId, since],
    )
    const loose = await owner.query<{ id: string }>(
      `select u.id from restro.auth_user u
        where u.email like '%@devices.restro.invalid' and u.created_at >= $1
          and not exists (select 1 from restro.auth_member m where m.user_id = u.id)`,
      [since],
    )
    return [...members.rows, ...loose.rows].map((row) => row.id)
  }

  const sessionsOf = async (userId: string) =>
    (
      await owner.query<{ n: number }>(
        'select count(*)::int as n from restro.auth_session where user_id = $1',
        [userId],
      )
    ).rows[0]?.n ?? 0

  /** Pairs a new device of `org` and answers its row, account, session and key. */
  async function pairedAt(org: SeededOrg, name: string) {
    const added = await addAt(org, name)
    const tablet = await pair(added.code.toLowerCase(), network())
    expect(tablet.answer).toEqual({ ok: true })
    const key = tablet.cookies.get('restro.device_key')?.value ?? ''
    secrets.push(key)
    const row = await deviceRow(added.deviceId)
    return {
      deviceId: added.deviceId,
      code: added.code,
      tablet,
      key,
      userId: row?.account_user_id ?? '',
      sessionId: row?.session_id ?? '',
    }
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    auth = createAuth({ scripts: true })
    a = await seedOrg(app, owner, 'PAIRA')
    b = await seedOrg(app, owner, 'PAIRB')
  }, 120_000)

  afterAll(async () => {
    vi.unstubAllGlobals()
    if (owner === undefined) return
    const tenants = [a?.tenantId, b?.tenantId].filter((id) => id !== undefined)
    const { rows } = await owner.query<{ id: string }>(
      `select u.id from restro.auth_user u join restro.auth_member m on m.user_id = u.id
        where m.organization_id = any($1) and u.email like '%@devices.restro.invalid'`,
      [tenants],
    )
    const devices = rows.map((row) => row.id)
    await owner.query(
      `delete from restro.auth_verification where identifier like 'device-pairing:%'
          and split_part(value, ' ', 1) = any($1)`,
      [tenants],
    )
    await removeOrgs(
      owner,
      [a, b].filter((org) => org !== undefined),
    )
    await owner.query('delete from restro.auth_session where user_id = any($1)', [devices])
    await owner.query('delete from restro.auth_account where user_id = any($1)', [devices])
    await owner.query('delete from restro.auth_user where id = any($1)', [devices])
    await owner.end()
  }, 120_000)

  it('ends the alerts here of whoever was signed in until the tablet was paired, and only then', async () => {
    const alerts = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`
    await owner.query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'restro', 'system', 'test-seed')`,
      [
        a.tenantId,
        a.adminId,
        createHash('sha256').update(alerts).digest('hex'),
        alerts,
        `B${'p'.repeat(86)}`,
        'a'.repeat(22),
      ],
    )
    const live = async () =>
      (
        await owner.query(
          'select 1 from restro.push_subscriptions where endpoint = $1 and revoked_at is null',
          [alerts],
        )
      ).rowCount
    const { internalAdapter, secret } = await auth.$context
    const { token } = await internalAdapter.createSession(a.adminId)
    const signature = createHmac('sha256', secret).update(token).digest('base64')
    const cookie = `restro.session_token=${encodeURIComponent(`${token}.${signature}`)}`
    const { code } = await addAt(a, 'Door tablet')
    const wrong = code.endsWith('0') ? `${code.slice(0, -1)}1` : `${code.slice(0, -1)}0`
    for (const [typed, ok, left] of [
      [wrong, false, 1],
      [code, true, 0],
    ] as const) {
      const response = await pairRequest(typed, network(), { cookie }, { alerts })
      expect(await response.json()).toMatchObject({ ok })
      expect(await live(), typed).toBe(left)
    }
  })

  it('pairs once: its own account and session, kept by a key only its hash of is stored', async () => {
    const added = await addAt(a, 'Bar tablet')
    expect(added.code).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{3}$/,
    )
    const left = Date.parse(added.expiresAt) - Date.now()
    expect(left).toBeGreaterThan(4 * 60_000)
    expect(left).toBeLessThanOrEqual(5 * 60_000)

    const tablet = await pair(added.code.toLowerCase(), network())
    expect(tablet.answer).toEqual({ ok: true })
    const session = tablet.cookies.get('restro.session_token')
    const key = tablet.cookies.get('restro.device_key')
    expect(session?.line).toContain(`Max-Age=${DEVICE_COOKIE_MAX_AGE_SECONDS}`)
    expect(key?.line).toContain(`Max-Age=${DEVICE_COOKIE_MAX_AGE_SECONDS}`)
    expect(key?.line).toMatch(/HttpOnly/i)
    secrets.push(key?.value ?? '')

    const row = await deviceRow(added.deviceId)
    expect(row).toMatchObject({ tenant_id: a.tenantId, venue_id: a.venues[0].id, revoked_at: null })
    expect(row?.credential_hash).toBe(
      createHash('sha256')
        .update(key?.value ?? '')
        .digest('hex'),
    )
    expect(row?.credential_hash).not.toContain(key?.value)
    expect(await codeRow(added.deviceId)).toMatchObject({ end_reason: 'used' })

    // The tablet's session is Better Auth's own, for the device's account (no person's).
    const found = await auth.api.getSession({
      headers: new Headers({
        cookie: `restro.session_token=${encodeURIComponent(session?.value ?? '')}`,
      }),
    })
    expect(found?.user.id).toBe(row?.account_user_id)
    expect(found?.session.id).toBe(row?.session_id)
    expect(isDeviceAccountEmail(found?.user.email ?? '')).toBe(true)
    // Its row says a tablet's pairing made it (D212).
    const made = await owner.query('select made_by from restro.auth_session where id = $1', [
      row?.session_id,
    ])
    expect(made.rows).toEqual([{ made_by: 'tablet' }])
    // The account carries no venue data: the tablet's name is on the device row only.
    expect(found?.user.name).toBe('Restro device')
    expect(found?.session.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 365 * 86_400_000)

    const holds = (over: Partial<Parameters<typeof deviceAccountHolds>[0]> = {}) =>
      deviceAccountHolds({
        tenantId: a.tenantId,
        userId: row?.account_user_id ?? '',
        sessionId: row?.session_id ?? '',
        deviceKey: key?.value,
        ...over,
      })
    expect(await holds()).toBe(true)
    // Attacks: no key, another key, the hash itself, another session, another organisation.
    expect(await holds({ deviceKey: undefined })).toBe(false)
    expect(await holds({ deviceKey: 'x'.repeat(43) })).toBe(false)
    expect(await holds({ deviceKey: row?.credential_hash ?? '' })).toBe(false)
    expect(await holds({ sessionId: 'another-session' })).toBe(false)
    expect(await holds({ tenantId: b.tenantId })).toBe(false)
    expect(await holds({ tenantId: null })).toBe(false)

    // Single use: the same code again pairs nothing.
    expect((await pair(added.code, network())).answer).toEqual({ ok: false, error: 'code_wrong' })
  }, 60_000)

  it("keeps the device's account out of every list of people, and shows the device as paired", async () => {
    const device = await pairedAt(a, 'Door tablet')
    const pending = await addAt(a, 'Spare tablet')
    as(a, 'owner')
    const view = await loadStaffView({
      tenantId: a.tenantId,
      venueId: a.venues[0].id,
      venueName: a.venues[0].name,
      timeZone: 'Europe/Sofia',
      userId: a.ownerId,
      sessionId: `s-${a.ownerId}`,
      email: `${a.ownerId}@example.test`,
    })
    expect(view).not.toBeNull()
    expect(JSON.stringify(view)).not.toContain(device.userId)
    // The one address in it is the reader's own.
    expect(JSON.stringify({ ...view, email: null })).not.toContain('@')
    expect(view?.roles.find((role) => role.defaultKind === 'owner')?.people).toBe(1)
    expect(view?.devices.find((d) => d.id === device.deviceId)).toMatchObject({ paired: true })
    expect(view?.pendingDevices.map((d) => d.id)).toContain(pending.deviceId)
    expect(view?.may).toContain('devices.add')
    // An admin sees the section but can't pair.
    const adminView = await loadStaffView({
      tenantId: a.tenantId,
      venueId: a.venues[0].id,
      venueName: a.venues[0].name,
      timeZone: 'Europe/Sofia',
      userId: a.adminId,
      sessionId: `s-${a.adminId}`,
      email: `${a.adminId}@example.test`,
    })
    expect(adminView?.may).not.toContain('devices.add')
  }, 60_000)

  it('lets only the owner add, cancel or remove a paired tablet', async () => {
    const device = await pairedAt(a, 'Owner only')
    const pending = await addAt(a, 'Owner only 2')
    as(a, 'admin')
    expect(await addDeviceAction({ venueId: a.venues[0].id, name: 'By the admin' })).toEqual({
      ok: false,
      error: 'owner_only',
    })
    expect(
      await cancelDeviceCodeAction({ venueId: a.venues[0].id, deviceId: pending.deviceId }),
    ).toEqual({ ok: false, error: 'owner_only' })
    expect(
      await revokeSharedDeviceAction({ venueId: a.venues[0].id, deviceId: device.deviceId }),
    ).toEqual({ ok: false, error: 'owner_only' })
    expect((await deviceRow(device.deviceId))?.revoked_at).toBeNull()
    expect(await codeRow(pending.deviceId)).toMatchObject({ ended_at: null })
  }, 60_000)

  it("gives another organisation's owner nothing of A's: no removal, no cancel, no pairing there", async () => {
    const device = await pairedAt(a, 'Not yours')
    const pending = await addAt(a, 'Not yours 2')
    as(b, 'owner')
    // At B's own venue, A's ids are nothing.
    expect(
      await revokeSharedDeviceAction({ venueId: b.venues[0].id, deviceId: device.deviceId }),
    ).toMatchObject({ ok: false })
    expect(
      await cancelDeviceCodeAction({ venueId: b.venues[0].id, deviceId: pending.deviceId }),
    ).toMatchObject({ ok: false })
    // At A's venue, B's owner is no one.
    expect(
      await revokeSharedDeviceAction({ venueId: a.venues[0].id, deviceId: device.deviceId }),
    ).toMatchObject({ ok: false })
    expect(await addDeviceAction({ venueId: a.venues[0].id, name: 'Into A' })).toMatchObject({
      ok: false,
    })
    expect((await deviceRow(device.deviceId))?.revoked_at).toBeNull()
    expect(await codeRow(pending.deviceId)).toMatchObject({ ended_at: null })
    expect(
      await deviceAccountHolds({
        tenantId: a.tenantId,
        userId: device.userId,
        sessionId: device.sessionId,
        deviceKey: device.key,
      }),
    ).toBe(true)
    // A's code pairs at A only: the device it made is A's, at A's venue.
    const tablet = await pair(pending.code, network())
    expect(tablet.answer).toEqual({ ok: true })
    expect(await deviceRow(pending.deviceId)).toMatchObject({
      tenant_id: a.tenantId,
      venue_id: a.venues[0].id,
    })
    const inB = await owner.query(
      'select 1 from restro.shared_devices where tenant_id = $1 and id = $2',
      [b.tenantId, pending.deviceId],
    )
    expect(inB.rowCount).toBe(0)
  }, 60_000)

  it('refuses a removed device at its next request, and keeps its row as removed', async () => {
    const device = await pairedAt(a, 'To remove')
    expect(await sessionsOf(device.userId)).toBe(1)
    as(a, 'owner')
    expect(
      await revokeSharedDeviceAction({ venueId: a.venues[0].id, deviceId: device.deviceId }),
    ).toMatchObject({ ok: true })
    const row = await deviceRow(device.deviceId)
    expect(row?.revoked_at).not.toBeNull()
    expect(row?.account_user_id).toBe(device.userId)
    expect(await sessionsOf(device.userId)).toBe(0)
    const session = device.tablet.cookies.get('restro.session_token')?.value ?? ''
    expect(
      await auth.api.getSession({
        headers: new Headers({ cookie: `restro.session_token=${encodeURIComponent(session)}` }),
      }),
    ).toBeNull()
    expect(
      await deviceAccountHolds({
        tenantId: a.tenantId,
        userId: device.userId,
        sessionId: device.sessionId,
        deviceKey: device.key,
      }),
    ).toBe(false)
  }, 60_000)

  it('refuses a device whose row is removed or gone even while its session lives (the attack)', async () => {
    const device = await pairedAt(a, 'Half removed')
    const holds = () =>
      deviceAccountHolds({
        tenantId: a.tenantId,
        userId: device.userId,
        sessionId: device.sessionId,
        deviceKey: device.key,
      })
    // Removed in the database, its session still there (a sign-out that never ran).
    await owner.query('update restro.shared_devices set revoked_at = now() where id = $1', [
      device.deviceId,
    ])
    expect(await sessionsOf(device.userId)).toBe(1)
    expect(await holds()).toBe(false)
    // No row at all.
    await owner.query('delete from restro.shared_devices where id = $1', [device.deviceId])
    expect(await holds()).toBe(false)
  }, 60_000)

  it("keeps an orphaned device account (its venue's rows purged) out of Team and unlinkable", async () => {
    const device = await pairedAt(a, 'Purged with the venue')
    // What a venue purge leaves (#863): the account and its member row, no device or code row.
    await owner.query('delete from restro.shared_devices where id = $1', [device.deviceId])
    await owner.query('delete from restro.device_pairing_codes where device_id = $1', [
      device.deviceId,
    ])
    const user = await owner.query<{ name: string; email: string }>(
      'select name, email from restro.auth_user where id = $1',
      [device.userId],
    )
    expect(user.rows[0]?.name).toBe('Restro device')
    expect(JSON.stringify(user.rows)).not.toContain('Purged with the venue')
    as(a, 'owner')
    const view = await loadStaffView({
      tenantId: a.tenantId,
      venueId: a.venues[0].id,
      venueName: a.venues[0].name,
      timeZone: 'Europe/Sofia',
      userId: a.ownerId,
      sessionId: `s-${a.ownerId}`,
      email: `${a.ownerId}@example.test`,
    })
    expect(JSON.stringify(view)).not.toContain(device.userId)
    expect(view?.roles.find((role) => role.defaultKind === 'owner')?.people).toBe(1)
    await expect(linkAccount(app, a, a.venues[0].staff, device.userId)).rejects.toThrow(
      'account_unknown',
    )
    expect(
      await deviceAccountHolds({
        tenantId: a.tenantId,
        userId: device.userId,
        sessionId: device.sessionId,
        deviceKey: device.key,
      }),
    ).toBe(false)
  }, 60_000)

  it('refuses an expired code, and a cancelled one, and makes no account for either', async () => {
    const before = new Date()
    const expired = await addAt(a, 'Too late')
    await owner.query(
      "update restro.device_pairing_codes set expires_at = now() - interval '1 second' where device_id = $1",
      [expired.deviceId],
    )
    expect((await pair(expired.code, network())).answer).toEqual({
      ok: false,
      error: 'code_expired',
    })
    expect(await codeRow(expired.deviceId)).toMatchObject({ end_reason: 'expired' })
    expect((await deviceRow(expired.deviceId))?.account_user_id ?? null).toBeNull()

    const cancelled = await addAt(a, 'Changed my mind')
    as(a, 'owner')
    expect(
      await cancelDeviceCodeAction({ venueId: a.venues[0].id, deviceId: cancelled.deviceId }),
    ).toMatchObject({ ok: true })
    expect(await codeRow(cancelled.deviceId)).toMatchObject({ end_reason: 'cancelled' })
    expect((await pair(cancelled.code, network())).answer).toEqual({
      ok: false,
      error: 'code_wrong',
    })
    expect(await accountsSince(a, before)).toEqual([])
  }, 60_000)

  it('locks a code at its fifth wrong try; the right code then pairs nothing, and no account is made', async () => {
    const before = new Date()
    const added = await addAt(a, 'Guessed at')
    const from = network()
    const selector = added.code.slice(0, 3)
    const right = added.code.replaceAll('-', '')
    const wrongs = ['000000', '111111', '222222', '333333', '444444', '555555']
      .map((rest) => `${selector}${rest}`)
      .filter((code) => code !== right)
      .slice(0, 5)
    const answers: string[] = []
    for (const code of wrongs) answers.push((await pair(code, from)).answer.error ?? 'ok')
    expect(answers).toEqual(['code_wrong', 'code_wrong', 'code_wrong', 'code_wrong', 'code_locked'])
    expect(await codeRow(added.deviceId)).toMatchObject({ end_reason: 'locked', wrong_tries: 5 })
    expect((await pair(added.code, network())).answer).toMatchObject({ ok: false })
    expect((await deviceRow(added.deviceId))?.account_user_id ?? null).toBeNull()
    // Neither the wrong codes nor the right one after the lock made an account.
    expect(await accountsSince(a, before)).toEqual([])
  }, 60_000)

  it('blocks a network at its tenth wrong code, whatever codes they were', async () => {
    const from = network()
    const answers: string[] = []
    for (let i = 0; i < 10; i++) {
      answers.push((await pair(`ZZZ-ZZZ-${String(i).padStart(3, '0')}`, from)).answer.error ?? '')
    }
    expect(answers.slice(0, 9).every((answer) => answer === 'code_wrong')).toBe(true)
    expect(answers[9]).toBe('too_many')
    expect(pairingBadCodes.check(from).kind).toBe('blocked')
    expect(seen.warnings).toContainEqual({ event: 'device_pairing_network_blocked' })
  }, 60_000)

  it('refuses a pairing from another site, or not as JSON, before the code is even read', async () => {
    const added = await addAt(a, 'Login CSRF')
    const code = added.code
    const refusals: [Record<string, string>, number][] = [
      [{ origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, 403],
      [{ origin: 'https://evil.example' }, 403],
      [{ 'sec-fetch-site': 'same-site' }, 403],
      [{ origin: 'null' }, 403],
      // What a plain HTML form of another site can send, with no preflight.
      [{ 'content-type': 'application/x-www-form-urlencoded' }, 415],
      [{ 'content-type': 'text/plain' }, 415],
    ]
    for (const [over, status] of refusals) {
      const response = await pairRequest(code, network(), over)
      expect(response.status, JSON.stringify(over)).toBe(status)
      expect(response.headers.getSetCookie(), JSON.stringify(over)).toEqual([])
    }
    // Untouched: no try counted, still waiting, and the page's own request pairs with it.
    expect(await codeRow(added.deviceId)).toMatchObject({ ended_at: null, wrong_tries: 0 })
    expect((await pair(code, network())).answer).toEqual({ ok: true })
  }, 60_000)

  it("refuses a device's session on Better Auth's own API without its key, and signs it out", async () => {
    const device = await pairedAt(a, 'API caller')
    const session = device.tablet.cookies.get('restro.session_token')?.value ?? ''
    const call = (path: string, withKey: boolean) =>
      auth.handler(
        new Request(`http://localhost:3000/api/auth${path}`, {
          headers: {
            cookie: [
              `restro.session_token=${encodeURIComponent(session)}`,
              ...(withKey ? [`restro.device_key=${encodeURIComponent(device.key)}`] : []),
            ].join('; '),
          },
        }),
      )
    // With its key, the tablet's own pages work: its session.
    const own = await call('/get-session', true)
    expect(own.status).toBe(200)
    expect(((await own.json()) as { user?: { id: string } } | null)?.user?.id).toBe(device.userId)
    // A copied session token without the key gets nothing, and the account is signed out.
    const copied = await call('/get-session', false)
    expect(copied.status).toBe(401)
    expect(JSON.stringify(await copied.json())).not.toContain(device.userId)
    expect(await sessionsOf(device.userId)).toBe(0)
    expect(await (await call('/get-session', true)).json()).toBeNull()
  }, 60_000)

  it('keeps at most five codes waiting per organisation, then says why', async () => {
    await owner.query(
      `update restro.device_pairing_codes set ended_at = now(), end_reason = 'cancelled'
        where tenant_id = $1 and ended_at is null`,
      [b.tenantId],
    )
    const made: string[] = []
    for (let i = 0; i < 5; i++) made.push((await addAt(b, `Waiting ${i}`)).deviceId)
    as(b, 'owner')
    expect(await addDeviceAction({ venueId: b.venues[0].id, name: 'Sixth' })).toEqual({
      ok: false,
      error: 'too_many_codes',
    })
    // Cancelling one frees its place.
    expect(
      await cancelDeviceCodeAction({ venueId: b.venues[0].id, deviceId: made[0] ?? '' }),
    ).toMatchObject({ ok: true })
    made.push((await addAt(b, 'Sixth, later')).deviceId)
    for (const deviceId of made.slice(1)) {
      await cancelDeviceCodeAction({ venueId: b.venues[0].id, deviceId })
    }
  }, 60_000)

  it('refuses a second tablet on a code whose device is already shared before any account is made', async () => {
    const added = await addAt(a, 'Lost the race')
    // Another tablet got there first: a device row under this code's device id already exists.
    await owner.query(
      `insert into restro.shared_devices (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
       values ($1, $2, $3, 'First', $4, 'staff', $5, 'jb_test')`,
      [added.deviceId, a.tenantId, a.venues[0].id, `sess-first-${added.deviceId}`, 'user:first'],
    )
    const before = new Date()
    const tablet = await pair(added.code, network())
    expect(tablet.answer).toEqual({ ok: false, error: 'failed' })
    expect(tablet.cookies.size).toBe(0)
    // Refused at the code's check (#873): no account, no member row, and not a wrong try.
    expect(await accountsSince(a, before)).toEqual([])
    expect(await codeRow(added.deviceId)).toMatchObject({ ended_at: null, wrong_tries: 0 })
    await owner.query('delete from restro.shared_devices where id = $1', [added.deviceId])
  }, 60_000)

  it('pairs with the right code after refusals, making exactly one account', async () => {
    const added = await addAt(a, 'Right after wrong')
    const selector = added.code.slice(0, 3)
    const right = added.code.replaceAll('-', '')
    const wrong = `${selector}${right.slice(3) === '000000' ? '000001' : '000000'}`
    const before = new Date()
    expect((await pair(wrong, network())).answer).toEqual({ ok: false, error: 'code_wrong' })
    expect(await accountsSince(a, before)).toEqual([])
    expect((await pair(added.code, network())).answer).toEqual({ ok: true })
    const accounts = await accountsSince(a, before)
    expect(accounts).toHaveLength(1)
    expect((await deviceRow(added.deviceId))?.account_user_id).toBe(accounts[0])
  }, 60_000)

  it('deletes the session of a pairing refused after its account was made, and leaves the account inert (#935)', async () => {
    const added = await addAt(a, 'Cancelled meanwhile')
    // The owner cancels the code in the moment between its check and the pairing: limitation (b)
    // of the plugin's header, which #935 tracks.
    beforePair.run = async () => {
      await owner.query(
        `update restro.device_pairing_codes set ended_at = now(), end_reason = 'cancelled'
          where device_id = $1`,
        [added.deviceId],
      )
    }
    const before = new Date()
    const tablet = await pair(added.code, network())
    expect(beforePair.run).toBeNull()
    expect(tablet.answer).toEqual({ ok: false, error: 'code_wrong' })
    expect(tablet.cookies.size).toBe(0)
    const accounts = await accountsSince(a, before)
    expect(accounts).toHaveLength(1)
    const { rows } = await owner.query<{ name: string; email: string }>(
      'select name, email from restro.auth_user where id = $1',
      [accounts[0]],
    )
    // What stays: the account and its member row, a device's by name and domain, signed out,
    // bound to no device, so nothing ever lets it in.
    expect(rows[0]?.name).toBe('Restro device')
    expect(isDeviceAccountEmail(rows[0]?.email ?? '')).toBe(true)
    expect(await sessionsOf(accounts[0] ?? '')).toBe(0)
    expect(
      (
        await owner.query('select 1 from restro.shared_devices where account_user_id = $1', [
          accounts[0],
        ])
      ).rowCount,
    ).toBe(0)
  }, 60_000)

  it('logs nothing that holds a code or a key, and the Log names devices by id', async () => {
    const { rows } = await owner.query<{ row: string }>(
      'select row_to_json(l)::text as row from restro.log_entries l where tenant_id = $1',
      [a.tenantId],
    )
    const said = [
      ...rows.map((row) => row.row),
      ...seen.errors,
      ...seen.warnings.map((warning) => JSON.stringify(warning)),
    ].join('\n')
    expect(rows.length).toBeGreaterThan(0)
    for (const secret of secrets.filter((value) => value.length >= 9)) {
      expect(said).not.toContain(secret)
    }
  })
})
