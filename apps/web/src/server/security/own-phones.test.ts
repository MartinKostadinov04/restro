// A person's own phone at the door (D212, #1280), on a real Postgres as restro_app: the four
// endpoints through Better Auth's own handler, a phone made of code that can lie (`software-phone.ts`),
// and the real `getAccess` behind a page. What a code is worth is core's (`own-phones.test.ts`
// there); here is what a browser may send, in what order, from where, and what a sign-in made with a
// passkey is worth afterwards.
import { roleRows } from '@restro/core/role-rows-testing'
import { endpointHashOf } from '@restro/core/service'
import type { DbPool } from '@restro/db'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { enterOrganization } from '../actions'
import { createAuth } from '../auth'
import { getAuthDb, getPool } from '../db'
import { getAccess } from '../session'
import { runSettingsCommand, type SettingsScope } from '../settings/command'
import { codePointers } from '../staff/code-pointers'
import { addDevice } from '../staff/device-pairing'
import {
  cancelPhoneCode,
  deviceNamed,
  endOwnPhone,
  issuePhoneCode,
  phoneBadCodes,
} from '../staff/own-phones'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'
import { venuePageGuard } from '../venue-page-guard'
import { refusingFetch, seen } from './attack-session'
import { removeOrgs, type SeededOrg, seedOrg } from './tests/attack-world'
import { type Lies, SoftwarePhone } from './tests/software-phone'

/** The browser asking: its cookies. */
const asking = vi.hoisted(() => ({ cookie: '' }))
vi.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: asking.cookie }),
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

/** The ended sign-ins can't be tidied away: what the database's own failure looks like. */
const tidying = vi.hoisted(() => ({ fails: false }))
vi.mock('../staff/own-phones', async (original) => {
  const real = await original<typeof import('../staff/own-phones')>()
  return {
    ...real,
    dropEndedSignIns: async () => {
      if (tidying.fails) throw new Error('connection lost')
      return real.dropEndedSignIns()
    },
  }
})

const PASSWORD = 'a-test-password-1'
const SITE = 'http://localhost:3000'
const PATHS = [
  '/phone/code',
  '/phone/save',
  '/passkey/options',
  '/passkey/verify',
  '/passkey/mine',
  '/passkey/new',
  '/passkey/add',
  '/passkey/remove',
] as const
type Path = (typeof PATHS)[number] | '/alerts/mine'
/** The body each address takes, with nothing true in it. */
const ANY_BODY: Readonly<Record<Path, object>> = {
  '/alerts/mine': { alerts: 'https://push.example.test/nobody' },
  '/phone/code': { code: 'ABC-DEF-GHJ' },
  '/phone/save': { passkey: new SoftwarePhone().create({ challenge: 'x' }) },
  '/passkey/mine': {},
  '/passkey/new': {},
  '/passkey/add': { passkey: new SoftwarePhone().create({ challenge: 'x' }) },
  '/passkey/remove': { id: 'nobody-s' },
  '/passkey/options': { for: 'sign_in' },
  '/passkey/verify': {
    passkey: (() => {
      const phone = new SoftwarePhone()
      phone.create({ challenge: 'x', user: { id: 'eA' } })
      return phone.use({ challenge: 'x' })
    })(),
  },
}

interface Answer {
  readonly ok: boolean
  readonly error?: string
  readonly name?: string
  readonly club?: string
  readonly signedIn?: boolean
  readonly mine?: boolean
  readonly passkeys?: readonly { id: string; device: string | null; addedAt: string }[]
  readonly mayAdd?: boolean
  readonly onTablet?: boolean
  readonly signedOut?: boolean
  // biome-ignore lint/suspicious/noExplicitAny: what the browser gets, read by the software phone.
  readonly options?: any
}

describe('what a phone calls itself', () => {
  it.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 19_2 like Mac OS X) Safari/604.1', 'iPhone'],
    ['Mozilla/5.0 (iPad; CPU OS 19_2 like Mac OS X) Safari/604.1', 'iPad'],
    ['Mozilla/5.0 (Linux; Android 16; Pixel 9) Chrome/143.0.0.0 Mobile', 'Android'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', 'Mac'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/143.0.0.0', 'Windows'],
    ['something else', null],
    [null, null],
  ])('%s', (userAgent, device) => {
    expect(deviceNamed(userAgent)).toBe(device)
  })
})

describe.skipIf(!hasDatabase)('a person’s own phone at the door (as restro_app; #1280)', () => {
  let owner: pg.Pool
  let app: DbPool
  let auth: ReturnType<typeof createAuth>
  let a: SeededOrg
  let b: SeededOrg
  const accounts: string[] = []
  /** Every code, passkey and address of this file, to look for in the logs. */
  const secrets: string[] = []
  let lastNetwork = 0
  const network = () => `198.51.${100 + Math.floor(++lastNetwork / 250)}.${(lastNetwork % 250) + 1}`

  /** One browser: its cookies and the network it is on. */
  class Browser {
    readonly jar = new Map<string, string>()
    constructor(readonly from = network()) {}

    get cookie(): string {
      return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ')
    }

    async send(path: string, body: unknown, over: Record<string, string> = {}): Promise<Response> {
      const response = await auth.handler(
        new Request(`${SITE}/api/auth${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: SITE,
            'sec-fetch-site': 'same-origin',
            'x-forwarded-for': this.from,
            cookie: this.cookie,
            ...over,
          },
          body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
      )
      this.keep(response.headers)
      return response
    }

    keep(headers: Headers): void {
      for (const line of headers.getSetCookie()) {
        const [pair = ''] = line.split(';')
        const at = pair.indexOf('=')
        const value = pair.slice(at + 1)
        if (value === '') this.jar.delete(pair.slice(0, at))
        else this.jar.set(pair.slice(0, at), value)
      }
    }

    async ask(path: Path, body: unknown): Promise<Answer> {
      const response = await this.send(path, body)
      expect(response.status, path).toBe(200)
      return (await response.json()) as Answer
    }

    /** What a page of the venue answers this browser: the venue, or where it is sent. */
    async opens(org: SeededOrg, at: 0 | 1 = 0): Promise<string> {
      asking.cookie = this.cookie
      try {
        return (await venuePageGuard(org.venues[at].id, 'tonight')).venue.id
      } catch (error) {
        const digest = (error as { digest?: unknown }).digest
        if (typeof digest !== 'string') throw error
        return digest.startsWith('NEXT_REDIRECT') ? (digest.split(';')[2] ?? '') : digest
      }
    }

    async access() {
      asking.cookie = this.cookie
      return getAccess()
    }
  }

  /** Somebody with an email and a password, holding a role at the first venue or everywhere. */
  async function withPassword(org: SeededOrg, role: 'manager' | 'owner') {
    const userId = `op-${crypto.randomUUID()}`
    accounts.push(userId)
    await owner.query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      userId,
      'A person',
      `${userId}@example.test`,
    ])
    await owner.query(
      `insert into restro.auth_member (id, organization_id, user_id, role)
       values ($1, $2, $3, 'member')`,
      [`mb-${crypto.randomUUID()}`, org.tenantId, userId],
    )
    const context = await auth.$context
    await context.internalAdapter.linkAccount({
      userId,
      providerId: 'credential',
      accountId: userId,
      password: await context.password.hash(PASSWORD),
    })
    const rows = roleRows(owner, org.tenantId)
    const staffMemberId =
      role === 'owner' ? await rows.holdEverywhere(userId, 'owner') : await rows.personOf(userId)
    if (role === 'manager') {
      await rows.holdAtVenue(staffMemberId, org.venues[0].id, managers.get(org.tenantId) ?? '')
    }
    const scope: SettingsScope = {
      pool: app,
      tenantId: org.tenantId,
      venueId: org.venues[0].id,
      userId,
      sessionId: `s-${userId}`,
      signedInAt: new Date(),
      operator: false,
    }
    return { userId, staffMemberId, scope }
  }
  const managers = new Map<string, string>()
  const givers = new Map<string, Awaited<ReturnType<typeof withPassword>>>()
  const giverOf = (org: SeededOrg) => {
    const giver = givers.get(org.tenantId)
    if (giver === undefined) throw new Error('no giver')
    return giver
  }

  async function signedInWithPassword(userId: string, browser = new Browser()): Promise<Browser> {
    const response = await browser.send('/sign-in/email', {
      email: `${userId}@example.test`,
      password: PASSWORD,
    })
    expect(response.status).toBe(200)
    return browser
  }

  /** A new waiter of the first venue with no account: an id. */
  async function waiter(org: SeededOrg = a, name = 'Ana'): Promise<string> {
    const rows = roleRows(owner, org.tenantId)
    const id = await rows.personOf(null, name)
    await rows.holdAtVenue(id, org.venues[0].id, org.venues[0].role)
    return id
  }
  async function codeFor(staffMemberId: string, org: SeededOrg = a, scope = giverOf(org).scope) {
    const made = await issuePhoneCode(scope, staffMemberId)
    if (!made.ok) throw new Error(`no code: ${made.error}`)
    secrets.push(made.code, made.code.replaceAll('-', ''))
    return made
  }

  /** Types a code and has the phone make its passkey: everything but sending it. */
  async function readyToSave(
    browser: Browser,
    phone: SoftwarePhone,
    code: string,
    lies: Lies = {},
  ) {
    const tried = await browser.ask('/phone/code', { code })
    expect(tried).toMatchObject({ ok: true })
    return { passkey: phone.create(tried.options, lies), tried }
  }
  /** A waiter with a phone that is signed in. */
  async function withPhone(org: SeededOrg = a, staffMemberId?: string) {
    const person = staffMemberId ?? (await waiter(org))
    const browser = new Browser()
    const phone = new SoftwarePhone()
    const { code } = await codeFor(person, org)
    const { passkey } = await readyToSave(browser, phone, code)
    expect(await browser.ask('/phone/save', { passkey })).toEqual({ ok: true, signedIn: true })
    secrets.push(passkey.id)
    const [row] = await phonesOf(person)
    if (row === undefined) throw new Error('no phone')
    return { person, browser, phone, phoneId: row.id, userId: row.user_id }
  }
  async function signIn(
    browser: Browser,
    phone: SoftwarePhone,
    lies: Lies = {},
    what: 'sign_in' | 'confirm' = 'sign_in',
  ): Promise<Answer> {
    const asked = await browser.ask('/passkey/options', { for: what })
    expect(asked).toMatchObject({ ok: true })
    return browser.ask('/passkey/verify', { passkey: phone.use(asked.options, lies) })
  }

  const phonesOf = async (staffMemberId: string) =>
    (
      await owner.query<{ id: string; live: boolean; user_id: string; passkey_id: string }>(
        `select p.id, p.revoked_at is null and k.revoked_at is null as live, k.user_id, p.passkey_id
           from restro.person_phones p join restro.auth_passkey k on k.id = p.passkey_id
          where p.staff_member_id = $1 order by p.created_at desc, p.id`,
        [staffMemberId],
      )
    ).rows
  const sessionsOf = async (userId: string) =>
    (
      await owner.query<{ id: string; made_by: string | null }>(
        'select id, made_by from restro.auth_session where user_id = $1 order by created_at',
        [userId],
      )
    ).rows

  beforeAll(async () => {
    useTestServerEnvironment()
    vi.stubGlobal('fetch', refusingFetch)
    owner = openOwnerPool()
    app = getPool()
    auth = createAuth({ scripts: true })
    a = await seedOrg(app, owner, 'PHONEA')
    b = await seedOrg(app, owner, 'PHONEB')
    for (const org of [a, b]) {
      await owner.query(
        `update restro.venues set settings = settings || '{"modules":{"ordering":true}}'::jsonb
          where tenant_id = $1`,
        [org.tenantId],
      )
      managers.set(
        org.tenantId,
        await roleRows(owner, org.tenantId).venueRole({
          venueId: org.venues[0].id,
          name: 'Phones’ manager',
          kind: undefined,
          permissions: ['settings.roles', 'tonight.view'],
        }),
      )
      givers.set(org.tenantId, await withPassword(org, 'owner'))
    }
  }, 120_000)

  beforeEach(() => {
    vi.unstubAllEnvs()
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    if (owner === undefined) return
    const orgs = [a, b].filter((org) => org !== undefined)
    const tenants = orgs.map((org) => org.tenantId)
    const { rows } = await owner.query<{ id: string }>(
      'select user_id as id from restro.staff_members where tenant_id = any($1) and user_id is not null',
      [tenants],
    )
    const ids = [...accounts, ...rows.map((row) => row.id)]
    await owner.query('delete from restro.person_phones where tenant_id = any($1)', [tenants])
    await owner.query('delete from restro.auth_session where user_id = any($1)', [ids])
    await owner.query('delete from restro.auth_account where user_id = any($1)', [ids])
    await removeOrgs(owner, orgs)
    await owner.query('delete from restro.auth_user where id = any($1)', [ids])
    await owner.end()
  }, 120_000)

  describe('setting one up', () => {
    it('a code, the phone’s own lock, and the person is signed in to their club', async () => {
      const person = await waiter(a, 'Мария')
      const { code } = await codeFor(person)
      const browser = new Browser()
      const phone = new SoftwarePhone()
      const { passkey, tried } = await readyToSave(browser, phone, code.toLowerCase())
      const club = (
        await owner.query('select name from restro.auth_organization where id = $1', [a.tenantId])
      ).rows[0].name
      expect(tried).toMatchObject({ name: 'Мария', club })
      expect(tried.options).toMatchObject({
        rp: { name: 'Restro', id: 'localhost' },
        user: { name: `Мария · ${club}`, displayName: `Мария · ${club}` },
        attestation: 'none',
        excludeCredentials: [],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'required',
          userVerification: 'required',
        },
      })
      expect(tried.options.pubKeyCredParams.map(({ alg }: { alg: number }) => alg)).toEqual([
        -7, -257,
      ])
      expect(await phonesOf(person)).toEqual([])

      expect(await browser.ask('/phone/save', { passkey })).toEqual({ ok: true, signedIn: true })
      const [phoneRow] = await phonesOf(person)
      expect(phoneRow).toMatchObject({ live: true })
      expect(await browser.opens(a)).toBe(a.venues[0].id)
      expect(await browser.access()).toMatchObject({
        user: { id: phoneRow?.user_id, name: 'Мария' },
        organization: { id: a.tenantId },
      })
      expect(await sessionsOf(phoneRow?.user_id ?? '')).toMatchObject([{ made_by: 'passkey' }])
      // The code is spent, and says so.
      expect(await new Browser().ask('/phone/code', { code })).toEqual({
        ok: false,
        error: 'code_expired',
      })
    })

    it('the same person’s second phone signs in to the same account, and says what it has', async () => {
      const first = await withPhone()
      const { code } = await codeFor(first.person)
      const again = await first.browser.ask('/phone/code', { code })
      expect(again.options.excludeCredentials).toMatchObject([{ id: first.phone.keys[0]?.id }])
      const second = await withPhone(a, first.person)
      expect(second.userId).toBe(first.userId)
      expect(await phonesOf(first.person)).toMatchObject([{ live: true }, { live: true }])
      expect(await first.browser.opens(a)).toBe(a.venues[0].id)
    })

    it('two people set up at once on the club’s one network', async () => {
      const wifi = network()
      const both = await Promise.all(
        ['Ana', 'Boris'].map(async (name) => {
          const person = await waiter(a, name)
          const { code } = await codeFor(person)
          const browser = new Browser(wifi)
          const { passkey } = await readyToSave(browser, new SoftwarePhone(), code)
          const saved = await browser.ask('/phone/save', { passkey })
          return { saved, name: (await browser.access())?.user.name }
        }),
      )
      expect(both).toEqual([
        { saved: { ok: true, signedIn: true }, name: 'Ana' },
        { saved: { ok: true, signedIn: true }, name: 'Boris' },
      ])
    })

    it('one code on two phones at once: one is saved and the other finds it used', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const browsers = [new Browser(), new Browser()]
      const ready = await Promise.all(
        browsers.map((browser) => readyToSave(browser, new SoftwarePhone(), code)),
      )
      const saved = await Promise.all(
        browsers.map((browser, i) => browser.ask('/phone/save', { passkey: ready[i]?.passkey })),
      )
      expect(saved.toSorted((x, y) => Number(y.ok) - Number(x.ok))).toEqual([
        { ok: true, signedIn: true },
        { ok: false, error: 'code_expired' },
      ])
      expect(await phonesOf(person)).toHaveLength(1)
      const opened: string[] = []
      for (const browser of browsers) opened.push(await browser.opens(a))
      expect(opened.toSorted()).toEqual(['/login', a.venues[0].id].toSorted())
    })

    it('a code replaced, taken back or run out meanwhile saves nothing', async () => {
      for (const meanwhile of ['replaced', 'taken back', 'run out'] as const) {
        const person = await waiter()
        const { code, codeId } = await codeFor(person)
        const browser = new Browser()
        const { passkey } = await readyToSave(browser, new SoftwarePhone(), code)
        if (meanwhile === 'replaced') await codeFor(person)
        else if (meanwhile === 'taken back') {
          expect(await cancelPhoneCode(giverOf(a).scope, codeId)).toMatchObject({ ok: true })
        } else {
          await owner.query(
            "update restro.person_phone_codes set expires_at = now() - interval '1 second' where id = $1",
            [codeId],
          )
        }
        expect(await browser.ask('/phone/save', { passkey }), meanwhile).toEqual({
          ok: false,
          error: 'code_expired',
        })
        expect(await new Browser().ask('/phone/code', { code }), meanwhile).toEqual({
          ok: false,
          error: 'code_expired',
        })
        expect(await phonesOf(person), meanwhile).toEqual([])
        expect(await browser.opens(a), meanwhile).toBe('/login')
      }
    })

    it('whoever gave the code may not any more, or the person was archived: nothing is saved', async () => {
      const giver = await withPassword(a, 'owner')
      for (const meanwhile of ['archived', 'giver'] as const) {
        const person = await waiter()
        const { code } = await codeFor(person, a, giver.scope)
        const browser = new Browser()
        const { passkey } = await readyToSave(browser, new SoftwarePhone(), code)
        if (meanwhile === 'archived') {
          await owner.query('update restro.staff_members set archived_at = now() where id = $1', [
            person,
          ])
        } else {
          await roleRows(owner, a.tenantId).leaveEverywhere(giver.userId)
        }
        expect(await browser.ask('/phone/save', { passkey }), meanwhile).toEqual({
          ok: false,
          error: 'code_expired',
        })
        // And the same code is no good to start with either.
        expect(await new Browser().ask('/phone/code', { code }), meanwhile).toMatchObject({
          ok: false,
        })
        expect(await phonesOf(person), meanwhile).toEqual([])
      }
    })

    it('whoever was signed in stays so until the phone is saved, and then is signed out', async () => {
      const other = giverOf(a)
      const browser = await signedInWithPassword(other.userId)
      const before = (await sessionsOf(other.userId)).length
      const person = await waiter(a, 'Ana')
      const { code } = await codeFor(person)
      const phone = new SoftwarePhone()
      const first = await readyToSave(browser, phone, code, { lockUsed: false })
      expect(await browser.ask('/phone/save', { passkey: first.passkey })).toMatchObject({
        ok: false,
      })
      expect((await browser.access())?.user.id).toBe(other.userId)
      // The code was not spent: the same one again, with the lock this time.
      const second = await readyToSave(browser, phone, code)
      expect(await browser.ask('/phone/save', { passkey: second.passkey })).toMatchObject({
        ok: true,
      })
      expect((await browser.access())?.user.name).toBe('Ana')
      expect(await sessionsOf(other.userId)).toHaveLength(before - 1)
    })

    it('a phone that is saved and can’t be signed in says so, and its passkey works', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const browser = new Browser()
      const phone = new SoftwarePhone()
      const { passkey } = await readyToSave(browser, phone, code)
      const { internalAdapter } = await auth.$context
      const create = vi
        .spyOn(internalAdapter, 'createSession')
        .mockRejectedValueOnce(new Error('connection lost'))
      try {
        expect(await browser.ask('/phone/save', { passkey })).toEqual({ ok: true, signedIn: false })
      } finally {
        create.mockRestore()
      }
      expect(await browser.opens(a)).toBe('/login')
      expect(await signIn(browser, phone)).toEqual({ ok: true })
      expect(await browser.opens(a)).toBe(a.venues[0].id)
    })
  })

  describe('a phone that lies', () => {
    it.each<[string, Lies]>([
      ['did not use its own lock', { lockUsed: false }],
      ['was touched by nobody', { touched: false }],
      ['answers for another address', { origin: 'https://restro.example' }],
      ['answers for the same name on another port', { origin: 'http://localhost:4000' }],
      ['answers from inside another site’s page', { crossOrigin: true }],
      ['made the passkey for another name', { rpId: 'restro.example' }],
      ['answers another question', { challenge: 'bm90IHRoZSBxdWVzdGlvbg' }],
      ['answers as if signing in', { type: 'webauthn.get' }],
      ['signs in a way we did not ask for', { algorithm: -8 }],
      ['adds a statement we did not ask for, a valid one', { statement: true }],
    ])('is not set up when it %s, and the code is still good', async (_what, lies) => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const browser = new Browser()
      const phone = new SoftwarePhone()
      const { passkey } = await readyToSave(browser, phone, code, lies)
      expect(await browser.ask('/phone/save', { passkey })).toEqual({
        ok: false,
        error: 'no_lock_or_unsupported',
      })
      expect(await phonesOf(person)).toEqual([])
      expect(await browser.opens(a)).toBe('/login')
      const honest = await readyToSave(browser, phone, code)
      expect(await browser.ask('/phone/save', { passkey: honest.passkey })).toMatchObject({
        ok: true,
      })
    })

    it('a passkey the maker may copy is taken, and is kept as one', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const browser = new Browser()
      const { passkey } = await readyToSave(browser, new SoftwarePhone(), code, { copied: true })
      expect(await browser.ask('/phone/save', { passkey })).toMatchObject({ ok: true })
      const [phone] = await phonesOf(person)
      const { rows } = await owner.query(
        'select copyable, copied, rp_id, transports from restro.auth_passkey where id = $1',
        [phone?.passkey_id],
      )
      expect(rows).toEqual([
        { copyable: true, copied: true, rp_id: 'localhost', transports: ['internal', 'hybrid'] },
      ])
    })

    it.each<[string, Lies]>([
      ['did not use its own lock', { lockUsed: false }],
      ['was touched by nobody', { touched: false }],
      ['answers for another address', { origin: 'https://restro.example' }],
      ['answers from inside another site’s page', { crossOrigin: true }],
      ['uses the passkey for another name', { rpId: 'restro.example' }],
      ['answers another question', { challenge: 'bm90IHRoZSBxdWVzdGlvbg' }],
      ['answers as if making a passkey', { type: 'webauthn.create' }],
      ['signs something else', { spoilSignature: true }],
      ['names no account', { userHandle: null }],
      ['names another account', { userHandle: 'c29tZWJvZHkgZWxzZQ' }],
    ])('is not signed in when it %s', async (_what, lies) => {
      const { phone } = await withPhone()
      const browser = new Browser()
      expect(await signIn(browser, phone, lies)).toEqual({ ok: false, error: 'phone_gone' })
      expect(await browser.opens(a)).toBe('/login')
    })

    it('one person’s passkey never answers under another’s name', async () => {
      const ana = await withPhone()
      const boris = await withPhone()
      const browser = new Browser()
      const lies = { id: ana.phone.keys[0]?.id ?? '', userHandle: ana.phone.keys[0]?.userHandle }
      expect(await signIn(browser, boris.phone, lies as Lies)).toEqual({
        ok: false,
        error: 'phone_gone',
      })
    })
  })

  describe('an answer is good once, for one question, in one browser', () => {
    it('the same answer again signs nobody in', async () => {
      const { phone } = await withPhone()
      const browser = new Browser()
      const asked = await browser.ask('/passkey/options', { for: 'sign_in' })
      const question = browser.cookie
      const passkey = phone.use(asked.options)
      expect(await browser.ask('/passkey/verify', { passkey })).toEqual({ ok: true })
      const thief = new Browser()
      for (const part of question.split('; ')) {
        const at = part.indexOf('=')
        thief.jar.set(part.slice(0, at), part.slice(at + 1))
      }
      expect(await thief.ask('/passkey/verify', { passkey })).toEqual({
        ok: false,
        error: 'failed',
      })
      expect(await thief.opens(a)).toBe('/login')
    })

    it('another browser can’t send it, nor anybody after five minutes', async () => {
      const { phone } = await withPhone()
      const browser = new Browser()
      const asked = await browser.ask('/passkey/options', { for: 'sign_in' })
      const passkey = phone.use(asked.options)
      const failed = { ok: false, error: 'failed' }
      expect(await new Browser().ask('/passkey/verify', { passkey })).toEqual(failed)
      await owner.query(
        "update restro.auth_verification set expires_at = now() where value like '%' || $1 || '%'",
        [asked.options.challenge],
      )
      expect(await browser.ask('/passkey/verify', { passkey })).toEqual(failed)
    })

    it('a browser’s word about its question is not taken: the cookie is signed', async () => {
      const { phone } = await withPhone()
      const browser = new Browser()
      const asked = await browser.ask('/passkey/options', { for: 'sign_in' })
      const [name] = [...browser.jar.keys()].filter((key) => key.includes('passkey_question'))
      const value = decodeURIComponent(browser.jar.get(name ?? '') ?? '')
      browser.jar.set(name ?? '', encodeURIComponent(value.replace(/\..*$/, '.forged')))
      expect(await browser.ask('/passkey/verify', { passkey: phone.use(asked.options) })).toEqual({
        ok: false,
        error: 'failed',
      })
    })

    it('a question for signing in saves no phone, and one for a phone signs nobody in', async () => {
      const { phone } = await withPhone()
      const person = await waiter()
      const { code } = await codeFor(person)
      const failed = { ok: false, error: 'failed' }

      const browser = new Browser()
      const asked = await browser.ask('/passkey/options', { for: 'sign_in' })
      const made = new SoftwarePhone().create({ ...asked.options, rp: { id: 'localhost' } })
      expect(await browser.ask('/phone/save', { passkey: made })).toEqual(failed)

      const tried = await browser.ask('/phone/code', { code })
      const used = phone.use({ ...tried.options, rpId: 'localhost' })
      expect(await browser.ask('/passkey/verify', { passkey: used })).toEqual(failed)
      expect(await phonesOf(person)).toEqual([])
    })

    it('a passkey that counts its uses is refused when the count goes back', async () => {
      const { phone } = await withPhone()
      const browser = new Browser()
      expect(await signIn(browser, phone, { counter: 7 })).toEqual({ ok: true })
      for (const counter of [7, 3, 0]) {
        expect(await signIn(new Browser(), phone, { counter }), `${counter}`).toEqual({
          ok: false,
          error: 'phone_gone',
        })
      }
      expect(await signIn(new Browser(), phone, { counter: 8 })).toEqual({ ok: true })
    })
  })

  describe('signing in', () => {
    it('names nobody and no passkey to whoever asks', async () => {
      const asked = await new Browser().ask('/passkey/options', { for: 'sign_in' })
      expect(Object.keys(asked).toSorted()).toEqual(['ok', 'options'])
      expect(asked.options).toMatchObject({ rpId: 'localhost', userVerification: 'required' })
      expect(asked.options.allowCredentials ?? []).toEqual([])
    })

    it('a whole shift and its guests on one network, three hundred a minute', async () => {
      const wifi = network()
      const statuses: number[] = []
      for (let i = 0; i < 301; i++) {
        statuses.push((await new Browser(wifi).send('/passkey/options', { for: 'sign_in' })).status)
      }
      expect(statuses.slice(0, 300).every((status) => status === 200)).toBe(true)
      expect(statuses[300]).toBe(429)
    }, 60_000)

    it('an ended passkey and one nobody has get one and the same answer', async () => {
      const ended = await withPhone()
      expect(await endOwnPhone(giverOf(a).scope, ended.phoneId)).toMatchObject({ ok: true })
      const stranger = new SoftwarePhone()
      stranger.create({ challenge: 'x', user: { id: 'c29tZWJvZHk' } })
      const answers = []
      for (const phone of [ended.phone, stranger]) {
        const browser = new Browser()
        const asked = await browser.ask('/passkey/options', { for: 'sign_in' })
        const response = await browser.send('/passkey/verify', {
          passkey: phone.use(asked.options),
        })
        answers.push({ status: response.status, body: await response.text() })
      }
      expect(answers[0]).toEqual(answers[1])
      expect(JSON.parse(answers[0]?.body ?? '')).toEqual({ ok: false, error: 'phone_gone' })
    })

    it('each club’s phone opens that club only, though it is the same person at both', async () => {
      const atA = await withPhone(a)
      const atB = await withPhone(b)
      expect(atA.userId).not.toBe(atB.userId)
      expect(await atA.browser.opens(a)).toBe(a.venues[0].id)
      expect(await atA.browser.opens(b)).not.toBe(b.venues[0].id)
      expect(await atB.browser.opens(a)).not.toBe(a.venues[0].id)
      // Even a sign-in whose row says it works in the other club.
      await owner.query(
        'update restro.auth_session set active_organization_id = $2 where user_id = $1',
        [atA.userId, b.tenantId],
      )
      expect(await atA.browser.opens(b)).not.toBe(b.venues[0].id)
      expect((await atA.browser.access())?.organization?.id).toBe(a.tenantId)
    })

    it('opens what the person’s roles open: one venue, and not the next', async () => {
      const { browser } = await withPhone()
      expect(await browser.opens(a, 0)).toBe(a.venues[0].id)
      expect(await browser.opens(a, 1)).not.toBe(a.venues[1].id)
    })

    it('has no password, and its made-up address is no way in', async () => {
      const { userId } = await withPhone()
      const { rows } = await owner.query<{ email: string }>(
        'select email from restro.auth_user where id = $1',
        [userId],
      )
      const email = rows[0]?.email ?? ''
      secrets.push(email)
      const response = await new Browser().send('/sign-in/email', { email, password: PASSWORD })
      expect(response.status).toBe(401)
    })
  })

  describe('showing it is still them', () => {
    it('gives a fresh sign-in in place of the old one', async () => {
      const { browser, phone, userId } = await withPhone()
      await owner.query(
        "update restro.auth_session set created_at = now() - interval '1 day' where user_id = $1",
        [userId],
      )
      const [old] = await sessionsOf(userId)
      const asked = await browser.ask('/passkey/options', { for: 'confirm' })
      expect(asked.options.allowCredentials).toMatchObject([{ id: phone.keys[0]?.id }])
      // A phone told which passkey to use may leave the account out.
      const passkey = phone.use(asked.options, { userHandle: null })
      expect(await browser.ask('/passkey/verify', { passkey })).toEqual({ ok: true })
      const now = await sessionsOf(userId)
      expect(now).toHaveLength(1)
      expect(now[0]?.id).not.toBe(old?.id)
      const signedInAt = (await browser.access())?.signedInAt.getTime() ?? 0
      expect(Date.now() - signedInAt).toBeLessThan(60_000)
    })

    it('somebody else’s passkey does not do, and neither does one without the phone’s lock', async () => {
      const ana = await withPhone()
      const boris = await withPhone()
      const gone = { ok: false, error: 'phone_gone' }
      expect(await signIn(ana.browser, boris.phone, {}, 'confirm')).toEqual(gone)
      expect(await signIn(ana.browser, ana.phone, { lockUsed: false }, 'confirm')).toEqual(gone)
      expect((await ana.browser.access())?.user.id).toBe(ana.userId)
    })

    it('is for the sign-in that was asked, and nobody signed out', async () => {
      const ana = await withPhone()
      const asked = await ana.browser.ask('/passkey/options', { for: 'confirm' })
      await owner.query('delete from restro.auth_session where user_id = $1', [ana.userId])
      const passkey = ana.phone.use(asked.options)
      expect(await ana.browser.ask('/passkey/verify', { passkey })).toEqual({
        ok: false,
        error: 'failed',
      })
      expect(await new Browser().ask('/passkey/options', { for: 'confirm' })).toEqual({
        ok: false,
        error: 'phone_gone',
      })
    })
  })

  /** Switches somebody's alerts on in a browser, as Tonight does; its push address. */
  async function alertsOn(userId: string, org: SeededOrg = a): Promise<string> {
    const alerts = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`
    secrets.push(alerts, endpointHashOf(alerts))
    await owner.query(
      `insert into restro.push_subscriptions
         (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, 'restro', 'system', 'test-seed')`,
      [org.tenantId, userId, endpointHashOf(alerts), alerts, `B${'p'.repeat(86)}`, 'a'.repeat(22)],
    )
    return alerts
  }
  const sentTo = async (alerts: string) =>
    (
      await owner.query<{ user_id: string }>(
        `select user_id from restro.push_subscriptions
          where endpoint_hash = $1 and revoked_at is null`,
        [endpointHashOf(alerts)],
      )
    ).rows.map(({ user_id }) => user_id)

  describe('alerts on the phone', () => {
    const mine = async (browser: Browser, alerts: string) =>
      (await browser.ask('/alerts/mine', { alerts })).mine

    it('end for whoever was signed in when somebody else sets the phone up', async () => {
      const before = giverOf(a)
      const browser = await signedInWithPassword(before.userId)
      const here = await alertsOn(before.userId)
      const elsewhere = await alertsOn(before.userId)
      expect(await mine(browser, here)).toBe(true)
      const phone = new SoftwarePhone()
      const { code } = await codeFor(await waiter())
      const lies = await readyToSave(browser, phone, code, { lockUsed: false })
      await browser.ask('/phone/save', { passkey: lies.passkey, alerts: here })
      expect(await sentTo(here)).toEqual([before.userId])
      const { passkey } = await readyToSave(browser, phone, code)
      expect(await browser.ask('/phone/save', { passkey, alerts: here })).toMatchObject({
        ok: true,
      })
      expect(await sentTo(here)).toEqual([])
      expect(await sentTo(elsewhere)).toEqual([before.userId])
      expect(await mine(browser, here)).toBe(false)
    })

    it('end when another person’s passkey signs in, and stay for the same person', async () => {
      const ana = await withPhone()
      const boris = await withPhone()
      const alerts = await alertsOn(ana.userId)
      const use = async (phone: SoftwarePhone, what: 'sign_in' | 'confirm') => {
        const asked = await ana.browser.ask('/passkey/options', { for: what })
        const passkey = phone.use(asked.options)
        return ana.browser.ask('/passkey/verify', { passkey, alerts })
      }
      for (const what of ['confirm', 'sign_in'] as const) {
        expect(await use(ana.phone, what)).toEqual({ ok: true })
        expect(await sentTo(alerts), what).toEqual([ana.userId])
      }
      expect(await use(boris.phone, 'confirm')).toMatchObject({ ok: false })
      expect(await sentTo(alerts)).toEqual([ana.userId])
      expect(await use(boris.phone, 'sign_in')).toEqual({ ok: true })
      expect(await sentTo(alerts)).toEqual([])
    })

    it('end, and the new person is in, also when the sign-in before can’t be deleted', async () => {
      const before = giverOf(a)
      const browser = await signedInWithPassword(before.userId)
      const phone = new SoftwarePhone()
      const { code } = await codeFor(await waiter())
      const { passkey } = await readyToSave(browser, phone, code)
      const other = await withPhone()
      const { internalAdapter } = await auth.$context
      const failing = vi.spyOn(internalAdapter, 'deleteSession')
      const undeletable = async (ask: (alerts: string) => Promise<unknown>, whose: string) => {
        const alerts = await alertsOn(whose)
        failing.mockRejectedValueOnce(new Error('connection lost'))
        const calls = failing.mock.calls.length
        const answer = await ask(alerts)
        expect(failing.mock.calls.length).toBe(calls + 1)
        expect(await sentTo(alerts)).toEqual([])
        expect(await browser.opens(a)).toBe(a.venues[0].id)
        return answer
      }
      try {
        expect(
          await undeletable(
            (alerts) => browser.ask('/phone/save', { passkey, alerts }),
            before.userId,
          ),
        ).toEqual({ ok: true, signedIn: true })
        const [saved] = (
          await owner.query<{ user_id: string }>(
            'select user_id from restro.auth_passkey where credential_id = $1',
            [phone.keys[0]?.id],
          )
        ).rows
        const asked = await browser.ask('/passkey/options', { for: 'sign_in' })
        const used = other.phone.use(asked.options)
        expect(
          await undeletable(
            (alerts) => browser.ask('/passkey/verify', { passkey: used, alerts }),
            saved?.user_id ?? '',
          ),
        ).toEqual({ ok: true })
      } finally {
        failing.mockRestore()
      }
    })

    it('end at both clubs of an account as it signs out, and only its own', async () => {
      const ana = await withPhone()
      const boris = await withPhone()
      const ofBoris = await alertsOn(boris.userId)
      const ofAna = await alertsOn(ana.userId)
      expect(await mine(ana.browser, ofBoris)).toBe(false)
      expect((await ana.browser.send('/sign-out', { alerts: ofBoris })).status).toBe(200)
      expect(await sentTo(ofBoris)).toEqual([boris.userId])
      expect(await signIn(ana.browser, ana.phone)).toEqual({ ok: true })
      expect((await ana.browser.send('/sign-out', { alerts: ofAna })).status).toBe(200)
      expect(await sentTo(ofAna)).toEqual([])
      expect(await ana.browser.opens(a)).toBe('/login')

      const both = giverOf(a)
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${crypto.randomUUID()}`, b.tenantId, both.userId],
      )
      const browser = await signedInWithPassword(both.userId)
      const there = await alertsOn(both.userId, b)
      expect((await browser.send('/sign-out', { alerts: there })).status).toBe(200)
      expect(await sentTo(there)).toEqual([])
    })

    it('keep nobody in or out: a sign-out with a wrong address, or none, is one', async () => {
      for (const body of [{}, { alerts: 7 }, { alerts: 'nowhere' }]) {
        const { browser } = await withPhone()
        expect((await browser.send('/sign-out', body)).status).toBe(200)
        expect(await browser.opens(a), JSON.stringify(body)).toBe('/login')
      }
    })

    it('are nobody’s to whoever is not signed in', async () => {
      const ana = await withPhone()
      expect(await mine(new Browser(), await alertsOn(ana.userId))).toBe(false)
    })
  })

  describe('somebody’s own passkeys', () => {
    const somebody = async (org: SeededOrg = a) => {
      const { userId } = await withPassword(org, 'manager')
      return { userId, browser: await signedInWithPassword(userId) }
    }
    const list = async (browser: Browser) => {
      const answer = await browser.ask('/passkey/mine', {})
      expect(answer).toMatchObject({ ok: true })
      return answer.passkeys ?? []
    }
    const add = async (browser: Browser, phone: SoftwarePhone, lies: Lies = {}) => {
      const asked = await browser.ask('/passkey/new', {})
      if (!asked.ok) return asked
      const passkey = phone.create(asked.options, lies)
      secrets.push(passkey.id)
      return browser.ask('/passkey/add', { passkey })
    }
    const grownOld = (userId: string) =>
      owner.query(
        "update restro.auth_session set created_at = now() - interval '20 minutes' where user_id = $1",
        [userId],
      )

    it('one is added after the password, signs its person in, and is in their list', async () => {
      const { userId, browser } = await somebody()
      expect(await browser.ask('/passkey/mine', {})).toEqual({
        ok: true,
        passkeys: [],
        mayAdd: true,
        onTablet: false,
        byCode: false,
      })
      const asked = await browser.ask('/passkey/new', {})
      expect(asked.options).toMatchObject({
        user: { name: `${userId}@example.test`, displayName: 'A person' },
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: [],
      })
      const phone = new SoftwarePhone()
      expect(await add(browser, phone)).toEqual({ ok: true })
      const [only, ...more] = await list(browser)
      expect(more).toEqual([])
      expect(Object.keys(only ?? {}).sort()).toEqual(['addedAt', 'device', 'id'])
      const elsewhere = new Browser()
      expect(await signIn(elsewhere, phone)).toEqual({ ok: true })
      expect((await elsewhere.access())?.user.id).toBe(userId)
      expect(await elsewhere.opens(a)).toBe(a.venues[0].id)
      // The device is told what it has, so that it makes no second one.
      const again = await browser.ask('/passkey/new', {})
      expect(again.options.excludeCredentials).toMatchObject([{ id: phone.keys[0]?.id }])
    })

    it.each<[string, Lies]>([
      ['without the device’s own lock', { lockUsed: false }],
      ['made for another site', { origin: 'https://evil.example' }],
      ['made under another name', { rpId: 'evil.example' }],
      ['with an answer to another question', { challenge: 'YW5vdGhlcg' }],
    ])('one %s is not added', async (_, lies) => {
      const { browser } = await somebody()
      expect(await add(browser, new SoftwarePhone(), lies)).toEqual({
        ok: false,
        error: 'no_lock_or_unsupported',
      })
      expect(await list(browser)).toEqual([])
    })

    it('a sign-in of twenty minutes ago adds none and removes none', async () => {
      const { userId, browser } = await somebody()
      await add(browser, new SoftwarePhone())
      const [only] = await list(browser)
      await grownOld(userId)
      const old = { ok: false, error: 'sign_in_again' }
      expect(await browser.ask('/passkey/new', {})).toEqual(old)
      expect(await browser.ask('/passkey/remove', { id: only?.id })).toEqual(old)
      expect(await list(browser)).toEqual([only])
    })

    it('what the device made is good once, and only for the sign-in that asked', async () => {
      const { browser } = await somebody()
      const other = await somebody()
      const phone = new SoftwarePhone()
      const asked = await browser.ask('/passkey/new', {})
      const passkey = phone.create(asked.options)
      const no = { ok: false, error: 'failed' }
      // The question itself carried over to somebody else's sign-in.
      const question = [...browser.jar].filter(([name]) => name.includes('passkey_question'))
      expect(question).toHaveLength(1)
      for (const [name, value] of question) other.browser.jar.set(name, value)
      expect(await other.browser.ask('/passkey/add', { passkey })).toEqual(no)
      expect(await list(other.browser)).toEqual([])
      expect(await browser.ask('/passkey/add', { passkey })).toEqual(no)

      const next = phone.create((await browser.ask('/passkey/new', {})).options)
      expect(await browser.ask('/passkey/add', { passkey: next })).toEqual({ ok: true })
      expect(await browser.ask('/passkey/add', { passkey: next })).toEqual(no)
      expect(await list(browser)).toHaveLength(1)
    })

    it('a question for adding one saves no phone and signs nobody in, nor the other way', async () => {
      const { browser } = await somebody()
      const phone = new SoftwarePhone()
      expect(await add(browser, phone)).toEqual({ ok: true })
      const no = { ok: false, error: 'failed' }
      const made = async () =>
        new SoftwarePhone().create((await browser.ask('/passkey/new', {})).options)
      expect(await browser.ask('/phone/save', { passkey: await made() })).toMatchObject({
        ok: false,
      })
      const { options } = await browser.ask('/passkey/new', {})
      expect(await browser.ask('/passkey/verify', { passkey: phone.use(options) })).toEqual(no)
      const { options: use } = await browser.ask('/passkey/options', { for: 'confirm' })
      const passkey = new SoftwarePhone().create({ ...use, user: { id: 'eA' } })
      expect(await browser.ask('/passkey/add', { passkey })).toEqual(no)
      expect(await list(browser)).toHaveLength(1)
    })

    it('a passkey that is there already is not added again, whoever’s it is', async () => {
      const first = await somebody()
      const second = await somebody()
      const phone = new SoftwarePhone()
      expect(await add(first.browser, phone)).toEqual({ ok: true })
      const asked = await second.browser.ask('/passkey/new', {})
      const copy = new SoftwarePhone()
      const passkey = copy.create(asked.options, { id: phone.keys[0]?.id })
      expect(await second.browser.ask('/passkey/add', { passkey })).toEqual({
        ok: false,
        error: 'already_here',
      })
      expect(await list(second.browser)).toEqual([])
      const as = new Browser()
      expect(await signIn(as, phone)).toEqual({ ok: true })
      expect((await as.access())?.user.id).toBe(first.userId)
      expect(await signIn(new Browser(), copy)).toMatchObject({ ok: false })
    })

    it('a removed one signs out wherever it was used, and only there', async () => {
      const { userId, browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      await add(browser, new SoftwarePhone())
      const elsewhere = new Browser()
      await signIn(elsewhere, phone)
      const id = (
        await owner.query<{ id: string }>(
          'select id from restro.auth_passkey where credential_id = $1',
          [phone.keys[0]?.id],
        )
      ).rows[0]?.id
      expect(await browser.ask('/passkey/remove', { id })).toEqual({ ok: true, signedOut: false })
      expect(await elsewhere.opens(a)).toBe('/login')
      expect(await signIn(new Browser(), phone)).toMatchObject({ ok: false, error: 'phone_gone' })
      expect(await browser.opens(a)).toBe(a.venues[0].id)
      expect(await list(browser)).toHaveLength(1)
      expect((await sessionsOf(userId)).map(({ made_by }) => made_by)).not.toContain('passkey')
      expect(await browser.ask('/passkey/remove', { id })).toEqual({
        ok: false,
        error: 'phone_gone',
      })
    })

    it('removing the one this sign-in was made with says so', async () => {
      const { browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      const elsewhere = new Browser()
      await signIn(elsewhere, phone)
      const [only] = await list(elsewhere)
      expect(await elsewhere.ask('/passkey/remove', { id: only?.id })).toEqual({
        ok: true,
        signedOut: true,
      })
      expect(await elsewhere.opens(a)).toBe('/login')
      expect(await browser.opens(a)).toBe(a.venues[0].id)
    })

    it('a removed one ends the alerts where its sign-ins ended, and not on this browser', async () => {
      const { userId, browser } = await somebody()
      const [phone, unused] = [new SoftwarePhone(), new SoftwarePhone()]
      await add(browser, unused)
      await add(browser, phone)
      await signIn(new Browser(), phone)
      const here = await alertsOn(userId)
      const there = await alertsOn(userId)
      const other = await alertsOn(giverOf(a).userId)
      // The newest is first in the list.
      const [used, spare] = await list(browser)
      expect(await browser.ask('/passkey/remove', { id: spare?.id, alerts: here })).toEqual({
        ok: true,
        signedOut: false,
      })
      expect(await sentTo(there), 'nobody was signed in with it').toEqual([userId])
      expect(await browser.ask('/passkey/remove', { id: used?.id, alerts: here })).toEqual({
        ok: true,
        signedOut: false,
      })
      expect(await sentTo(there)).toEqual([])
      expect(await sentTo(here)).toEqual([userId])
      expect(await sentTo(other)).toHaveLength(1)
    })

    it('removing the one this browser is signed in with ends its alerts too', async () => {
      const { userId, browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      const mine = new Browser()
      await signIn(mine, phone)
      const both = [await alertsOn(userId), await alertsOn(userId)]
      const [only] = await list(mine)
      expect(await mine.ask('/passkey/remove', { id: only?.id, alerts: both[0] })).toEqual({
        ok: true,
        signedOut: true,
      })
      for (const alerts of both) expect(await sentTo(alerts)).toEqual([])
    })

    it('a removed one ends the alerts elsewhere also when its sign-ins are gone already', async () => {
      const { userId, browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      await signIn(new Browser(), phone)
      // Run out and tidied away, or ended by the other browser a moment before.
      await owner.query(
        'delete from restro.auth_session where user_id = $1 and passkey_id is not null',
        [userId],
      )
      const there = await alertsOn(userId)
      const [only] = await list(browser)
      expect(await browser.ask('/passkey/remove', { id: only?.id })).toEqual({
        ok: true,
        signedOut: false,
      })
      expect(await sentTo(there)).toEqual([])
    })

    it('one whose alerts can’t be ended stays, and trying again ends both', async () => {
      const { userId, browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      const elsewhere = new Browser()
      await signIn(elsewhere, phone)
      const there = await alertsOn(userId)
      const [only] = await list(browser)
      const remove = () => browser.ask('/passkey/remove', { id: only?.id })
      const other = await owner.connect()
      try {
        await other.query('begin')
        await other.query(
          'select 1 from restro.push_subscriptions where endpoint_hash = $1 for update',
          [endpointHashOf(there)],
        )
        expect(await remove()).toEqual({ ok: false, error: 'failed' })
      } finally {
        await other.query('rollback')
        other.release()
      }
      expect(await list(browser)).toEqual([only])
      expect(await linesOf(userId)).toHaveLength(2)
      expect(await remove()).toEqual({ ok: true, signedOut: false })
      expect(await sentTo(there)).toEqual([])
      expect(await elsewhere.opens(a)).toBe('/login')
    })

    it('one is removed, with its alerts, though its sign-ins can’t be tidied away', async () => {
      const { userId, browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      const elsewhere = new Browser()
      await signIn(elsewhere, phone)
      const there = await alertsOn(userId)
      const [only] = await list(browser)
      tidying.fails = true
      try {
        expect(await browser.ask('/passkey/remove', { id: only?.id })).toEqual({
          ok: true,
          signedOut: false,
        })
      } finally {
        tidying.fails = false
      }
      expect(await sentTo(there)).toEqual([])
      expect(await elsewhere.opens(a)).toBe('/login')
    })

    /** The Log's lines about somebody's passkeys, in every organisation. */
    const linesOf = async (userId: string) =>
      (
        await owner.query<{
          venue_id: string | null
          step: string
          details: object
          actor: string
        }>(
          `select e.venue_id, e.to_state as step, e.details, e.actor
             from restro.log_entries e
             join restro.staff_members s on s.id = e.details ->> 'staffMemberId'
            where s.user_id = $1 and e.to_state ~ '^passkey_' order by e.seq`,
          [userId],
        )
      ).rows

    /** Somebody who works at both clubs. */
    const atBoth = async () => {
      const who = await somebody()
      await owner.query(
        `insert into restro.auth_member (id, organization_id, user_id, role)
         values ($1, $2, $3, 'member')`,
        [`mb-${crypto.randomUUID()}`, b.tenantId, who.userId],
      )
      await roleRows(owner, b.tenantId).holdEverywhere(who.userId, 'owner')
      return who
    }
    /** Keeps a club's rows locked while `work` runs, which may ask how many wait for them. */
    const whileBusy = async (
      org: SeededOrg,
      work: (waiting: () => Promise<number>) => Promise<void>,
    ) => {
      const other = await owner.connect()
      try {
        await other.query('begin')
        const { rows } = await other.query<{ pid: number }>('select pg_backend_pid() as pid')
        await other.query('select 1 from restro.venues where tenant_id = $1 for update', [
          org.tenantId,
        ])
        await work(async () => {
          const waiting = await owner.query<{ n: number }>(
            'select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
            [rows[0]?.pid],
          )
          return waiting.rows[0]?.n ?? 0
        })
      } finally {
        await other.query('rollback')
        other.release()
      }
    }

    it('adding and removing one is in the Log wherever the person works, without the key', async () => {
      const { userId, browser } = await atBoth()
      const { options } = await browser.ask('/passkey/new', {})
      const passkey = new SoftwarePhone().create(options)
      secrets.push(passkey.id)
      const made = await browser.send(
        '/passkey/add',
        { passkey },
        { 'user-agent': 'x (iPhone; y)' },
      )
      expect(await made.json()).toEqual({ ok: true })
      const [only] = await list(browser)
      await browser.ask('/passkey/remove', { id: only?.id })
      const lines = await linesOf(userId)
      const places = [null, a.venues[0].id, null, ...b.venues.map(({ id }) => id)]
      for (const step of ['passkey_added', 'passkey_removed']) {
        const these = lines.filter((line) => line.step === step)
        expect(these.map(({ venue_id }) => venue_id).toSorted(), step).toEqual(places.toSorted())
        for (const { details, actor } of these) {
          expect(details).toEqual({ staffMemberId: expect.any(String), device: 'iPhone' })
          expect(actor).toBe(`user:${userId}`)
        }
      }
    })

    it('none is added or removed unseen: without its line in the Log it stays as it was', async () => {
      const { userId, browser } = await somebody()
      await add(browser, new SoftwarePhone())
      const [only] = await list(browser)
      const { options } = await browser.ask('/passkey/new', {})
      const passkey = new SoftwarePhone().create(options)
      await whileBusy(a, async () => {
        const failed = { ok: false, error: 'failed' }
        expect(await browser.ask('/passkey/add', { passkey })).toEqual(failed)
        expect(await browser.ask('/passkey/remove', { id: only?.id })).toEqual(failed)
      })
      expect(await list(browser)).toEqual([only])
      expect((await linesOf(userId)).map(({ step }) => step)).toEqual([
        'passkey_added',
        'passkey_added',
      ])
    })

    it('at two clubs, one of them busy: no line in the Log of either, and it stays as it was', async () => {
      const { userId, browser } = await atBoth()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      await signIn(new Browser(), phone)
      const alerts = await alertsOn(userId)
      const [only] = await list(browser)
      const before = await linesOf(userId)
      // Each in turn, so that the other one always comes first once.
      for (const busy of [a, b]) {
        const { options } = await browser.ask('/passkey/new', {})
        const passkey = new SoftwarePhone().create(options)
        await whileBusy(busy, async () => {
          const failed = { ok: false, error: 'failed' }
          expect(await browser.ask('/passkey/add', { passkey })).toEqual(failed)
          expect(await browser.ask('/passkey/remove', { id: only?.id })).toEqual(failed)
        })
        expect(await linesOf(userId)).toEqual(before)
        expect(await list(browser)).toEqual([only])
        expect(await sentTo(alerts)).toEqual([userId])
      }
      expect(await browser.ask('/passkey/remove', { id: only?.id })).toMatchObject({ ok: true })
      expect(await linesOf(userId)).toHaveLength(before.length * 2)
      expect(await sentTo(alerts)).toEqual([])
    })

    it('after a passkey ends, no alert device made before that stays on, but this browser’s', async () => {
      const { userId, browser } = await atBoth()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      await signIn(new Browser(), phone)
      const [only] = await list(browser)
      // The clubs are taken in the order of their ids: the removal has the first and waits for the last.
      const [first, last] = a.tenantId < b.tenantId ? [a, b] : [b, a]
      const here = await alertsOn(userId, first)
      const made: string[] = []
      let removed: Promise<Answer> | undefined
      await whileBusy(last, async (waiting) => {
        removed = browser.ask('/passkey/remove', { id: only?.id, alerts: here })
        await vi.waitFor(async () => expect(await waiting()).toBe(1), { interval: 20 })
        made.push(await alertsOn(userId, first), await alertsOn(userId, last))
      })
      expect(await removed).toEqual({ ok: true, signedOut: false })
      for (const alerts of made) expect(await sentTo(alerts)).toEqual([])
      expect(await sentTo(here)).toEqual([userId])
    })

    it('one that waits for a busy club keeps no sign-in connection meanwhile', async () => {
      const { browser } = await somebody()
      await add(browser, new SoftwarePhone())
      const [only] = await list(browser)
      const { options } = await browser.ask('/passkey/new', {})
      const passkey = new SoftwarePhone().create(options)
      const signIns = (getAuthDb() as unknown as { $client: pg.Pool }).$client
      const asks = [
        () => browser.ask('/passkey/add', { passkey }),
        () => browser.ask('/passkey/remove', { id: only?.id }),
      ]
      for (const ask of asks) {
        await whileBusy(a, async (waiting) => {
          const answer = ask()
          await vi.waitFor(async () => expect(await waiting()).toBe(1), { interval: 20 })
          expect(signIns.totalCount - signIns.idleCount).toBe(0)
          await answer
        })
      }
    })

    it('one that signs somebody in for the first time as it is removed stays, and goes next time', async () => {
      const { userId, browser } = await somebody()
      const phone = new SoftwarePhone()
      await add(browser, phone)
      const there = await alertsOn(userId)
      const [only] = await list(browser)
      const remove = () => browser.ask('/passkey/remove', { id: only?.id })
      let first: Promise<Answer> | undefined
      await whileBusy(a, async (waiting) => {
        first = remove()
        await vi.waitFor(async () => expect(await waiting()).toBe(1), { interval: 20 })
        expect(await signIn(new Browser(), phone)).toEqual({ ok: true })
      })
      expect(await first).toEqual({ ok: false, error: 'failed' })
      expect(await list(browser)).toEqual([only])
      expect(await remove()).toEqual({ ok: true, signedOut: false })
      expect(await sentTo(there)).toEqual([])
    })

    it('one made too slowly for the sign-in asks for it again, and is not added', async () => {
      const { userId, browser } = await somebody()
      const { options } = await browser.ask('/passkey/new', {})
      const passkey = new SoftwarePhone().create(options)
      await grownOld(userId)
      expect(await browser.ask('/passkey/add', { passkey })).toEqual({
        ok: false,
        error: 'sign_in_again',
      })
      expect(await list(browser)).toEqual([])
    })

    /** What was queued for Restro’s team since there were `from` jobs. */
    const teamNews = (from: number) =>
      seen.jobs
        .slice(from)
        .filter(({ name }) => name === 'team-passkey')
        .map(({ data }) => data)

    it('a club’s person adds and removes one, and Restro’s team hears nothing', async () => {
      const { browser } = await somebody()
      const told = seen.jobs.length
      expect(await add(browser, new SoftwarePhone())).toEqual({ ok: true })
      const [only] = await list(browser)
      expect(await browser.ask('/passkey/remove', { id: only?.id })).toMatchObject({ ok: true })
      expect(teamNews(told)).toEqual([])
    })

    it('Restro’s team signs in with one, for 12 hours, and as nobody once its grant ends', async () => {
      const { userId } = await withPassword(b, 'manager')
      const granted = new Date(Date.now() - 48 * 3_600_000)
      await owner.query(
        "insert into restro.operators (user_id, granted_by, granted_at) values ($1, 'test', $2)",
        [userId, granted],
      )
      try {
        const phone = new SoftwarePhone()
        const before = seen.infos.length
        const told = seen.jobs.length
        expect(await add(await signedInWithPassword(userId), phone)).toEqual({ ok: true })
        expect(teamNews(told)).toEqual([
          { userId, step: 'added', device: null, at: expect.any(String) },
        ])
        expect(seen.infos.slice(before)).toEqual([
          { event: 'team_passkey_added', account: userId, device: 'unknown' },
        ])
        const browser = new Browser()
        const entered = async () => {
          expect(await signIn(browser, phone)).toEqual({ ok: true })
          asking.cookie = browser.cookie
          const answer = await enterOrganization(a.tenantId)
          return answer.ok
        }
        expect(await entered()).toBe(true)
        expect((await browser.access())?.restroTeam).toBe(true)
        expect(await browser.opens(a)).toBe(a.venues[0].id)
        const began = (ago: number) =>
          owner.query('update restro.auth_session set created_at = $2 where user_id = $1', [
            userId,
            new Date(Date.now() - ago),
          ])
        await began(12 * 3_600_000 - 60_000)
        expect(await browser.opens(a)).toBe(a.venues[0].id)
        await began(12 * 3_600_000)
        expect(await browser.opens(a)).toBe('/login')
        expect(await entered()).toBe(true)

        const [only] = await list(browser)
        const elsewhere = new Browser()
        await signIn(elsewhere, phone)
        await owner.query('update restro.operators set revoked_at = now() where user_id = $1', [
          userId,
        ])
        for (const left of [browser, elsewhere]) {
          expect(await left.opens(a)).not.toBe(a.venues[0].id)
          expect((await left.access())?.restroTeam ?? false).toBe(false)
        }
        expect(await entered()).toBe(false)
        expect(await browser.ask('/passkey/remove', { id: only?.id })).toMatchObject({ ok: true })
      } finally {
        await owner.query('delete from restro.operators where user_id = $1', [userId])
      }
    })

    it('removing one of Restro’s team leaves a line in the server’s log, with no name', async () => {
      const { userId, browser } = await somebody()
      await add(browser, new SoftwarePhone())
      await owner.query("insert into restro.operators (user_id, granted_by) values ($1, 'test')", [
        userId,
      ])
      try {
        const [only] = await list(browser)
        const before = seen.infos.length
        const told = seen.jobs.length
        await browser.ask('/passkey/remove', { id: only?.id })
        expect(teamNews(told)).toEqual([
          { userId, step: 'removed', device: null, at: expect.any(String) },
        ])
        expect(seen.infos.slice(before)).toEqual([
          { event: 'team_passkey_removed', account: userId, device: 'unknown' },
        ])
      } finally {
        await owner.query('delete from restro.operators where user_id = $1', [userId])
      }
    })

    it('nobody removes another person’s, and gets the answer for one that is gone', async () => {
      const theirs = await somebody()
      await add(theirs.browser, new SoftwarePhone())
      const [only] = await list(theirs.browser)
      const ana = await withPhone()
      const [phone] = await phonesOf(ana.person)
      const gone = { ok: false, error: 'phone_gone' }
      const others = [(await somebody()).browser, (await somebody(b)).browser, ana.browser]
      for (const browser of others) {
        expect(await browser.ask('/passkey/remove', { id: only?.id })).toEqual(gone)
      }
      expect(await theirs.browser.ask('/passkey/remove', { id: phone?.passkey_id })).toEqual(gone)
      expect(await list(theirs.browser)).toEqual([only])
      expect(await phonesOf(ana.person)).toMatchObject([{ live: true }])
    })

    it('somebody on a phone set up with a code adds none, and removes their own', async () => {
      const ana = await withPhone()
      const second = await withPhone(a, ana.person)
      expect(await ana.browser.ask('/passkey/new', {})).toEqual({ ok: false, error: 'unsupported' })
      const answer = await ana.browser.ask('/passkey/mine', {})
      expect(answer).toMatchObject({ ok: true, mayAdd: false, byCode: true })
      expect(answer.passkeys).toHaveLength(2)
      const passkeyOf = async (phoneId: string) =>
        (await phonesOf(ana.person)).find(({ id }) => id === phoneId)?.passkey_id
      expect(
        await ana.browser.ask('/passkey/remove', { id: await passkeyOf(second.phoneId) }),
      ).toEqual({ ok: true, signedOut: false })
      expect(await second.browser.opens(a)).toBe('/login')
      expect(await ana.browser.opens(a)).toBe(a.venues[0].id)
      expect(
        await ana.browser.ask('/passkey/remove', { id: await passkeyOf(ana.phoneId) }),
      ).toEqual({ ok: true, signedOut: true })
      expect(await ana.browser.opens(a)).toBe('/login')
      expect((await phonesOf(ana.person)).map(({ live }) => live)).toEqual([false, false])
    })
  })

  describe('an ended phone', () => {
    it('is out at its next request, wherever its passkey was used, and the other phone is not', async () => {
      const first = await withPhone()
      const second = await withPhone(a, first.person)
      const copy = new Browser()
      expect(await signIn(copy, first.phone)).toEqual({ ok: true })
      // Ended in the database alone: what the next request finds, before anything is tidied up.
      await owner.query(
        `update restro.auth_passkey set revoked_at = now()
          where id = (select passkey_id from restro.person_phones where id = $1)`,
        [first.phoneId],
      )
      expect(await copy.opens(a)).toBe('/login')
      expect(await first.browser.opens(a)).toBe('/login')
      expect(await second.browser.opens(a)).toBe(a.venues[0].id)
    })

    it('Better Auth’s own answer about it is nobody', async () => {
      const { browser, phoneId, userId } = await withPhone()
      const read = async () => {
        const response = await auth.handler(
          new Request(`${SITE}/api/auth/get-session`, { headers: { cookie: browser.cookie } }),
        )
        return response.json()
      }
      expect(await read()).toMatchObject({ user: { id: userId } })
      await owner.query(
        `update restro.auth_passkey set revoked_at = now()
          where id = (select passkey_id from restro.person_phones where id = $1)`,
        [phoneId],
      )
      expect(await read()).toBeNull()
      expect(await sessionsOf(userId)).toEqual([])
    })

    it('ending it deletes its sign-ins, and only its own', async () => {
      const first = await withPhone()
      const second = await withPhone(a, first.person)
      expect(await sessionsOf(first.userId)).toHaveLength(2)
      expect(await endOwnPhone(giverOf(a).scope, first.phoneId)).toMatchObject({ ok: true })
      expect(await sessionsOf(first.userId)).toHaveLength(1)
      expect(await first.browser.opens(a)).toBe('/login')
      expect(await second.browser.opens(a)).toBe(a.venues[0].id)
    })

    it('goes with the person: removed by the owner, they are out on both phones', async () => {
      const first = await withPhone()
      const second = await withPhone(a, first.person)
      expect(
        await runSettingsCommand(giverOf(a).scope, {
          type: 'staff.archive',
          staffMemberId: first.person,
        }),
      ).toMatchObject({ ok: true })
      expect(await first.browser.opens(a)).toBe('/login')
      expect(await second.browser.opens(a)).toBe('/login')
      for (const { phone } of [first, second]) {
        expect(await signIn(new Browser(), phone)).toEqual({ ok: false, error: 'phone_gone' })
      }
    })

    it('takes a phone added from it along, and its sign-ins', async () => {
      const person = await waiter()
      const managing = managers.get(a.tenantId) ?? ''
      await roleRows(owner, a.tenantId).holdAtVenue(person, a.venues[0].id, managing)
      const first = await withPhone(a, person)
      const session = (await first.browser.access())?.sessionId ?? ''
      const { scope } = giverOf(a)
      const own = { ...scope, userId: first.userId, sessionId: session }
      const { code } = await codeFor(person, a, own)
      const next = new Browser()
      const { passkey } = await readyToSave(next, new SoftwarePhone(), code)
      expect(await next.ask('/phone/save', { passkey })).toMatchObject({ ok: true })
      expect(await next.opens(a)).toBe(a.venues[0].id)
      expect(await endOwnPhone(scope, first.phoneId)).toMatchObject({ ok: true })
      expect(await next.opens(a)).toBe('/login')
      expect(await sessionsOf(first.userId)).toEqual([])
    })

    it('a sign-in of such an account with no passkey is none', async () => {
      const { userId } = await withPhone()
      const { internalAdapter } = await auth.$context
      const session = await internalAdapter.createSession(
        userId,
        false,
        { madeBy: 'password' },
        true,
      )
      const { rows } = await owner.query('select id from restro.auth_session where id = $1', [
        session.id,
      ])
      expect(rows).toHaveLength(1)
      const { accountOf } = await import('../staff/leaving')
      const { keyHolds } = await import('../staff/own-phones')
      expect(keyHolds(await accountOf(userId, session.id))).toBe(false)
    })

    it('asks the database nothing more on a request than a password’s sign-in does', async () => {
      const count = async (browser: Browser): Promise<string[]> => {
        const texts: string[] = []
        const real = pg.Client.prototype.query
        const query = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
          this: pg.Client,
          ...args: unknown[]
        ) {
          const [first] = args
          texts.push(typeof first === 'string' ? first : String((first as { text: string }).text))
          return Reflect.apply(real, this, args)
        } as never)
        try {
          expect(await browser.access()).not.toBeNull()
        } finally {
          query.mockRestore()
        }
        return texts
      }
      const { browser } = await withPhone()
      const withPasskey = await count(browser)
      const withAPassword = await count(await signedInWithPassword(giverOf(a).userId))
      expect(withPasskey).toHaveLength(withAPassword.length)
    })
  })

  describe('who may ask at all', () => {
    it.each([...PATHS, '/alerts/mine'] as const)(
      '%s: not another site, and not a plain form',
      async (path) => {
        const body = ANY_BODY[path]
        const others: Record<string, string>[] = [
          { 'sec-fetch-site': 'cross-site' },
          { 'sec-fetch-site': 'same-site' },
          { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
          { origin: 'null', 'sec-fetch-site': 'same-origin' },
        ]
        for (const over of others) {
          const response = await new Browser().send(path, body, over)
          expect(response.status, JSON.stringify(over)).toBe(403)
          expect(response.headers.getSetCookie()).toEqual([])
        }
        const form = await new Browser().send(path, 'code=ABC', {
          'content-type': 'application/x-www-form-urlencoded',
        })
        expect(form.status).toBe(415)
      },
    )

    it.each(PATHS)('%s: a stranger with nothing gets nothing', async (path) => {
      const browser = new Browser()
      const answer = await browser.ask(path, ANY_BODY[path])
      if (path === '/passkey/options') expect(Object.keys(answer)).toEqual(['ok', 'options'])
      else {
        expect(answer).toEqual({
          ok: false,
          error: path === '/phone/code' ? 'code_wrong' : 'failed',
        })
      }
      expect(await browser.opens(a)).toBe('/login')
    })

    it.each([...PATHS, '/alerts/mine'] as const)(
      '%s: refuses a body that is not what it takes',
      async (path) => {
        const nothing = Object.keys(ANY_BODY[path]).length === 0
        const bad = [
          '{not json',
          nothing ? { userId: 'x' } : {},
          { passkey: 'x', code: 7, for: 'all' },
        ]
        for (const body of bad) {
          expect((await new Browser().send(path, body)).status).toBe(400)
        }
      },
    )

    it('not a shared tablet: a code typed there is still good on the phone', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const tablet = await signedInWithPassword(giverOf(a).userId)
      const sessionId = (await tablet.access())?.sessionId ?? ''
      await roleRows(owner, a.tenantId).tablet(a.venues[0].id, sessionId)
      for (const path of PATHS) {
        const body = path === '/phone/code' ? { code } : ANY_BODY[path]
        expect(await tablet.ask(path, body), path).toEqual({ ok: false, error: 'unsupported' })
      }
      await readyToSave(new Browser(), new SoftwarePhone(), code)
    })

    it('no passkey is made on a paired tablet, whoever signs in on it, until it is removed', async () => {
      const made = await addDevice(giverOf(a).scope, 'Bar tablet')
      if (!made.ok) throw new Error(made.error)
      secrets.push(made.code, made.code.replaceAll('-', ''))
      const tablet = new Browser()
      expect(await (await tablet.send('/device/pair', { code: made.code })).json()).toEqual({
        ok: true,
      })
      const device = await owner.query<{ account_user_id: string }>(
        'select account_user_id from restro.shared_devices where id = $1',
        [made.deviceId],
      )
      accounts.push(device.rows[0]?.account_user_id ?? '')
      // Somebody of this club, and somebody the tablet's own club doesn't know.
      const no = { ok: false, error: 'unsupported' }
      for (const org of [a, b]) {
        const { userId } = await withPassword(org, 'manager')
        await signedInWithPassword(userId, tablet)
        expect(await tablet.opens(org)).toBe(org.venues[0].id)
        expect(await tablet.ask('/passkey/new', {})).toEqual(no)
        expect(await tablet.ask('/passkey/mine', {})).toMatchObject({
          ok: true,
          mayAdd: false,
          onTablet: true,
        })
      }
      const person = await waiter()
      const { code } = await codeFor(person)
      expect(await tablet.ask('/phone/code', { code })).toEqual(no)

      // A question asked before the browser was paired is no way round it.
      const key = [...tablet.jar].filter(([name]) => name.includes('device_key'))
      expect(key).toHaveLength(1)
      const phone = new Browser()
      const ready = await readyToSave(phone, new SoftwarePhone(), code)
      const { userId } = await withPassword(a, 'manager')
      const own = await signedInWithPassword(userId)
      const asked = await own.ask('/passkey/new', {})
      for (const [name, value] of key) {
        phone.jar.set(name, value)
        own.jar.set(name, value)
      }
      expect(await phone.ask('/phone/save', { passkey: ready.passkey })).toEqual(no)
      const passkey = new SoftwarePhone().create(asked.options)
      expect(await own.ask('/passkey/add', { passkey })).toEqual(no)
      expect(await phonesOf(person)).toEqual([])

      await owner.query('update restro.shared_devices set revoked_at = now() where id = $1', [
        made.deviceId,
      ])
      expect(await own.ask('/passkey/new', {})).toMatchObject({ ok: true })
      expect(await own.ask('/passkey/mine', {})).toMatchObject({ mayAdd: true, onTablet: false })
      await readyToSave(phone, new SoftwarePhone(), code)
    })

    it('not a tablet known only by the organisation its sign-in is in', async () => {
      // Somebody of Restro's team, no member here: only the organisation they entered says it.
      const { userId } = await withPassword(b, 'manager')
      const browser = await signedInWithPassword(userId)
      const [session] = await sessionsOf(userId)
      await owner.query(
        'update restro.auth_session set active_organization_id = $2 where id = $1',
        [session?.id, a.tenantId],
      )
      const asked = { for: 'sign_in' }
      expect(await browser.ask('/passkey/options', asked)).toMatchObject({ ok: true })
      await roleRows(owner, a.tenantId).tablet(a.venues[0].id, session?.id ?? '')
      expect(await browser.ask('/passkey/options', asked)).toEqual({
        ok: false,
        error: 'unsupported',
      })
    })

    it('nobody, where money is real and the passkeys’ name was not chosen', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      vi.stubEnv('PAYMENTS_ENV', 'production')
      vi.stubEnv('PASSKEY_RP_ID', '')
      for (const path of PATHS) {
        const body = path === '/phone/code' ? { code } : ANY_BODY[path]
        // What somebody has can still be seen and ended; a stranger has nothing there.
        const own = path === '/passkey/mine' || path === '/passkey/remove'
        expect(await new Browser().ask(path, body), path).toEqual({
          ok: false,
          error: own ? 'failed' : 'unsupported',
        })
      }
      const { userId } = await withPassword(a, 'manager')
      const browser = await signedInWithPassword(userId)
      expect(await browser.ask('/passkey/mine', {})).toMatchObject({ ok: true, mayAdd: false })
    })
  })

  describe('guessing a code', () => {
    it('five wrong tries lock it, whoever made them', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const wrong = `${code.slice(0, 4)}${code.slice(4).replaceAll(/[0-9A-Z]/g, '0')}`
      const answers = []
      for (let i = 0; i < 5; i++) {
        answers.push((await new Browser().ask('/phone/code', { code: wrong })).error)
      }
      expect(answers).toEqual([...Array(4).fill('code_wrong'), 'code_locked'])
      expect(await new Browser().ask('/phone/code', { code })).toEqual({
        ok: false,
        error: 'code_locked',
      })
    })

    it('a closed network gets nothing for the right code either', async () => {
      const wifi = network()
      const person = await waiter()
      const { code } = await codeFor(person)
      for (let i = 0; i < 10; i++) phoneBadCodes.recordWrong(wifi)
      expect(await new Browser(wifi).ask('/phone/code', { code })).toEqual({
        ok: false,
        error: 'too_many',
      })
      await readyToSave(new Browser(), new SoftwarePhone(), code)
    })

    it('a code that ended counts as a wrong one for its network', async () => {
      const wifi = network()
      const person = await waiter()
      const { code } = await codeFor(person)
      await codeFor(person)
      for (let i = 0; i < 8; i++) phoneBadCodes.recordWrong(wifi)
      const errors = []
      for (let i = 0; i < 2; i++) {
        errors.push((await new Browser(wifi).ask('/phone/code', { code })).error)
      }
      expect(errors).toEqual(['code_expired', 'too_many'])
    })

    it('ten wrong codes close a network for a while, the right one included', async () => {
      const wifi = network()
      const person = await waiter()
      const { code } = await codeFor(person)
      const errors = []
      for (let i = 0; i < 10; i++) {
        errors.push((await new Browser(wifi).ask('/phone/code', { code: 'not a code' })).error)
      }
      expect(errors).toEqual([...Array(9).fill('code_wrong'), 'too_many'])
      expect(seen.warnings).toContainEqual({ event: 'phone_code_network_blocked' })
      // Better Auth's own ten a minute for this address answer 429 before ours is asked.
      expect((await new Browser(wifi).send('/phone/code', { code })).status).toBe(429)
      await readyToSave(new Browser(), new SoftwarePhone(), code)
    })

    it('a code that ran out says so', async () => {
      const person = await waiter()
      const { code, codeId } = await codeFor(person)
      await owner.query(
        "update restro.person_phone_codes set expires_at = now() - interval '1 second' where id = $1",
        [codeId],
      )
      expect(await new Browser().ask('/phone/code', { code })).toEqual({
        ok: false,
        error: 'code_expired',
      })
    })

    it('is known for an hour after its ten minutes, and one that never was is wrong', async () => {
      const person = await waiter()
      const { code } = await codeFor(person)
      const { rows } = await owner.query<{ minutes: number }>(
        `select round(extract(epoch from expires_at - now()) / 60)::int as minutes
           from restro.auth_verification where identifier = $1 and value = $2`,
        [`phone-code:${code.slice(0, 3)}`, `${a.tenantId} ${a.venues[0].id}`],
      )
      expect(rows).toEqual([{ minutes: 70 }])
      const never = `${code.slice(0, 4)}000-000`
      expect(await new Browser().ask('/phone/code', { code: never })).toEqual({
        ok: false,
        error: 'code_wrong',
      })
    })

    it('a new code never takes another’s place, not even at the same venue', async () => {
      const prefix = `clash-${crypto.randomUUID()}:`
      const place = { tenantId: a.tenantId, venueId: a.venues[0].id }
      // Every code there can be is taken, by codes of this very venue.
      await owner.query(
        `insert into restro.auth_verification (id, identifier, value, expires_at)
         select $1 || x || y || z, $1 || x || y || z, $2, now() + interval '1 hour'
           from unnest(string_to_array($3, null)) x, unnest(string_to_array($3, null)) y,
                unnest(string_to_array($3, null)) z`,
        [prefix, `${place.tenantId} ${place.venueId}`, '0123456789ABCDEFGHJKMNPQRSTVWXYZ'],
      )
      const count = async () =>
        (
          await owner.query(
            'select count(*)::int as n from restro.auth_verification where starts_with(identifier, $1)',
            [prefix],
          )
        ).rows[0].n
      try {
        expect(await count()).toBe(32_768)
        const save = vi.fn()
        expect((await codePointers(prefix).issue(place, 60, save)).result).toMatchObject({
          ok: false,
        })
        expect(save).not.toHaveBeenCalled()
        expect(await count()).toBe(32_768)
      } finally {
        await owner.query(
          'delete from restro.auth_verification where starts_with(identifier, $1)',
          [prefix],
        )
      }
    }, 30_000)

    it('a code for a manager here opens nothing at another club', async () => {
      // A person who signs in with an email gets no code at all: theirs may open other clubs.
      const manager = await withPassword(a, 'manager')
      expect(await issuePhoneCode(giverOf(a).scope, manager.staffMemberId)).toEqual({
        ok: false,
        error: 'has_own_account',
      })
      // And nobody makes one for a person of another organisation.
      const person = await waiter(b)
      expect(await issuePhoneCode(giverOf(a).scope, person)).toMatchObject({ ok: false })
    })
  })

  it('nothing logged has a code, a passkey or an address', () => {
    const logged = JSON.stringify([seen.errors, seen.warnings, seen.infos])
    expect(secrets.length).toBeGreaterThan(20)
    for (const secret of secrets) expect(logged).not.toContain(secret)
  })
})
