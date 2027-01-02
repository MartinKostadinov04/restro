// Pairing a bar tablet with a one-time code (D153, #311) on a real Postgres, as the restro_app
// role: the code's helpers, then the four commands. A right code pairs the device to the tablet's
// own account and session once; a wrong one counts, and the fifth locks the code; an expired, used,
// locked or cancelled code is marked and refused; a code of venue A finds nothing at venue B or in
// another organisation; venue B's owner can't remove A's device; a removed device's account holds
// nothing. Nothing the Log keeps holds the code, its hash or the device key's. Skipped without a
// database.
import { randomUUID } from 'node:crypto'

import { withTenant } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { hasDatabase, testSlug } from '../apply/test-database'
import { prepareVenue } from '../testing/prepare-venue'
import { openServiceWorld, type ServiceWorld } from '../testing/service-world'
import type { ServiceActor, ServiceContext } from './context'
import {
  DEVICE_ACCOUNT_EMAIL_DOMAIN,
  DEVICE_ACCOUNT_NAME,
  DEVICE_CODE_ALPHABET,
  DEVICE_CODE_LENGTH,
  DEVICE_CODE_LIVE_MAX,
  DEVICE_CODE_MAX_WRONG_TRIES,
  DEVICE_CODE_VALID_SECONDS,
  deviceCodeHash,
  deviceCodeSelector,
  deviceKeyHash,
  formatDeviceCode,
  generateDeviceCode,
  isDeviceAccountEmail,
  normalizeDeviceCode,
} from './device-pairing'
import { resolveGrants } from './grants'
import { applyService, SERVICE_COMMANDS, type ServiceCommand } from './index'
import { readLog } from './night-read'

const KEY = 'a-test-device-code-key-of-32-characters-or-more'

describe('the pairing code', () => {
  it('is nine characters of Crockford base32, shown in three groups', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateDeviceCode()
      expect(code).toHaveLength(DEVICE_CODE_LENGTH)
      for (const char of code) expect(DEVICE_CODE_ALPHABET).toContain(char)
    }
    expect(formatDeviceCode('ABCDEFGHJ')).toBe('ABC-DEF-GHJ')
    expect(deviceCodeSelector('ABCDEFGHJ')).toBe('ABC')
  })

  it('reads a code as typed: any case, spaces and dashes, O as 0 and I or L as 1', () => {
    expect(normalizeDeviceCode('abc-def-ghj')).toBe('ABCDEFGHJ')
    expect(normalizeDeviceCode(' ab cde fgh j ')).toBe('ABCDEFGHJ')
    expect(normalizeDeviceCode('O1L-I23-456')).toBe('011123456')
    expect(normalizeDeviceCode('ABCDEFGHU')).toBeNull()
    expect(normalizeDeviceCode('ABCDEFGH')).toBeNull()
    expect(normalizeDeviceCode('ABCDEFGHJK')).toBeNull()
    expect(normalizeDeviceCode(`${'-'.repeat(40)}ABCDEFGHJ`)).toBeNull()
  })

  it('is kept as a keyed hash only, and the device key as its SHA-256', () => {
    const hash = deviceCodeHash(KEY, 'ABCDEFGHJ')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toBe(deviceCodeHash(`${KEY}!`, 'ABCDEFGHJ'))
    expect(() => deviceCodeHash('short', 'ABCDEFGHJ')).toThrow()
    expect(deviceKeyHash('k')).toMatch(/^[0-9a-f]{64}$/)
  })

  it("marks a device's account on the account itself: its email domain, and a name of no venue", () => {
    expect(isDeviceAccountEmail(`device-1a2b@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`)).toBe(true)
    expect(isDeviceAccountEmail(`DEVICE-1A2B@${DEVICE_ACCOUNT_EMAIL_DOMAIN.toUpperCase()}`)).toBe(
      true,
    )
    expect(isDeviceAccountEmail('ana@example.test')).toBe(false)
    expect(isDeviceAccountEmail(`ana@not${DEVICE_ACCOUNT_EMAIL_DOMAIN}`)).toBe(false)
    expect(DEVICE_ACCOUNT_NAME).toBe('Restro device')
  })

  it("lasts five minutes, Square's figure, and allows five wrong tries", () => {
    expect(DEVICE_CODE_VALID_SECONDS).toBe(300)
    expect(DEVICE_CODE_MAX_WRONG_TRIES).toBe(5)
  })

  it('is issued and cancelled from Settings by who may add a device, with a fresh sign-in', () => {
    for (const type of ['device.code_issue', 'device.code_cancel'] as const) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.asks, type).toBe('devices.add')
      expect(definition.origins, type).toEqual(['staff'])
      expect(definition.freshSignIn, type).toBe(true)
    }
    expect(SERVICE_COMMANDS['device.code_try'].origins).toEqual(['guest'])
    expect(SERVICE_COMMANDS['device.pair'].origins).toEqual(['guest'])
  })
})

describe.skipIf(!hasDatabase)('pairing a bar tablet (as the restro_app role)', () => {
  let world: ServiceWorld
  let elsewhere: ServiceWorld
  let otherVenue: string
  let ownerId: string
  let otherOwnerId: string
  /** Every code and key the tests made, to look for in the Log. */
  const secrets: string[] = []

  beforeAll(async () => {
    world = await openServiceWorld('device-pairing')
    elsewhere = await openServiceWorld('device-pairing-b')
    const venue = await prepareVenue(world.app, world.tenantId, {
      name: 'Second club',
      slug: testSlug('device-pairing-2'),
    })
    otherVenue = venue.id
    ownerId = await world.addUser('owner')
    otherOwnerId = await elsewhere.addUser('owner')
  }, 120_000)

  afterAll(async () => {
    await world?.close()
    await elsewhere?.close()
  }, 60_000)

  // Each test starts with no code waiting in the organisation, so the cap of live codes (five)
  // never meets one an earlier test left.
  beforeEach(async () => {
    await world.owner.query(
      `update restro.device_pairing_codes set ended_at = now(), end_reason = 'cancelled'
        where tenant_id = $1 and ended_at is null`,
      [world.tenantId],
    )
  })

  const context = (
    at: { tenantId: string; venueId: string },
    origin: 'staff' | 'guest',
    actor: ServiceActor,
  ): ServiceContext => ({
    tenantId: at.tenantId,
    venueId: at.venueId,
    origin,
    actor,
    jobId: `req-${randomUUID()}`,
    signedInAt: new Date(),
  })
  const here = () => ({ tenantId: world.tenantId, venueId: world.venueId })
  const run = async (
    command: ServiceCommand,
    origin: 'staff' | 'guest',
    actor: ServiceActor,
    at = here(),
  ) => (await applyService(world.app, command, context(at, origin, actor))).result
  const owner = (): ServiceActor & { kind: 'user' } => ({
    kind: 'user',
    userId: ownerId,
    sessionId: `sess-${randomUUID()}`,
  })
  const guest: ServiceActor = { kind: 'guest' }

  /** A new code from the owner: the code, its row's device id. */
  const issue = async (name = 'Bar tablet') => {
    const code = generateDeviceCode()
    secrets.push(code, formatDeviceCode(code), deviceCodeHash(KEY, code))
    const result = await run(
      {
        type: 'device.code_issue',
        name,
        selector: deviceCodeSelector(code),
        codeHash: deviceCodeHash(KEY, code),
      },
      'staff',
      owner(),
    )
    if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
    return { code, deviceId: String(result.details?.deviceId) as `dv_${string}` }
  }
  const tryCode = (code: string, at = here()) =>
    run(
      {
        type: 'device.code_try',
        selector: deviceCodeSelector(code),
        codeHash: deviceCodeHash(KEY, code),
      },
      'guest',
      guest,
      at,
    )
  /** The tablet's own account, as the web app makes it: a plain member on the device domain. */
  const tablet = async (): Promise<ServiceActor & { kind: 'user' }> => {
    const userId = await world.addUser('member')
    await world.owner.query('update restro.auth_user set email = $2, name = $3 where id = $1', [
      userId,
      `device-${userId}@${DEVICE_ACCOUNT_EMAIL_DOMAIN}`,
      DEVICE_ACCOUNT_NAME,
    ])
    return { kind: 'user', userId, sessionId: `sess-${randomUUID()}` }
  }
  /** The tablet pairs as a guest, naming the account and session the server just made for it. */
  const pair = (
    account: ServiceActor & { kind: 'user' },
    deviceId: string,
    code: string,
    key = randomUUID(),
  ) => {
    secrets.push(key, deviceKeyHash(key))
    return run(
      {
        type: 'device.pair',
        deviceId: deviceId as `dv_${string}`,
        codeHash: deviceCodeHash(KEY, code),
        credentialHash: deviceKeyHash(key),
        accountUserId: account.userId,
        sessionId: account.sessionId,
      },
      'guest',
      guest,
    )
  }
  const codeRow = async (deviceId: string) =>
    (
      await world.owner.query<{
        ended_at: Date | null
        end_reason: string | null
        wrong_tries: number
        code_hash: string
      }>(
        'select ended_at, end_reason, wrong_tries, code_hash from restro.device_pairing_codes where device_id = $1',
        [deviceId],
      )
    ).rows[0]
  const deviceRow = async (deviceId: string) =>
    (
      await world.owner.query<{
        session_id: string
        account_user_id: string | null
        credential_hash: string | null
        revoked_at: Date | null
      }>(
        'select session_id, account_user_id, credential_hash, revoked_at from restro.shared_devices where id = $1',
        [deviceId],
      )
    ).rows[0]
  /** A code with its five minutes over, by the database's clock. */
  const age = (deviceId: string) =>
    world.owner.query(
      `update restro.device_pairing_codes set expires_at = now() - interval '1 second'
       where device_id = $1`,
      [deviceId],
    )

  it('pairs a tablet once: the device bound to its session and key hash, the code marked used', async () => {
    const { code, deviceId } = await issue()
    expect((await codeRow(deviceId))?.code_hash).toBe(deviceCodeHash(KEY, code))
    expect(await tryCode(code)).toMatchObject({
      status: 'accepted',
      details: { deviceId, name: 'Bar tablet' },
    })
    const account = await tablet()
    const key = randomUUID()
    expect(await pair(account, deviceId, code, key)).toMatchObject({
      status: 'accepted',
      details: { deviceId },
    })
    expect(await deviceRow(deviceId)).toMatchObject({
      session_id: account.sessionId,
      account_user_id: account.userId,
      credential_hash: deviceKeyHash(key),
      revoked_at: null,
    })
    expect(await codeRow(deviceId)).toMatchObject({ end_reason: 'used' })

    // Used: refused, and a second tablet can't take it.
    expect(await tryCode(code)).toMatchObject({ status: 'refused', code: 'code_wrong' })
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'code_wrong',
    })
  })

  it('lands the tablet in the tablet mode: a quick answer with Staff rights, a PIN for the rest', async () => {
    const { code, deviceId } = await issue()
    const account = await tablet()
    await pair(account, deviceId, code)
    const grants = (quick: boolean) =>
      withTenant(world.app, world.tenantId, (tx) =>
        resolveGrants(tx, world.tenantId, world.venueId, account, { quick }),
      )
    expect(await grants(false)).toEqual({ ok: false, code: 'pin_required' })
    expect(await grants(true)).toMatchObject({ ok: true, device: true })
    // Settings are never the device's: issuing a code asks for a PIN, which never unlocks them.
    expect(
      await run(
        {
          type: 'device.code_issue',
          name: 'Another',
          selector: 'ABC',
          codeHash: 'c'.repeat(64),
        },
        'staff',
        account,
      ),
    ).toMatchObject({ status: 'refused', code: 'pin_required' })
  })

  it('refuses an expired code and marks it expired', async () => {
    const { code, deviceId } = await issue()
    await age(deviceId)
    expect(await tryCode(code)).toMatchObject({ status: 'refused', code: 'code_expired' })
    expect(await codeRow(deviceId)).toMatchObject({ end_reason: 'expired' })
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'code_wrong',
    })
    expect(await deviceRow(deviceId)).toBeUndefined()
  })

  it('refuses a code that expired between the try and the pairing', async () => {
    const { code, deviceId } = await issue()
    expect(await tryCode(code)).toMatchObject({ status: 'accepted' })
    await age(deviceId)
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'code_expired',
    })
    expect(await codeRow(deviceId)).toMatchObject({ end_reason: 'expired' })
    expect(await deviceRow(deviceId)).toBeUndefined()
  })

  it('refuses the try of a code whose device is already shared, as the pairing would (#873)', async () => {
    const { code, deviceId } = await issue()
    // A device row under the code's device id: the pairing would be refused `already_shared`, so
    // the try is refused the same way, before the web app makes any account for it.
    await world.owner.query(
      `insert into restro.shared_devices (id, tenant_id, venue_id, name, session_id, source, actor, job_id)
       values ($1, $2, $3, 'First', $4, 'staff', 'user:first', 'jb_test')`,
      [deviceId, world.tenantId, world.venueId, `sess-first-${deviceId}`],
    )
    expect(await tryCode(code)).toMatchObject({ status: 'refused', code: 'already_shared' })
    // Not a wrong try: nothing counted against the code.
    expect(await codeRow(deviceId)).toMatchObject({ ended_at: null, wrong_tries: 0 })
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'already_shared',
    })
    await world.owner.query('delete from restro.shared_devices where id = $1', [deviceId])
  })

  it('locks a code at the fifth wrong try, and then refuses the right one', async () => {
    const { code, deviceId } = await issue()
    // Same selector, another secret part.
    const wrong = `${code.slice(0, 3)}${code.slice(3) === '000000' ? '000001' : '000000'}`
    for (let i = 1; i < DEVICE_CODE_MAX_WRONG_TRIES; i++) {
      expect(await tryCode(wrong)).toMatchObject({ status: 'refused', code: 'code_wrong' })
      expect((await codeRow(deviceId))?.wrong_tries).toBe(i)
    }
    expect(await tryCode(wrong)).toMatchObject({ status: 'refused', code: 'code_locked' })
    expect(await codeRow(deviceId)).toMatchObject({
      wrong_tries: DEVICE_CODE_MAX_WRONG_TRIES,
      end_reason: 'locked',
    })
    expect(await tryCode(code)).toMatchObject({ status: 'refused', code: 'code_wrong' })
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({ status: 'refused' })
  })

  it('counts every wrong try made at once, and locks the code at the fifth of them', async () => {
    const { code, deviceId } = await issue()
    const selector = code.slice(0, 3)
    const wrongs = ['000000', '000001', '000002', '000003', '000004', '000005', '000006', '000007']
      .map((rest) => `${selector}${rest}`)
      .filter((wrong) => wrong !== code)
    // Three at once: each read the same count, and each is counted.
    await world.saveTogether(wrongs.slice(0, 3).map((wrong) => () => tryCode(wrong)))
    expect(await codeRow(deviceId)).toMatchObject({ wrong_tries: 3, ended_at: null })
    // Four more at once: the fifth try locks the code, the rest find it ended.
    await world.saveTogether(wrongs.slice(3, 7).map((wrong) => () => tryCode(wrong)))
    expect(await codeRow(deviceId)).toMatchObject({
      wrong_tries: DEVICE_CODE_MAX_WRONG_TRIES,
      end_reason: 'locked',
    })
    const locks = await world.owner.query(
      `select 1 from restro.log_entries
        where tenant_id = $1 and to_state = 'code_locked' and details ->> 'deviceId' = $2`,
      [world.tenantId, deviceId],
    )
    expect(locks.rowCount).toBe(1)
    expect(await tryCode(code)).toMatchObject({ status: 'refused', code: 'code_wrong' })
  }, 60_000)

  it('one code on two tablets at once pairs one of them', async () => {
    const { code, deviceId } = await issue()
    const tablets = [await tablet(), await tablet()]
    const results = await world.saveTogether(
      tablets.map((account) => () => pair(account, deviceId, code)),
    )
    expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
    const paired = tablets[results.findIndex(({ status }) => status === 'accepted')]
    expect(await deviceRow(deviceId)).toMatchObject({ account_user_id: paired?.userId })
  }, 60_000)

  it('codes made at once are counted together: five wait, not one more', async () => {
    for (let i = 0; i < DEVICE_CODE_LIVE_MAX - 2; i++) await issue(`Tablet ${i + 1}`)
    const made = Array.from({ length: 4 }, () => generateDeviceCode())
    await world.saveTogether(
      made.map((code) => () => {
        secrets.push(code, formatDeviceCode(code), deviceCodeHash(KEY, code))
        return run(
          {
            type: 'device.code_issue',
            name: 'At once',
            selector: deviceCodeSelector(code),
            codeHash: deviceCodeHash(KEY, code),
          },
          'staff',
          owner(),
        )
      }),
    )
    const { rows } = await world.owner.query(
      `select count(*)::int as waiting from restro.device_pairing_codes
        where tenant_id = $1 and ended_at is null`,
      [world.tenantId],
    )
    expect(rows).toEqual([{ waiting: DEVICE_CODE_LIVE_MAX }])
  }, 60_000)

  it('keeps at most five codes waiting per organisation, at any of its venues', async () => {
    const waiting = []
    for (let i = 0; i < DEVICE_CODE_LIVE_MAX; i++) waiting.push(await issue(`Tablet ${i + 1}`))
    const next = generateDeviceCode()
    const issueAt = (at = here()) =>
      run(
        {
          type: 'device.code_issue',
          name: 'One too many',
          selector: deviceCodeSelector(next),
          codeHash: deviceCodeHash(KEY, next),
        },
        'staff',
        owner(),
        at,
      )
    expect(await issueAt()).toMatchObject({ status: 'refused', code: 'too_many_codes' })
    expect(await issueAt({ tenantId: world.tenantId, venueId: otherVenue })).toMatchObject({
      status: 'refused',
      code: 'too_many_codes',
    })
    // Another organisation's codes are its own count.
    const theirs = generateDeviceCode()
    expect(
      (
        await applyService(
          elsewhere.app,
          {
            type: 'device.code_issue',
            name: 'Their tablet',
            selector: deviceCodeSelector(theirs),
            codeHash: deviceCodeHash(KEY, theirs),
          },
          context({ tenantId: elsewhere.tenantId, venueId: elsewhere.venueId }, 'staff', {
            kind: 'user',
            userId: otherOwnerId,
            sessionId: `sess-${randomUUID()}`,
          }),
        )
      ).result,
    ).toMatchObject({ status: 'accepted' })
    // A code past its five minutes no longer counts.
    await world.owner.query(
      "update restro.device_pairing_codes set expires_at = now() - interval '1 second' where device_id = $1",
      [waiting[0]?.deviceId],
    )
    expect(await issueAt()).toMatchObject({ status: 'accepted' })
  })

  it('refuses a cancelled code', async () => {
    const { code, deviceId } = await issue()
    expect(await run({ type: 'device.code_cancel', deviceId }, 'staff', owner())).toMatchObject({
      status: 'accepted',
    })
    expect(await codeRow(deviceId)).toMatchObject({ end_reason: 'cancelled' })
    expect(await tryCode(code)).toMatchObject({ status: 'refused', code: 'code_wrong' })
    // Cancelling again leaves it so; a device id the venue never issued is refused.
    expect(await run({ type: 'device.code_cancel', deviceId }, 'staff', owner())).toMatchObject({
      status: 'accepted',
    })
    expect(
      await run({ type: 'device.code_cancel', deviceId }, 'staff', owner(), {
        tenantId: world.tenantId,
        venueId: otherVenue,
      }),
    ).toMatchObject({ status: 'refused', code: 'device_missing' })
  })

  it('refuses a selector a live code holds, so the web app makes another code', async () => {
    const { code } = await issue()
    const other = `${code.slice(0, 3)}${code.slice(3) === '000000' ? '000001' : '000000'}`
    expect(
      await run(
        {
          type: 'device.code_issue',
          name: 'Bar tablet',
          selector: deviceCodeSelector(other),
          codeHash: deviceCodeHash(KEY, other),
        },
        'staff',
        owner(),
      ),
    ).toMatchObject({ status: 'refused', code: 'code_taken' })
    // The first code is untouched.
    expect(await tryCode(code)).toMatchObject({ status: 'accepted' })
  })

  it("finds nothing of venue A's code at venue B, or in another organisation", async () => {
    const { code, deviceId } = await issue()
    expect(await tryCode(code, { tenantId: world.tenantId, venueId: otherVenue })).toMatchObject({
      status: 'refused',
      code: 'code_wrong',
    })
    const elsewhereVenue = { tenantId: elsewhere.tenantId, venueId: elsewhere.venueId }
    expect(
      (
        await applyService(
          elsewhere.app,
          {
            type: 'device.code_try',
            selector: deviceCodeSelector(code),
            codeHash: deviceCodeHash(KEY, code),
          },
          context(elsewhereVenue, 'guest', guest),
        )
      ).result,
    ).toMatchObject({ status: 'refused', code: 'code_wrong' })
    // Pairing at venue B with the code of A finds no code either.
    const account = await tablet()
    expect(
      await run(
        {
          type: 'device.pair',
          deviceId,
          codeHash: deviceCodeHash(KEY, code),
          credentialHash: deviceKeyHash('k'),
          accountUserId: account.userId,
          sessionId: account.sessionId,
        },
        'guest',
        guest,
        { tenantId: world.tenantId, venueId: otherVenue },
      ),
    ).toMatchObject({ status: 'refused', code: 'code_wrong' })
    expect(await deviceRow(deviceId)).toBeUndefined()
    // Not a wrong try against A's code either: B never saw it.
    expect((await codeRow(deviceId))?.wrong_tries).toBe(0)
  })

  it('pairs only a device account: never a person with a staff row, an owner, or an account already paired', async () => {
    const { code, deviceId } = await issue()
    const waiter = await tablet()
    await world.addStaff([], waiter.userId)
    expect(await pair(waiter, deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'device_account_required',
    })
    expect(await pair(owner(), deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'device_account_required',
    })
    // A plain member with no staff row is still a person: a device's account carries the domain.
    const person: ServiceActor & { kind: 'user' } = {
      kind: 'user',
      userId: await world.addUser('member'),
      sessionId: `sess-${randomUUID()}`,
    }
    expect(await pair(person, deviceId, code)).toMatchObject({
      status: 'refused',
      code: 'device_account_required',
    })
    const account = await tablet()
    expect(await pair(account, deviceId, code)).toMatchObject({ status: 'accepted' })
    const next = await issue()
    expect(
      await pair({ ...account, sessionId: `sess-${randomUUID()}` }, next.deviceId, next.code),
    ).toMatchObject({ status: 'refused', code: 'device_account_required' })
  })

  it("lets venue B's owner never remove venue A's device; A's owner removes it and its account holds nothing", async () => {
    const { code, deviceId } = await issue()
    const account = await tablet()
    await pair(account, deviceId, code)

    const otherOwner: ServiceActor = {
      kind: 'user',
      userId: otherOwnerId,
      sessionId: `sess-${randomUUID()}`,
    }
    const fromElsewhere = await applyService(
      elsewhere.app,
      { type: 'device.revoke', deviceId },
      context({ tenantId: elsewhere.tenantId, venueId: elsewhere.venueId }, 'staff', otherOwner),
    )
    expect(fromElsewhere.result).toMatchObject({ status: 'refused', code: 'device_missing' })
    // An owner of the organisation at its other venue can't either: the device is A's.
    expect(
      await run({ type: 'device.revoke', deviceId }, 'staff', owner(), {
        tenantId: world.tenantId,
        venueId: otherVenue,
      }),
    ).toMatchObject({ status: 'refused', code: 'device_missing' })
    expect((await deviceRow(deviceId))?.revoked_at).toBeNull()

    expect(await run({ type: 'device.revoke', deviceId }, 'staff', owner())).toMatchObject({
      status: 'accepted',
    })
    // Marked removed, never deleted; the account keeps no rights of a member, quick or not.
    expect((await deviceRow(deviceId))?.revoked_at).not.toBeNull()
    for (const quick of [true, false]) {
      expect(
        await withTenant(world.app, world.tenantId, (tx) =>
          resolveGrants(tx, world.tenantId, world.venueId, account, { quick }),
        ),
      ).toEqual({ ok: true, reads: false })
    }
    // And the code can't pair it again.
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({ status: 'refused' })
  })

  it('the Log says each step with the tablet’s name, and nobody’s as a guest’s', async () => {
    const name = 'Tablet of the Log'
    const cancelled = await issue(name)
    await run({ type: 'device.code_cancel', deviceId: cancelled.deviceId }, 'staff', owner())
    const { code, deviceId } = await issue(name)
    expect(await tryCode(code)).toMatchObject({ status: 'accepted' })
    expect(await pair(await tablet(), deviceId, code)).toMatchObject({ status: 'accepted' })
    const read = await readLog(world.app, { ...here(), actor: owner(), limit: 100 })
    if (!read.ok) throw new Error(read.code)
    const steps = read.page.rows.filter(({ subject }) => subject === name).toReversed()
    const by = { kind: 'person', name: expect.any(String) }
    expect(steps.map(({ setUp, who }) => [setUp?.step, setUp?.giver, who])).toEqual([
      ['code_issued', null, by],
      ['code_cancelled', null, by],
      ['code_issued', null, by],
      ['paired', null, { kind: 'restro' }],
    ])
    expect(read.page.rows.some(({ who }) => who.kind === 'guest')).toBe(false)
  })

  it('logs issuing, locking, pairing and removing with the device id and never a code or key', async () => {
    const { rows } = await world.owner.query<{
      to_state: string
      details: Record<string, unknown>
      actor: string
    }>(
      `select to_state, details, actor from restro.log_entries
       where venue_id = $1 and kind = 'device.changed' order by seq`,
      [world.venueId],
    )
    const states = new Set(rows.map((row) => row.to_state))
    for (const state of ['code_issued', 'code_cancelled', 'code_locked', 'paired', 'revoked']) {
      expect(states, state).toContain(state)
    }
    // A code's line keeps the role picked for the tablet, and the tablet's the one it got.
    for (const row of rows) {
      const withRole = row.to_state === 'code_issued' || row.to_state === 'paired'
      const keys = withRole ? ['deviceId', 'roleId'] : ['deviceId']
      expect(Object.keys(row.details).sort()).toEqual(keys)
    }
    // The tablet pairs as a guest (it is nobody until then); its account acts from then on.
    expect(rows.find((row) => row.to_state === 'paired')?.actor).toBe('guest')
    const everything = JSON.stringify(
      (
        await world.owner.query('select * from restro.log_entries where venue_id = $1', [
          world.venueId,
        ])
      ).rows,
    )
    for (const secret of secrets) expect(everything).not.toContain(secret)
  })
})
