// A person's own phone and the code it is set up with (D212; the permissions plan, §6; #1280), on a
// real Postgres as the restro_app role: what the code is, who may make one for whom, what it is still
// worth when it is used, two phones and two codes that meet, and everything that ends a phone. What
// the phone itself proves is the web app's (`own-phones.test.ts` there).
import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { PermissionKey } from '../access'
import { hasDatabase } from '../apply/test-database'
import { isPhoneAccountEmail, PHONE_ACCOUNT_EMAIL_DOMAIN } from '../phone-account'
import { openTeamRows } from '../testing/team-world'
import { deviceCodeHash, deviceCodeSelector, generateDeviceCode } from './device-pairing'
import {
  applyMyPasskey,
  applyService,
  type MyPasskeyChange,
  SERVICE_COMMANDS,
  type ServiceCommand,
} from './index'
import { readLog } from './night-read'
import {
  NewPasskeySchema,
  PHONE_CODE_LIVE_MAX,
  PHONE_CODE_MAX_WRONG_TRIES,
  PHONE_CODE_VALID_SECONDS,
  phoneCodeHash,
} from './phone-codes'
import { readStaffSettings } from './staff-read'
import { readPersonPermissions, readPhoneCodeState } from './team-read'
import { withCommands } from './team-testing'

const KEY = 'a-test-phone-code-key-of-32-characters-or-more'

const openPhoneWorld = async (name: string) => withCommands(await openTeamRows(name))
type World = Awaited<ReturnType<typeof openPhoneWorld>>
type Person = Awaited<ReturnType<World['person']>>
type Actor = Parameters<World['run']>[1]

const MANAGING = [
  'people.see',
  'people.edit',
  'people.give_role',
  'people.remove',
  'people.phone',
  'tonight.see',
  'calls.see',
] as const satisfies readonly PermissionKey[]

describe('the code', () => {
  it('lasts ten minutes and allows five wrong tries', () => {
    expect(PHONE_CODE_VALID_SECONDS).toBe(600)
    expect(PHONE_CODE_MAX_WRONG_TRIES).toBe(5)
  })

  it('is kept as a keyed hash that no tablet code has', () => {
    const hash = phoneCodeHash(KEY, 'ABCDEFGHJ')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).not.toBe(phoneCodeHash(`${KEY}!`, 'ABCDEFGHJ'))
    expect(hash).not.toBe(deviceCodeHash(KEY, 'ABCDEFGHJ'))
    expect(() => phoneCodeHash('short', 'ABCDEFGHJ')).toThrow()
  })

  it('is made, cancelled and its phone ended by people.phone, with a fresh sign-in', () => {
    for (const type of ['phone.code_issue', 'phone.code_cancel', 'phone.end'] as const) {
      const definition = SERVICE_COMMANDS[type]
      expect(definition.asks, type).toBe('people.phone')
      expect(definition.origins, type).toEqual(['staff'])
      expect(definition.freshSignIn, type).toBe(true)
    }
    for (const type of ['phone.code_try', 'phone.save'] as const) {
      expect(SERVICE_COMMANDS[type].origins, type).toEqual(['guest'])
    }
  })

  it('is asked about by every change of roles and staff but these, which change nobody’s permissions', () => {
    const asks = ({ schema }: { readonly schema: unknown }) =>
      'endsPhones' in (schema as { shape: object }).shape
    const silent = Object.entries(SERVICE_COMMANDS)
      .filter(([type, command]) => /^(role|staff)\./.test(type) && !asks(command))
      .map(([type]) => type)
    expect(silent.sort()).toEqual([
      'role.duplicate',
      'staff.add',
      'staff.link_account',
      'staff.link_telegram',
      'staff.rename',
    ])
  })

  it('knows the account made for a phone by its address', () => {
    expect(isPhoneAccountEmail(`abc@${PHONE_ACCOUNT_EMAIL_DOMAIN}`)).toBe(true)
    expect(isPhoneAccountEmail(`ABC@${PHONE_ACCOUNT_EMAIL_DOMAIN.toUpperCase()}`)).toBe(true)
    expect(isPhoneAccountEmail('ana@example.test')).toBe(false)
    expect(isPhoneAccountEmail(`ana@not${PHONE_ACCOUNT_EMAIL_DOMAIN}`)).toBe(false)
  })
})

describe.skipIf(!hasDatabase)('a person’s own phone (as the restro_app role)', () => {
  let world: World
  let elsewhere: World
  let first: string
  let second: string
  let owner: Person
  let managing: `rl_${string}`
  let small: `rl_${string}`
  /** Every code, key and made-up address of this file, to look for in the Log. */
  const secrets: string[] = []

  beforeAll(async () => {
    world = await openPhoneWorld('own-phones')
    elsewhere = await openPhoneWorld('own-phones-b')
    ;({ first, second } = world)
    owner = await world.everywhere('owner')
    managing = await world.role([...MANAGING])
    small = await world.role(['tonight.see'])
  }, 120_000)
  afterAll(async () => {
    await elsewhere?.close()
    await world?.close()
  }, 60_000)

  const asPhone = async (
    command: ServiceCommand,
    { venueId = first, tenantId = world.tenantId } = {},
  ) =>
    (
      await applyService(world.app, command, {
        tenantId,
        venueId,
        origin: 'guest',
        actor: { kind: 'guest' },
        jobId: `req-${randomUUID()}`,
      })
    ).result

  const newCode = () => {
    const code = generateDeviceCode()
    const codeHash = phoneCodeHash(KEY, code)
    secrets.push(code, codeHash)
    return { code, selector: deviceCodeSelector(code), codeHash }
  }
  const issuing = (who: { readonly id: string }, { selector, codeHash } = newCode()) =>
    ({
      type: 'phone.code_issue',
      staffMemberId: who.id as `sm_${string}`,
      selector,
      codeHash,
    }) as const

  /** A code for somebody; a selector another live code has is drawn again, as the web app does. */
  const codeFor = async (who: { readonly id: string }, by: Actor = owner.as, venueId = first) => {
    for (;;) {
      const made = newCode()
      const result = await world.run(issuing(who, made), by, { venueId })
      if (result.status === 'refused' && result.code === 'code_taken') continue
      if (result.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(result)}`)
      return { ...made, codeId: String(result.details?.codeId) as `pc_${string}` }
    }
  }
  type Code = Awaited<ReturnType<typeof codeFor>>

  const passkey = (more: Record<string, unknown> = {}) => {
    const made = NewPasskeySchema.parse({
      credentialId: randomUUID(),
      publicKey: randomUUID(),
      counter: 0,
      transports: ['internal'],
      rpId: 'localhost',
      device: 'iPhone',
      copyable: true,
      copied: true,
      ...more,
    })
    secrets.push(made.credentialId, made.publicKey)
    return made
  }
  const saving = (code: Code, accountUserId: string, key = passkey()) =>
    ({
      type: 'phone.save',
      codeId: code.codeId,
      codeHash: code.codeHash,
      accountUserId,
      passkey: key,
    }) as const
  const newAccount = () => {
    const id = `acct-${randomUUID()}`
    secrets.push(`${id}@${PHONE_ACCOUNT_EMAIL_DOMAIN}`)
    return id
  }
  const trying = ({ selector, codeHash }: Pick<Code, 'selector' | 'codeHash'>) =>
    ({ type: 'phone.code_try', selector, codeHash }) as const

  /** Sets up a phone for somebody, all the way; the account is theirs or a new one. */
  const phoneOf = async (who: { readonly id: string }, by: Actor = owner.as) => {
    const code = await codeFor(who, by)
    const tried = await asPhone(trying(code))
    if (tried.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(tried)}`)
    const userId = (tried.details?.accountUserId as string | null) ?? newAccount()
    const saved = await asPhone(saving(code, userId))
    if (saved.status !== 'accepted') throw new Error(`refused: ${JSON.stringify(saved)}`)
    return {
      userId,
      phoneId: String(saved.details?.phoneId) as `pn_${string}`,
      passkeyId: String(saved.details?.passkeyId),
    }
  }
  /** The person, signed in on that phone. */
  const signedInOn = async (phone: { readonly userId: string; readonly passkeyId: string }) => {
    const sessionId = `sess-${randomUUID()}`
    await world.owner.query(
      `insert into restro.auth_session (id, token, user_id, expires_at, made_by, passkey_id)
       values ($1, $1, $2, now() + interval '1 day', 'passkey', $3)`,
      [sessionId, phone.userId, phone.passkeyId],
    )
    return { kind: 'user', userId: phone.userId, sessionId } as const
  }
  /** Which phones a change asks about, in the word a yes to it sends back. */
  const askedAbout = async (command: ServiceCommand, phones: number) => {
    const asked = await world.run(command, owner.as)
    expect(asked).toMatchObject({ ...refused('phones_would_end'), details: { phones } })
    return String(asked.status === 'refused' ? asked.details.which : '')
  }
  /** A change that ends phones: it asks first, about which, and is made once that is agreed. */
  const agreeing = async (
    command: ServiceCommand,
    phones: number,
    ends: readonly { readonly phoneId: string }[],
  ) => {
    const endsPhones = await askedAbout(command, phones)
    for (const phone of ends) expect(await live(phone)).toBe(true)
    await world.accepted({ ...command, endsPhones } as unknown as ServiceCommand, owner.as)
    for (const phone of ends) expect(await live(phone)).toBe(false)
  }
  const one = async <Row extends object>(text: string, ...values: unknown[]) =>
    (await world.owner.query<Row>(text, values)).rows[0]
  const codeRow = (id: string) =>
    one<{ end_reason: string | null; wrong_tries: number; given_by: string }>(
      'select end_reason, wrong_tries, given_by from restro.person_phone_codes where id = $1',
      id,
    )
  /** Whether a phone and its passkey are live: always the same answer for both. */
  const live = async ({ phoneId }: { readonly phoneId: string }) => {
    const row = await one<{ phone: boolean; key: boolean }>(
      `select p.revoked_at is null as phone, k.revoked_at is null as key
         from restro.person_phones p join restro.auth_passkey k on k.id = p.passkey_id
        where p.id = $1`,
      phoneId,
    )
    expect(row?.phone).toBe(row?.key)
    return row?.phone
  }
  const logOf = async (who: { readonly id: string }) =>
    (await world.logOf('staffMemberId', who.id)).filter(({ to_state }) =>
      /^(own_phone|phone_code)_/.test(to_state),
    )
  const refused = (code: string) => ({ status: 'refused', code })
  const somebody = () => world.withoutAccount([small, first])

  describe('from the code to the phone', () => {
    it('makes the account, its one membership and the passkey with the first phone', async () => {
      const who = await somebody()
      const code = await codeFor(who)
      const tried = await asPhone(trying(code))
      expect(tried).toMatchObject({
        status: 'accepted',
        details: { codeId: code.codeId, name: 'Test person', accountUserId: null },
      })
      const userId = newAccount()
      const key = passkey()
      expect(await asPhone(saving(code, userId, key))).toMatchObject({ status: 'accepted' })
      expect(
        await one(
          `select u.name, u.email, s.id as person, k.credential_id, p.given_by,
                  (select count(*)::int from restro.auth_member m where m.user_id = u.id) as clubs,
                  (select count(*)::int from restro.auth_account a where a.user_id = u.id) as passwords
             from restro.auth_user u join restro.staff_members s on s.user_id = u.id
             join restro.auth_passkey k on k.user_id = u.id
             join restro.person_phones p on p.passkey_id = k.id
            where u.id = $1`,
          userId,
        ),
      ).toEqual({
        name: 'Test person',
        email: `${userId}@${PHONE_ACCOUNT_EMAIL_DOMAIN}`,
        person: who.id,
        credential_id: key.credentialId,
        given_by: owner.id,
        clubs: 1,
        passwords: 0,
      })
      expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'used' })
    })

    it('a second phone signs in to the same account, and to no other', async () => {
      const who = await somebody()
      const { userId } = await phoneOf(who)
      const code = await codeFor(who)
      expect(await asPhone(trying(code))).toMatchObject({ details: { accountUserId: userId } })
      // A passkey made for another account is no good for this code.
      expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
      expect(await asPhone(saving(code, owner.userId))).toMatchObject(refused('code_expired'))
      expect(await asPhone(saving(code, userId))).toMatchObject({ status: 'accepted' })
    })

    it('never takes an account that exists for somebody’s first phone', async () => {
      const code = await codeFor(await somebody())
      const other = await phoneOf(await somebody())
      for (const userId of [owner.userId, other.userId]) {
        expect(await asPhone(saving(code, userId))).toMatchObject(refused('code_expired'))
      }
    })

    it('saves no passkey twice', async () => {
      const key = passkey()
      const code = await codeFor(await somebody())
      expect(await asPhone(saving(code, newAccount(), key))).toMatchObject({ status: 'accepted' })
      const who = await somebody()
      const again = await codeFor(who)
      expect(await asPhone(saving(again, newAccount(), key))).toMatchObject(refused('already_here'))
      // Nothing of the refused one stayed: no account, and the code is still good.
      expect(
        await one('select user_id from restro.staff_members where id = $1', who.id),
      ).toMatchObject({ user_id: null })
      expect(await codeRow(again.codeId)).toMatchObject({ end_reason: null })
    })

    it('a renamed person’s account has the new name, and an account with an email keeps its own', async () => {
      const who = await somebody()
      const { userId } = await phoneOf(who)
      const other = await world.person([small, first])
      for (const { id } of [who, other]) {
        await world.accepted(
          { type: 'staff.rename', staffMemberId: id, displayName: 'New name' },
          owner.as,
        )
      }
      const nameOf = (id: string) => one('select name from restro.auth_user where id = $1', id)
      expect(await nameOf(userId)).toEqual({ name: 'New name' })
      expect(await nameOf(other.userId)).toEqual({ name: 'Test person' })
    })
  })

  describe('guessing', () => {
    it('five wrong tries lock the code, and then the right one is no good', async () => {
      const who = await somebody()
      const code = await codeFor(who)
      const wrong = { selector: code.selector, codeHash: 'a'.repeat(64) }
      for (let tries = 1; tries < PHONE_CODE_MAX_WRONG_TRIES; tries++) {
        expect(await asPhone(trying(wrong))).toMatchObject(refused('code_wrong'))
        expect(await codeRow(code.codeId)).toMatchObject({ wrong_tries: tries, end_reason: null })
      }
      expect(await asPhone(trying(wrong))).toMatchObject(refused('code_locked'))
      expect(await codeRow(code.codeId)).toMatchObject({ wrong_tries: 5, end_reason: 'locked' })
      expect(await asPhone(trying(code))).toMatchObject(refused('code_locked'))
      expect(await asPhone(trying(wrong))).toMatchObject(refused('code_wrong'))
      expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
      expect((await logOf(who)).map(({ to_state }) => to_state)).toEqual([
        'phone_code_issued',
        'phone_code_locked',
      ])
    })

    it('tries made at the same moment all count', async () => {
      const code = await codeFor(await somebody())
      const wrong = { selector: code.selector, codeHash: 'a'.repeat(64) }
      await Promise.all(
        Array.from({ length: PHONE_CODE_MAX_WRONG_TRIES }, () => asPhone(trying(wrong))),
      )
      expect(await codeRow(code.codeId)).toMatchObject({ wrong_tries: 5, end_reason: 'locked' })
    })

    it('a code is good for ten minutes', async () => {
      const code = await codeFor(await somebody())
      await world.owner.query(
        `update restro.person_phone_codes set expires_at = expires_at - interval '600 seconds'
          where id = $1`,
        [code.codeId],
      )
      expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
      expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'expired' })
      const other = await codeFor(await somebody())
      await world.owner.query(
        'update restro.person_phone_codes set expires_at = now() where id = $1',
        [other.codeId],
      )
      expect(await asPhone(trying(other))).toMatchObject(refused('code_expired'))
      expect(await codeRow(other.codeId)).toMatchObject({ end_reason: 'expired' })
    })

    it('a code that ended says so to whoever has the whole of it, and is wrong to a guess', async () => {
      const ranOut = await codeFor(await somebody())
      await world.owner.query(
        'update restro.person_phone_codes set expires_at = now() where id = $1',
        [ranOut.codeId],
      )
      const who = await somebody()
      const replaced = await codeFor(who)
      const cancelled = await codeFor(who)
      await world.accepted({ type: 'phone.code_cancel', codeId: cancelled.codeId }, owner.as)
      const used = await codeFor(await somebody())
      await asPhone(saving(used, newAccount()))
      for (const [what, code] of Object.entries({ ranOut, replaced, cancelled, used })) {
        const guess = { selector: code.selector, codeHash: 'a'.repeat(64) }
        expect(await asPhone(trying(guess)), what).toMatchObject(refused('code_wrong'))
        expect(await asPhone(trying(code)), what).toMatchObject(refused('code_expired'))
        expect(await asPhone(trying(code)), what).toMatchObject(refused('code_expired'))
        expect(await codeRow(code.codeId), what).toMatchObject({ wrong_tries: 0 })
      }
      const never = newCode()
      expect(await asPhone(trying(never))).toMatchObject(refused('code_wrong'))
    })

    it('the id of a code is worth nothing without the code', async () => {
      const code = await codeFor(await somebody())
      expect(
        await asPhone({ ...saving(code, newAccount()), codeHash: 'b'.repeat(64) }),
      ).toMatchObject(refused('code_expired'))
      expect(await codeRow(code.codeId)).toMatchObject({ end_reason: null })
    })

    it('finds nothing at another venue or in another organisation', async () => {
      const code = await codeFor(await somebody())
      for (const at of [
        { tenantId: world.tenantId, venueId: second },
        { tenantId: elsewhere.tenantId, venueId: elsewhere.first },
      ]) {
        expect(await asPhone(trying(code), at)).toMatchObject(refused('code_wrong'))
        expect(await asPhone(saving(code, newAccount()), at)).toMatchObject(refused('code_expired'))
      }
      expect(await codeRow(code.codeId)).toMatchObject({ wrong_tries: 0, end_reason: null })
    })

    it('an organisation has at most thirty codes waiting', async () => {
      const at = elsewhere
      const boss = await at.everywhere('owner')
      const role = await at.role(['tonight.see'])
      const issue = async () => {
        const who = await at.withoutAccount([role, at.first])
        for (;;) {
          const result = await at.run(issuing(who), boss.as)
          if (result.status === 'accepted' || result.code !== 'code_taken') return result
        }
      }
      for (let count = 0; count < PHONE_CODE_LIVE_MAX; count++) {
        expect(await issue()).toMatchObject({ status: 'accepted' })
      }
      expect(await issue()).toMatchObject(refused('too_many_codes'))
      // Somebody who has one can still get another in its place, and one that ran out counts no more.
      await at.owner.query(
        `update restro.person_phone_codes set expires_at = now()
          where id = (select id from restro.person_phone_codes
                       where tenant_id = $1 and ended_at is null limit 1)`,
        [at.tenantId],
      )
      expect(await issue()).toMatchObject({ status: 'accepted' })
    }, 60_000)
  })

  describe('who may make a code, and for whom', () => {
    it('not for somebody who signs in with an account of their own', async () => {
      const who = await world.person([small, first])
      expect(await world.run(issuing(who), owner.as)).toMatchObject(refused('has_own_account'))
      // Also Restro's team: with such a code they could open another club the person belongs to.
      expect(await world.run(issuing(who), await world.operator())).toMatchObject(
        refused('has_own_account'),
      )
    })

    it('needs people.phone wherever the person works', async () => {
      const without = await world.role(MANAGING.filter((key) => key !== 'people.phone'))
      const who = await world.withoutAccount([small, first], [small, second])
      const unable = await world.person([without, null])
      expect(await world.run(issuing(who), unable.as)).toMatchObject(refused('permission_denied'))
      const here = await world.person([managing, first], [small, second])
      expect(await world.run(issuing(who), here.as)).toMatchObject(refused('permission_denied'))
      const both = await world.person([managing, first], [managing, second])
      expect(await world.run(issuing(who), both.as)).toMatchObject({ status: 'accepted' })
    })

    it('a manager can’t make one for an admin or an owner of the organisation', async () => {
      const manager = await world.person([managing, null])
      for (const kind of ['admin', 'owner'] as const) {
        const person = await world.everywhere(kind)
        await world.rows.holdAtVenue(person.id, first, small)
        await world.owner.query('update restro.staff_members set user_id = null where id = $1', [
          person.id,
        ])
        expect(await world.run(issuing(person), manager.as), kind).toMatchObject(
          refused('permission_denied'),
        )
      }
    })

    it('not for somebody of another organisation, nor for somebody who has left', async () => {
      const role = await elsewhere.role(['tonight.see'])
      const theirs = await elsewhere.withoutAccount([role, elsewhere.first])
      expect(await world.run(issuing(theirs), owner.as)).toMatchObject({ status: 'refused' })
      const gone = await somebody()
      await world.accepted({ type: 'staff.archive', staffMemberId: gone.id }, owner.as)
      expect(await world.run(issuing(gone), owner.as)).toMatchObject({ status: 'refused' })
    })

    it('a new code for a person ends the one they had', async () => {
      const who = await somebody()
      const before = await codeFor(who)
      const after = await codeFor(who)
      expect(await codeRow(before.codeId)).toMatchObject({ end_reason: 'cancelled' })
      expect(await asPhone(saving(before, newAccount()))).toMatchObject(refused('code_expired'))
      expect(await asPhone(saving(after, newAccount()))).toMatchObject({ status: 'accepted' })
      expect((await logOf(who)).map(({ details }) => details.replaced)).toEqual([
        false,
        true,
        undefined,
      ])
    })

    it('a code taken back is no good, and only its own venue takes it back', async () => {
      const code = await codeFor(await somebody())
      const cancel = { type: 'phone.code_cancel', codeId: code.codeId } as const
      expect(await world.run(cancel, owner.as, { venueId: second })).toMatchObject(
        refused('code_missing'),
      )
      const unable = await world.person([small, first])
      expect(await world.run(cancel, unable.as)).toMatchObject(refused('permission_denied'))
      await world.accepted(cancel, owner.as)
      await world.accepted(cancel, owner.as)
      expect(await asPhone(trying(code))).toMatchObject(refused('code_expired'))
      expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
    })
  })

  describe('what changed between the code and the phone', () => {
    /** Runs `between` after the code was typed; the phone then can't be saved with it. */
    const spoiledBy = async (
      who: { readonly id: string },
      by: Actor,
      between: () => Promise<unknown>,
    ) => {
      const code = await codeFor(who, by)
      expect(await asPhone(trying(code))).toMatchObject({ status: 'accepted' })
      await between()
      expect(await asPhone(trying(code))).toMatchObject({ status: 'refused' })
      expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
    }

    it('the person was archived', async () => {
      const who = await somebody()
      await spoiledBy(who, owner.as, () =>
        world.accepted({ type: 'staff.archive', staffMemberId: who.id }, owner.as),
      )
    })

    it('the person works at this venue no more', async () => {
      const who = await world.withoutAccount([small, first], [small, second])
      await spoiledBy(who, owner.as, () =>
        world.accepted({ type: 'staff.unassign', staffMemberId: who.id }, owner.as),
      )
    })

    it('the giver lost people.phone', async () => {
      const role = await world.role([...MANAGING])
      const giver = await world.person([role, null])
      await spoiledBy(await somebody(), giver.as, () =>
        world.accepted(
          {
            type: 'role.save',
            roleId: role,
            version: 1,
            add: [],
            remove: ['people.phone'],
          },
          owner.as,
        ),
      )
    })

    it('the giver left', async () => {
      const giver = await world.person([managing, null])
      await spoiledBy(await somebody(), giver.as, () =>
        world.accepted({ type: 'staff.archive', staffMemberId: giver.id }, owner.as),
      )
    })

    it('the person was given more than the giver holds, or made an admin', async () => {
      const giver = await world.person([managing, null])
      const more = await world.role(['menu.item_price'])
      const who = await somebody()
      await spoiledBy(who, giver.as, () =>
        world.accepted(
          {
            type: 'staff.give_role',
            staffMemberId: who.id,
            roleId: more,
            where: [second as `vn_${string}`],
          },
          owner.as,
        ),
      )
      const promoted = await somebody()
      await spoiledBy(promoted, giver.as, async () =>
        world.accepted(
          {
            type: 'staff.give_role',
            staffMemberId: promoted.id,
            roleId: (await world.rows.organizationRole('admin')) as `rl_${string}`,
            where: 'organization',
          },
          owner.as,
        ),
      )
    })

    it('Restro’s team took back the giver’s place on it', async () => {
      const team = await world.operator()
      await spoiledBy(await somebody(), team, () =>
        world.owner.query('update restro.operators set revoked_at = now() where user_id = $1', [
          team.userId,
        ]),
      )
    })

    it('the person was linked to an account of their own', async () => {
      const who = await somebody()
      const userId = await world.addUser('member')
      await spoiledBy(who, owner.as, () =>
        world.accepted({ type: 'staff.link_account', staffMemberId: who.id, userId }, owner.as),
      )
    })
  })

  describe('two that meet', () => {
    it('one code on two phones: the first is saved, the second finds it used', async () => {
      const who = await somebody()
      const code = await codeFor(who)
      const results = await world.saveTogether([
        () => asPhone(saving(code, newAccount())),
        () => asPhone(saving(code, newAccount())),
      ])
      expect(results.map(({ status }) => status).sort()).toEqual(['accepted', 'refused'])
      expect(results.find(({ status }) => status === 'refused')).toMatchObject(
        refused('code_expired'),
      )
      expect(
        await one(
          `select (select count(*)::int from restro.person_phones where staff_member_id = $1) as phones,
                  (select count(*)::int from restro.auth_user u join restro.staff_members s
                     on s.user_id = u.id where s.id = $1) as accounts`,
          who.id,
        ),
      ).toEqual({ phones: 1, accounts: 1 })
    }, 30_000)

    it('two codes for one person at once: one is left', async () => {
      const who = await somebody()
      const made = [newCode(), newCode()]
      const results = await world.saveTogether(
        made.map((code) => () => world.run(issuing(who, code), owner.as)),
      )
      expect(results.map(({ status }) => status)).toEqual(['accepted', 'accepted'])
      const { rows } = await world.owner.query(
        `select end_reason from restro.person_phone_codes where staff_member_id = $1
          order by end_reason nulls last`,
        [who.id],
      )
      expect(rows).toEqual([{ end_reason: 'cancelled' }, { end_reason: null }])
    }, 30_000)

    it('a phone saved while its person is archived is not left live', async () => {
      const who = await somebody()
      const code = await codeFor(who)
      const [saved, archived] = await world.saveTogether([
        () => asPhone(saving(code, newAccount())),
        () => world.run({ type: 'staff.archive', staffMemberId: who.id }, owner.as),
      ])
      expect(archived).toMatchObject({ status: 'accepted' })
      if (saved?.status === 'accepted') {
        expect(await live({ phoneId: String(saved.details?.phoneId) })).toBe(false)
      } else {
        expect(saved).toMatchObject(refused('code_expired'))
      }
    }, 30_000)

    it('a phone saved while whoever gave it leaves is not left live without a yes to it', async () => {
      const giver = await world.person([managing, null])
      const who = await somebody()
      const code = await codeFor(who, giver.as)
      const [saved, left] = await world.saveTogether([
        () => asPhone(saving(code, newAccount())),
        () => world.run({ type: 'staff.archive', staffMemberId: giver.id }, owner.as),
      ])
      // Whichever came first, the other knew of it.
      if (saved?.status === 'accepted') {
        expect(left).toMatchObject({ ...refused('phones_would_end'), details: { phones: 1 } })
      } else {
        expect(saved).toMatchObject(refused('code_expired'))
        expect(left).toMatchObject({ status: 'accepted' })
      }
    }, 30_000)

    it('a code made while the phone it is made from ends sets nothing up', async () => {
      const who = await world.withoutAccount([managing, first])
      const phone = await phoneOf(who)
      const as = await signedInOn(phone)
      const other = await somebody()
      const made = newCode()
      const [issued, ended] = await world.saveTogether([
        () => world.run(issuing(other, made), as),
        () => world.run({ type: 'phone.end', phoneId: phone.phoneId }, owner.as),
      ])
      expect(ended).toMatchObject({ status: 'accepted' })
      if (issued?.status === 'accepted') {
        const codeId = String(issued.details?.codeId) as `pc_${string}`
        expect(await asPhone(saving({ ...made, codeId }, newAccount()))).toMatchObject(
          refused('code_expired'),
        )
      }
    }, 30_000)
  })

  it("the Log names the person for their phone, and nobody's phone as a guest's", async () => {
    const who = await somebody()
    await phoneOf(who)
    const code = await codeFor(who)
    const wrong = { ...code, codeHash: '0'.repeat(64) }
    for (let tries = 0; tries < PHONE_CODE_MAX_WRONG_TRIES; tries += 1) {
      await asPhone(trying(wrong))
    }
    const read = await readLog(world.app, {
      tenantId: world.tenantId,
      venueId: first,
      actor: owner.as,
    })
    if (!read.ok) throw new Error(read.code)
    const mine = read.page.rows.filter(
      ({ toState }) => toState === 'own_phone_added' || toState === 'phone_code_locked',
    )
    // The newest first.
    expect(mine.slice(0, 2).map(({ toState, who: by }) => [toState, by])).toEqual([
      ['phone_code_locked', { kind: 'restro' }],
      ['own_phone_added', { kind: 'person', name: 'Test person' }],
    ])
    const giver = { kind: 'person', name: expect.any(String) }
    const none = { device: null, giver, ownPhone: false, why: null, replaced: false }
    expect(mine.slice(0, 2).map(({ setUp }) => setUp)).toEqual([
      { ...none, step: 'phone_code_locked' },
      { ...none, step: 'own_phone_added', device: 'iPhone' },
    ])
    expect(read.page.rows.some(({ who: by }) => by.kind === 'guest')).toBe(false)
  })

  it('the Log says who gave a code, what became of it, and why a phone ended', async () => {
    const giver = await world.person([managing, null])
    const team = await world.operator()
    const who = await somebody()
    await codeFor(who, giver.as)
    await codeFor(who, team)
    const phone = await phoneOf(who, giver.as)
    await world.accepted({ type: 'phone.end', phoneId: phone.phoneId }, owner.as)
    await phoneOf(who, giver.as)
    await world.accepted({ type: 'staff.archive', staffMemberId: who.id }, owner.as)
    const read = await readLog(world.app, {
      tenantId: world.tenantId,
      venueId: first,
      actor: owner.as,
      limit: 100,
    })
    if (!read.ok) throw new Error(read.code)
    const entries = await world.owner.query<{ seq: string }>(
      `select seq from restro.log_entries
        where venue_id = $1 and details ->> 'staffMemberId' = $2 and to_state ~ '^(own_phone|phone_code)_'`,
      [first, who.id],
    )
    const about = new Set(entries.rows.map(({ seq }) => Number(seq)))
    const steps = read.page.rows.filter(({ seq }) => about.has(seq)).toReversed()
    expect(steps.map(({ kind }) => kind)).toEqual(steps.map(() => 'staff.changed'))
    const named = (await one<{ name: string }>(
      'select display_name as name from restro.staff_members where id = $1',
      giver.id,
    )) ?? { name: '' }
    const by = { kind: 'person', name: named.name }
    const restro = { kind: 'restro_team' }
    const said = (step: string, from: object, more: object = {}) => ({
      step,
      device: null,
      ownPhone: false,
      why: null,
      replaced: false,
      giver: from,
      ...more,
    })
    const added = said('own_phone_added', by, { device: 'iPhone' })
    const ended = (why: string) => said('own_phone_ended', by, { device: 'iPhone', why })
    expect(steps.map(({ setUp }) => setUp)).toEqual([
      said('phone_code_issued', by),
      said('phone_code_issued', restro, { replaced: true }),
      said('phone_code_issued', by, { replaced: true }),
      added,
      ended('removed'),
      said('phone_code_issued', by),
      added,
      ended('person_left'),
    ])
  })

  describe('what ends a phone', () => {
    it('somebody who may manage the person ends one, and the others go on', async () => {
      const who = await somebody()
      const phone = await phoneOf(who)
      const other = await phoneOf(who)
      const end = { type: 'phone.end', phoneId: phone.phoneId } as const
      const weaker = await world.person([small, first])
      expect(await world.run(end, weaker.as)).toMatchObject(refused('permission_denied'))
      const signedInAt = new Date(Date.now() - 20 * 60_000)
      expect(await world.run(end, owner.as, { signedInAt })).toMatchObject(refused('sign_in_again'))
      expect(await live(phone)).toBe(true)
      await world.accepted(end, owner.as)
      await world.accepted(end, owner.as)
      expect(await live(phone)).toBe(false)
      expect(await live(other)).toBe(true)
      expect((await logOf(who)).filter(({ to_state }) => to_state === 'own_phone_ended')).toEqual([
        {
          kind: 'staff.changed',
          to_state: 'own_phone_ended',
          venue_id: first,
          details: {
            staffMemberId: who.id,
            phoneId: phone.phoneId,
            device: 'iPhone',
            givenBy: owner.id,
          },
        },
      ])
    })

    it('its alerts stop with it', async () => {
      const giver = await world.person([managing, null])
      const alertsOf = async (userId: string) =>
        (
          await world.owner.query<{ live: boolean }>(
            'select revoked_at is null as live from restro.push_subscriptions where user_id = $1',
            [userId],
          )
        ).rows
      const withAlerts = async () => {
        const phone = await phoneOf(await somebody(), giver.as)
        await world.owner.query(
          `insert into restro.push_subscriptions
             (tenant_id, user_id, endpoint_hash, endpoint, p256dh, auth, source, actor, job_id)
           values ($1, $2, $3, $4, $5, $6, 'restro', 'system', 'test-seed')`,
          [
            world.tenantId,
            phone.userId,
            randomUUID().replaceAll('-', '').repeat(2),
            `https://push.example/${phone.phoneId}`,
            'p'.repeat(60),
            'a'.repeat(22),
          ],
        )
        return phone
      }
      const removed = await withAlerts()
      const outgrown = await withAlerts()
      await world.accepted({ type: 'phone.end', phoneId: removed.phoneId }, owner.as)
      expect(await alertsOf(removed.userId)).toEqual([{ live: false }])
      expect(await alertsOf(outgrown.userId)).toEqual([{ live: true }])
      await agreeing({ type: 'staff.archive', staffMemberId: giver.id }, 1, [outgrown])
      expect(await alertsOf(outgrown.userId)).toEqual([{ live: false }])
    })

    it('stays while both have the same stored role, whatever else changes', async () => {
      const role = await world.role([...MANAGING, 'records.night', 'records.money'])
      const giver = await world.person([role, first])
      const who = await world.withoutAccount([role, first])
      const phone = await phoneOf(who, giver.as)
      const third = await somebody()
      await world.accepted(
        {
          type: 'staff.give_role',
          staffMemberId: third.id,
          roleId: small,
          where: [second as never],
        },
        owner.as,
      )
      expect(await live(phone)).toBe(true)
    })

    describe('somebody ends one of their own', () => {
      const mine = ({ passkeyId }: { readonly passkeyId: string }) =>
        ({ type: 'phone.end_mine', passkeyId }) as const

      it('with what they added from it, and the Log says so where they work', async () => {
        const who = await world.withoutAccount([managing, first])
        const phone = await phoneOf(who)
        const as = await signedInOn(phone)
        const next = await phoneOf(who, as)
        const apart = await phoneOf(who)
        expect(await world.runWide(mine(phone), as)).toMatchObject({
          status: 'accepted',
          details: { ended: 2 },
        })
        for (const ended of [phone, next]) expect(await live(ended)).toBe(false)
        expect(await live(apart)).toBe(true)
        const ends = (await logOf(who)).filter(({ to_state }) => to_state === 'own_phone_ended')
        expect(ends.map(({ venue_id, details }) => [venue_id, details.phoneId]).toSorted()).toEqual(
          [phone, next]
            .flatMap(({ phoneId }) => [
              [first, phoneId],
              [null, phoneId],
            ])
            .toSorted(),
        )
        expect(await world.runWide(mine(phone), as)).toMatchObject(refused('phone_missing'))
      })

      it('needs no permission, and is nobody else’s to end: not even the giver’s', async () => {
        const phone = await phoneOf(await somebody())
        const other = await phoneOf(await somebody())
        const as = await signedInOn(other)
        for (const actor of [as, owner.as]) {
          expect(await world.runWide(mine(phone), actor)).toMatchObject(refused('phone_missing'))
        }
        expect(await live(phone)).toBe(true)
        expect(await world.runWide(mine(other), as)).toMatchObject({ status: 'accepted' })
      })

      it('only after signing in lately, and never as Restro’s team', async () => {
        const phone = await phoneOf(await somebody())
        const as = await signedInOn(phone)
        const signedInAt = new Date(Date.now() - 20 * 60_000)
        expect(await world.runWide(mine(phone), as, { signedInAt })).toMatchObject(
          refused('sign_in_again'),
        )
        const team = { ...(await world.operator()), userId: phone.userId }
        expect(await world.runWide(mine(phone), team)).toMatchObject(
          refused('own_sign_in_required'),
        )
        expect(await live(phone)).toBe(true)
      })
    })

    it('the Log says a code made on one’s own phone came from there, and not from its giver', async () => {
      const who = await world.withoutAccount([managing, first])
      const phone = await phoneOf(who)
      const as = await signedInOn(phone)
      await phoneOf(who, as)
      await codeFor(who, as)
      const other = await somebody()
      await phoneOf(other, as)
      await world.accepted({ type: 'phone.end', phoneId: phone.phoneId }, owner.as)
      const log = await logOf(who)
      for (const { details } of log) expect(details.givenBy).toBe(owner.id)
      const steps = log.map(({ to_state, details }) => [to_state, details.ownPhone === true])
      // The two end at once, in no order of their own.
      expect(steps.toSorted()).toEqual(
        [
          ['phone_code_issued', false],
          ['own_phone_added', false],
          ['own_phone_ended', false],
          ['phone_code_issued', true],
          ['own_phone_added', true],
          ['phone_code_issued', true],
          ['own_phone_ended', true],
          ['phone_code_cancelled', true],
        ].toSorted(),
      )
      // Somebody else's, made from the same phone, is theirs to have given.
      for (const { details } of await logOf(other)) {
        expect(details).toMatchObject({ givenBy: who.id })
        expect(details).not.toHaveProperty('ownPhone')
      }
      const read = await readLog(world.app, {
        tenantId: world.tenantId,
        venueId: first,
        actor: owner.as,
      })
      if (!read.ok) throw new Error(read.code)
      expect(read.page.rows[0]?.setUp).toMatchObject({
        step: 'phone_code_cancelled',
        ownPhone: true,
      })
    })

    describe('the Log’s line about a passkey of somebody’s own account', () => {
      const passkey = (device: 'Mac' | null) => ({
        credentialId: randomUUID(),
        publicKey: 'a-key',
        counter: 0,
        transports: [],
        rpId: 'localhost',
        device,
        copyable: false,
        copied: false,
      })
      const change = (
        what: MyPasskeyChange,
        actor: Parameters<typeof applyMyPasskey>[2]['actor'],
        signedInAt = new Date(),
        { organizations = [world.tenantId], tellTeam = told } = {},
      ) =>
        applyMyPasskey(world.app, what, {
          actor,
          organizations,
          signedInAt,
          jobId: `req-${randomUUID()}`,
          tellTeam,
        })
      /** What was queued for Restro’s team. */
      const news: unknown[] = []
      const told = async (_queue: unknown, one: unknown) => void news.push(one)
      const keysOf = async (userId: string) =>
        (
          await world.owner.query<{ id: string; live: boolean }>(
            'select id, revoked_at is null as live from restro.auth_passkey where user_id = $1',
            [userId],
          )
        ).rows
      const linesOf = async (who: { readonly id: string }) =>
        (await world.logOf('staffMemberId', who.id))
          .filter(({ to_state }) => /^passkey_/.test(to_state))
          .map(({ venue_id, to_state, details }) => ({ venue_id, to_state, details }))

      it('is the organisation’s, and every venue’s they work at', async () => {
        const who = await world.person([small, first])
        const done = { status: 'accepted' }
        expect(await change({ type: 'add', passkey: passkey('Mac') }, who.as)).toMatchObject(done)
        const [key] = await keysOf(who.userId)
        const remove = { type: 'remove', passkeyId: key?.id ?? '', alertsHere: null } as const
        expect(await change(remove, who.as)).toMatchObject(done)
        expect(await keysOf(who.userId)).toEqual([{ id: key?.id, live: false }])
        expect(await change(remove, who.as)).toMatchObject(refused('phone_missing'))
        const at = (step: string, device: string | null) =>
          [null, first].map((venue_id) => ({
            venue_id,
            to_state: step,
            details: { staffMemberId: who.id, device },
          }))
        expect(await linesOf(who)).toEqual([
          ...at('passkey_added', 'Mac'),
          ...at('passkey_removed', 'Mac'),
        ])
        const read = await readLog(world.app, {
          tenantId: world.tenantId,
          venueId: first,
          actor: owner.as,
        })
        if (!read.ok) throw new Error(read.code)
        expect(read.page.rows[1]?.setUp).toEqual({
          step: 'passkey_added',
          device: 'Mac',
          giver: null,
          ownPhone: false,
          why: null,
          replaced: false,
        })
      })

      it('tells Restro’s team of an account of the team, in the same step, and of no other', async () => {
        const club = await world.person([small, first])
        const team = await world.person([small, first])
        const grant = (revoked: string) =>
          world.owner.query(
            `insert into restro.operators (user_id, granted_by, revoked_at) values ($1, 'test', ${revoked})`,
            [team.userId],
          )
        const drop = () =>
          world.owner.query('delete from restro.operators where user_id = $1', [team.userId])
        const add = () => ({ type: 'add', passkey: passkey('Mac') }) as const
        news.length = 0
        expect(await change(add(), club.as)).toMatchObject({ status: 'accepted' })
        await grant('now()')
        expect(await change(add(), team.as)).toMatchObject({ status: 'accepted' })
        expect(news).toEqual([])
        await drop()
        await grant('null')
        try {
          // Where the message can't be queued the passkey is as it was.
          const before = await keysOf(team.userId)
          const broken = async () => {
            throw new Error('no queue')
          }
          await expect(change(add(), team.as, new Date(), { tellTeam: broken })).rejects.toThrow(
            'no queue',
          )
          expect(await keysOf(team.userId)).toEqual(before)

          // The team's accounts work in no organisation, as a rule.
          const nowhere = { organizations: [] }
          expect(await change(add(), team.as, new Date(), nowhere)).toMatchObject({
            status: 'accepted',
          })
          const [key] = (await keysOf(team.userId)).filter(({ live }) => live)
          const remove = { type: 'remove', passkeyId: key?.id ?? '', alertsHere: null } as const
          expect(await change(remove, team.as, new Date(), nowhere)).toMatchObject({
            status: 'accepted',
          })
          expect(await change(remove, team.as, new Date(), nowhere)).toMatchObject(
            refused('phone_missing'),
          )
          const one = { userId: team.userId, device: 'Mac', at: expect.any(String) }
          expect(news).toEqual([
            { ...one, step: 'added' },
            { ...one, step: 'removed' },
          ])
        } finally {
          await drop()
        }
      })

      it('is nobody’s who doesn’t work here, and asks for a fresh sign-in of their own', async () => {
        const who = await world.person([small, first])
        const signedInAt = new Date(Date.now() - 20 * 60_000)
        const added = { type: 'add', passkey: passkey(null) } as const
        expect(await change(added, who.as, signedInAt)).toMatchObject(refused('sign_in_again'))
        expect(await change(added, await world.operator())).toMatchObject(
          refused('own_sign_in_required'),
        )
        expect(await keysOf(who.userId)).toEqual([])
        await world.accepted({ type: 'staff.archive', staffMemberId: who.id }, owner.as)
        expect(await change(added, who.as)).toMatchObject({ status: 'accepted' })
        expect(await keysOf(who.userId)).toHaveLength(1)
        expect(await linesOf(who)).toEqual([])
      })
    })

    describe('what was set up from it goes with it', () => {
      /** Somebody who may add phones, signed in on a phone the owner gave them. */
      const onPhone = async () => {
        const who = await world.withoutAccount([managing, first])
        const phone = await phoneOf(who)
        return { who, phone, as: await signedInOn(phone) }
      }
      const removing = ({ phoneId }: { readonly phoneId: `pn_${string}` }) =>
        world.accepted({ type: 'phone.end', phoneId }, owner.as)

      it('the phones its person added for themselves from it, and so on down the line', async () => {
        const { who, phone, as } = await onPhone()
        const next = await phoneOf(who, as)
        const last = await phoneOf(who, await signedInOn(next))
        const apart = await phoneOf(who)
        expect(
          await one(
            'select given_by, given_from from restro.person_phones where id = $1',
            last.phoneId,
          ),
        ).toEqual({ given_by: owner.id, given_from: next.passkeyId })
        expect(await removing(phone)).toMatchObject({ ended: 3 })
        for (const ended of [phone, next, last]) expect(await live(ended)).toBe(false)
        expect(await live(apart)).toBe(true)
        const ends = (await logOf(who)).filter(({ to_state }) => to_state === 'own_phone_ended')
        expect(ends.map(({ details }) => details.phoneId).toSorted()).toEqual(
          [phone, next, last].map(({ phoneId }) => phoneId).toSorted(),
        )
      })

      it('only down the line: the phone it was added from stays', async () => {
        const { who, phone, as } = await onPhone()
        const next = await phoneOf(who, as)
        await removing(next)
        expect(await live(next)).toBe(false)
        expect(await live(phone)).toBe(true)
      })

      it('a code made from it, for whomever it was', async () => {
        const { who, phone, as } = await onPhone()
        const colleague = await somebody()
        const own = await codeFor(who, as)
        const theirs = await codeFor(colleague, as)
        const apart = await codeFor(await somebody())
        await removing(phone)
        for (const code of [own, theirs]) {
          expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'cancelled' })
          expect(await asPhone(trying(code))).toMatchObject(refused('code_expired'))
          expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
        }
        expect(await codeRow(apart.codeId)).toMatchObject({ end_reason: null })
        expect((await logOf(colleague)).at(-1)).toMatchObject({
          to_state: 'phone_code_cancelled',
          details: { givenBy: who.id },
        })
      })

      it('a code made from a phone that was added from it', async () => {
        const { who, phone, as } = await onPhone()
        const next = await phoneOf(who, as)
        const code = await codeFor(await somebody(), await signedInOn(next))
        await removing(phone)
        expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'cancelled' })
      })

      it('a code waiting for the same person, whoever made it', async () => {
        const { who, phone } = await onPhone()
        const code = await codeFor(who)
        await removing(phone)
        expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'cancelled' })
      })

      it('not a phone given from it to somebody else', async () => {
        const { phone, as } = await onPhone()
        const theirs = await phoneOf(await somebody(), as)
        await removing(phone)
        expect(await live(theirs)).toBe(true)
      })

      it('the same when whoever gave the first now holds less', async () => {
        const giver = await world.person([managing, null])
        const who = await world.withoutAccount([managing, first])
        const phone = await phoneOf(who, giver.as)
        const as = await signedInOn(phone)
        const next = await phoneOf(who, as)
        const code = await codeFor(await somebody(), as)
        await agreeing({ type: 'staff.archive', staffMemberId: giver.id }, 2, [phone, next])
        expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'cancelled' })
      })

      it('a code made as its phone ends is no good either', async () => {
        const { phone, as } = await onPhone()
        const code = await codeFor(await somebody(), as)
        // What a code is that was saved a moment after the phone's end had looked for codes.
        await world.owner.query('update restro.auth_passkey set revoked_at = now() where id = $1', [
          phone.passkeyId,
        ])
        expect(await asPhone(trying(code))).toMatchObject(refused('code_expired'))
        expect(await asPhone(saving(code, newAccount()))).toMatchObject(refused('code_expired'))
        // And nobody makes a new one from a phone that has ended.
        expect(await world.run(issuing(await somebody()), as)).toMatchObject(
          refused('own_session_required'),
        )
      })
    })

    describe('the phone of somebody with no role left', () => {
      const withNoRole = async () => {
        const who = await world.withoutAccount([small, first])
        const phone = await phoneOf(who)
        await world.accepted(
          {
            type: 'staff.end_role',
            staffMemberId: who.id,
            roleId: small,
            where: [first as `vn_${string}`],
          },
          owner.as,
        )
        expect(await live(phone)).toBe(true)
        return { type: 'phone.end', phoneId: phone.phoneId } as const
      }

      it('is ended by somebody who adds phones everywhere, from any venue', async () => {
        const end = await withNoRole()
        await world.accepted(end, owner.as, { venueId: second })
        expect(await live(end)).toBe(false)
      })

      it('is ended by somebody who holds what the last role held, at its venue', async () => {
        const end = await withNoRole()
        const manager = await world.person([managing, first])
        const elsewhereOnly = await world.person([managing, second])
        expect(await world.run(end, elsewhereOnly.as, { venueId: second })).toMatchObject(
          refused('staff_missing'),
        )
        const less = await world.person([await world.role(['people.phone']), first])
        expect(await world.run(end, less.as)).toMatchObject(refused('permission_denied'))
        const without = await world.person([small, first])
        expect(await world.run(end, without.as)).toMatchObject(refused('permission_denied'))
        expect(await live(end)).toBe(true)
        await world.accepted(end, manager.as)
        expect(await live(end)).toBe(false)
      })
    })

    it('not a phone of another organisation', async () => {
      const boss = await elsewhere.everywhere('owner')
      const phone = await phoneOf(await somebody())
      expect(
        await elsewhere.run({ type: 'phone.end', phoneId: phone.phoneId }, boss.as),
      ).toMatchObject(refused('phone_missing'))
      expect(await live(phone)).toBe(true)
    })

    it('the person leaves: their phones and a waiting code end with the rest', async () => {
      const who = await somebody()
      const phone = await phoneOf(who)
      const code = await codeFor(who)
      await world.accepted({ type: 'staff.archive', staffMemberId: who.id }, owner.as)
      const left = (await world.logOf('staffMemberId', who.id)).find(
        ({ to_state }) => to_state === 'archived',
      )
      expect(left?.details).toMatchObject({ signIn: 'ended', ownPhonesEnded: 1 })
      expect(await live(phone)).toBe(false)
      expect(await codeRow(code.codeId)).toMatchObject({ end_reason: 'cancelled' })
    })

    it('the account is unlinked: the phones end, and it can’t be linked again', async () => {
      const who = await somebody()
      const phone = await phoneOf(who)
      const link = { type: 'staff.link_account', staffMemberId: who.id } as const
      await world.accepted({ ...link, userId: null }, owner.as)
      expect(await live(phone)).toBe(false)
      const other = await somebody()
      for (const staffMemberId of [who.id, other.id]) {
        expect(
          await world.run({ ...link, staffMemberId, userId: phone.userId }, owner.as),
        ).toMatchObject(refused('account_unknown'))
      }
      // The next phone makes a new account.
      expect((await phoneOf(who)).userId).not.toBe(phone.userId)
    })

    it('an account nobody’s phones have any more is nobody’s to make an owner of', async () => {
      const who = await somebody()
      const phone = await phoneOf(who)
      await world.accepted(
        { type: 'staff.link_account', staffMemberId: who.id, userId: null },
        owner.as,
      )
      expect(
        await world.runWide(
          { type: 'owner.add', userId: phone.userId, displayName: 'Test person' },
          owner.as,
        ),
      ).toMatchObject({ status: 'refused' })
    })

    it('the giver holds less than the person by now, whatever changed it', async () => {
      const role = await world.role([...MANAGING])
      const giver = await world.person([role, null])
      const mine = await somebody()
      const phone = await phoneOf(mine, giver.as)
      // A change that leaves the giver with as much ends nothing.
      const spare = await world.role(['calls.see'])
      const give = { type: 'staff.give_role', staffMemberId: giver.id, roleId: spare } as const
      await world.accepted({ ...give, where: [first as `vn_${string}`] }, owner.as)
      expect(await live(phone)).toBe(true)
      // The person is given more.
      const more = await world.role(['menu.item_price'])
      const giving = {
        type: 'staff.give_role',
        staffMemberId: mine.id,
        roleId: more,
        where: [second as `vn_${string}`],
      } satisfies ServiceCommand
      await agreeing(giving, 1, [phone])
      expect((await logOf(mine)).at(-1)).toMatchObject({
        to_state: 'own_phone_ended',
        details: { givenBy: giver.id },
      })
    })

    it('the giver leaves, loses a role, or stops being an owner', async () => {
      const giver = await world.person([managing, null])
      const phone = await phoneOf(await somebody(), giver.as)
      await agreeing({ type: 'staff.archive', staffMemberId: giver.id }, 1, [phone])

      const narrowed = await world.person([managing, null])
      const theirs = await phoneOf(await somebody(), narrowed.as)
      const ending = {
        type: 'staff.end_role',
        staffMemberId: narrowed.id,
        roleId: managing,
        where: 'organization',
      } satisfies ServiceCommand
      await agreeing(ending, 1, [theirs])

      const boss = await world.everywhere('owner')
      const given = await phoneOf(await somebody(), boss.as)
      const removed = await world.runWide(
        { type: 'owner.remove', staffMemberId: boss.id },
        owner.as,
      )
      expect(removed).toMatchObject({ status: 'accepted' })
      expect(await live(given)).toBe(false)
    })

    it('a phone Restro’s team added stays, whoever changes', async () => {
      const team = await world.operator()
      const who = await somebody()
      const phone = await phoneOf(who, team)
      await world.accepted(
        {
          type: 'staff.give_role',
          staffMemberId: who.id,
          roleId: await world.role(['menu.item_price']),
          where: [first as `vn_${string}`],
        },
        owner.as,
      )
      expect(await live(phone)).toBe(true)
      expect((await logOf(who)).map(({ details }) => details.givenBy)).toEqual(['restro', 'restro'])
    })

    it('a phone somebody adds for themselves is given by whoever gave them the first', async () => {
      const giver = await world.person([managing, null])
      const who = await world.withoutAccount([managing, first])
      const phone = await phoneOf(who, giver.as)
      const self = await signedInOn(phone)
      const next = await phoneOf(who, self)
      expect(
        await one(
          'select given_by, given_from from restro.person_phones where id = $1',
          next.phoneId,
        ),
      ).toEqual({ given_by: giver.id, given_from: phone.passkeyId })
      // From a session that no live phone made, there is nobody whose word the new one could have.
      const other = { ...self, sessionId: `sess-${randomUUID()}` }
      expect(await world.run(issuing(who), other)).toMatchObject(refused('own_session_required'))
      await agreeing({ type: 'staff.archive', staffMemberId: giver.id }, 2, [phone, next])
    })

    it('a change is not made, and nothing of it stays, until those very phones are agreed to', async () => {
      const role = await world.role([...MANAGING])
      const giver = await world.person([role, null])
      const swapped = await phoneOf(await somebody(), giver.as)
      const code = await codeFor(await somebody(), giver.as)
      await phoneOf(await somebody(), giver.as)
      const save = {
        type: 'role.save',
        roleId: role,
        version: 1,
        add: [],
        remove: ['tonight.see'],
      } satisfies ServiceCommand
      const held = () =>
        one<{ version: number; permissions: string[] }>(
          'select version, permissions from restro.roles where id = $1',
          role,
        )
      const agreed = await askedAbout(save, 2)
      // One is removed and another added meanwhile: still two, and not the two agreed to.
      await world.accepted({ type: 'phone.end', phoneId: swapped.phoneId }, owner.as)
      const added = await phoneOf(await somebody(), giver.as)
      const now = await askedAbout({ ...save, endsPhones: agreed }, 2)
      expect(now).not.toBe(agreed)
      expect(await live(added)).toBe(true)
      expect(await held()).toMatchObject({ version: 1 })
      expect((await held())?.permissions).toContain('tonight.see')
      expect(await codeRow(code.codeId)).toMatchObject({ end_reason: null })
      const saved = await world.run({ ...save, endsPhones: now }, owner.as)
      expect(saved).toMatchObject({ status: 'accepted', details: { ownPhonesEnded: 2 } })
      expect((await held())?.permissions).not.toContain('tonight.see')
    })
  })

  it('a change of nobody’s permissions ends no phone that had outgrown its giver before, and never asks', async () => {
    const role = await world.role([...MANAGING])
    const giver = await world.person([role, null])
    const phone = await phoneOf(await somebody(), giver.as)
    const other = await somebody()
    await phoneOf(other)
    // Behind every command's back, so that none has asked about it yet.
    await world.owner.query(
      "update restro.roles set permissions = array_remove(permissions, 'tonight.see') where id = $1",
      [role],
    )
    const staffMemberId = other.id as `sm_${string}`
    const commands: ServiceCommand[] = [
      { type: 'staff.rename', staffMemberId, displayName: 'New name' },
      { type: 'pin.reset', staffMemberId },
      { type: 'pin.reset_many', staffMemberIds: [staffMemberId] },
      { type: 'pin.reveal', staffMemberIds: [staffMemberId] },
      { type: 'staff.link_telegram', staffMemberId, telegramUserId: null },
      { type: 'staff.link_account', staffMemberId, userId: null },
      { type: 'staff.add', displayName: 'Somebody new', roleId: small },
      { type: 'role.duplicate', fromRoleId: small, name: 'Another copy' },
    ]
    for (const command of commands) {
      await world.accepted(command, owner.as)
      expect(await live(phone), command.type).toBe(true)
    }
    // The next one that does change them asks.
    await agreeing(
      { type: 'staff.give_role', staffMemberId, roleId: managing, where: 'organization' },
      1,
      [phone],
    )
  })

  describe('what the settings read', () => {
    const reading = async (who: { readonly id: string }, by: Actor = owner.as, venueId = first) =>
      readPersonPermissions(world.app, {
        tenantId: world.tenantId,
        venueId,
        actor: by,
        staffMemberId: who.id,
      })
    const person = async (...args: Parameters<typeof reading>) => {
      const read = await reading(...args)
      if (!read.ok) throw new Error(read.code)
      return read.person
    }
    const team = async (by: Actor, venueId = first) => {
      const read = await readStaffSettings(world.app, {
        tenantId: world.tenantId,
        venueId,
        actor: by,
      })
      if (!read.ok) throw new Error(read.code)
      return read.settings
    }

    it('shows a person’s live phones, the newest first, with who gave each', async () => {
      const giver = await world.person([managing, null])
      const who = await somebody()
      const older = await phoneOf(who, giver.as)
      const gone = await phoneOf(who)
      const newer = await phoneOf(who, await world.operator())
      await world.accepted({ type: 'phone.end', phoneId: gone.phoneId }, owner.as)
      const names = await one<{ name: string }>(
        'select display_name as name from restro.staff_members where id = $1',
        giver.id,
      )
      const read = await person(who)
      expect(read).toMatchObject({ ownAccount: false, mayAddPhone: true, mayEndPhone: true })
      expect(read.phones.map(({ id, givenBy }) => ({ id, givenBy }))).toEqual([
        { id: newer.phoneId, givenBy: 'restro' },
        { id: older.phoneId, givenBy: { name: names?.name } },
      ])
      expect(read.phones[0]).toMatchObject({ device: 'iPhone', addedAt: expect.any(Date) })
      expect(JSON.stringify(read)).not.toContain(PHONE_ACCOUNT_EMAIL_DOMAIN)
      expect(JSON.stringify(read)).not.toContain(older.passkeyId)
    })

    it('names a giver only to somebody who sees them', async () => {
      const giver = await world.person([managing, second], [managing, first])
      const who = await somebody()
      await phoneOf(who, giver.as)
      const here = await world.person([managing, first])
      expect((await person(who, here.as)).phones[0]?.givenBy).toEqual({ name: expect.any(String) })
      // The person works nowhere any more and the giver only at the other venue: the phone stays.
      await world.accepted({ type: 'staff.unassign', staffMemberId: who.id }, owner.as)
      const leaving = {
        type: 'staff.end_role',
        staffMemberId: giver.id,
        roleId: managing,
        where: [first as `vn_${string}`],
      } satisfies ServiceCommand
      await world.accepted(leaving, owner.as)
      expect((await person(who, here.as)).phones).toMatchObject([{ givenBy: null }])
      expect((await person(who)).phones).toMatchObject([{ givenBy: { name: expect.any(String) } }])
    })

    it('offers nothing to somebody who may not do it', async () => {
      const who = await somebody()
      await phoneOf(who)
      const nothing = { mayAddPhone: false, mayEndPhone: false }
      const looking = await world.person([await world.role(['people.see']), first])
      expect(await person(who, looking.as)).toMatchObject(nothing)
      const senior = await world.withoutAccount([await world.role(['menu.item_price']), first])
      const manager = await world.person([managing, first])
      expect(await person(senior, manager.as)).toMatchObject({ mayChange: false, ...nothing })
      // At every venue they work at: one without the permission there can do neither.
      const both = await world.withoutAccount([small, first], [small, second])
      const seesBoth = await world.person(
        [managing, first],
        [await world.role(['people.see', 'tonight.see']), second],
      )
      expect(await person(both, seesBoth.as)).toMatchObject({ mayChange: true, ...nothing })
      // And what is offered is what the commands allow.
      expect(await world.run(issuing(both), seesBoth.as)).toMatchObject(
        refused('permission_denied'),
      )
    })

    it('offers somebody with an account of their own no code', async () => {
      const own = await world.person([small, first])
      expect(await person(own)).toMatchObject({
        ownAccount: true,
        mayAddPhone: false,
        mayEndPhone: true,
        phones: [],
      })
    })

    it('lists somebody with no role left to whoever may end the phone they still have', async () => {
      const who = await somebody()
      const phone = await phoneOf(who)
      await world.accepted({ type: 'staff.unassign', staffMemberId: who.id }, owner.as)
      const may = await world.person([
        await world.role(['people.see', 'people.phone', 'tonight.see']),
        first,
      ])
      const row = async () => (await team(may.as)).withoutRole.find(({ id }) => id === who.id)
      expect(await row()).toMatchObject({ removable: false, hasAccount: true, ownAccount: false })
      expect(await person(who, may.as)).toMatchObject({
        mayEndPhone: true,
        mayAddPhone: false,
        phones: [{ id: phone.phoneId }],
      })
      const looks = await world.person([await world.role(['people.see', 'tonight.see']), first])
      expect((await team(looks.as)).withoutRole.map(({ id }) => id)).not.toContain(who.id)
      expect(await reading(who, looks.as)).toEqual({ ok: false, code: 'staff_missing' })
      await world.accepted({ type: 'phone.end', phoneId: phone.phoneId }, may.as)
      expect(await row()).toBeUndefined()
      expect(await reading(who, may.as)).toEqual({ ok: false, code: 'staff_missing' })
    })

    it('says a person signs in on their own only while they have a phone', async () => {
      const who = await somebody()
      const row = async () => (await team(owner.as)).staff.find(({ id }) => id === who.id)
      const without = { hasAccount: false, ownAccount: false, hasPhone: false }
      expect(await row()).toMatchObject(without)
      const phone = await phoneOf(who)
      expect(await row()).toMatchObject({ hasAccount: true, ownAccount: false, hasPhone: true })
      await world.accepted({ type: 'phone.end', phoneId: phone.phoneId }, owner.as)
      expect(await row()).toMatchObject(without)
    })

    it('says what became of a code, to whoever may make one here', async () => {
      const state = (code: Code, by: Actor = owner.as, venueId = first) =>
        readPhoneCodeState(world.app, {
          tenantId: world.tenantId,
          venueId,
          actor: by,
          codeId: code.codeId,
        })
      const who = await somebody()
      const used = await codeFor(who)
      expect(await state(used)).toEqual({ ok: true, state: 'waiting' })
      await asPhone(saving(used, newAccount()))
      expect(await state(used)).toEqual({ ok: true, state: 'added' })
      const cancelled = await codeFor(who)
      await world.accepted({ type: 'phone.code_cancel', codeId: cancelled.codeId }, owner.as)
      expect(await state(cancelled)).toEqual({ ok: true, state: 'over' })
      const late = await codeFor(who)
      await world.owner.query(
        "update restro.person_phone_codes set expires_at = now() - interval '1 second' where id = $1",
        [late.codeId],
      )
      expect(await state(late)).toEqual({ ok: true, state: 'over' })
      expect(await state(late, owner.as, second)).toEqual({ ok: false, code: 'code_missing' })
      const looking = await world.person([await world.role(['people.see']), first])
      expect(await state(late, looking.as)).toEqual({ ok: false, code: 'permission_denied' })
      const boss = await elsewhere.everywhere('owner')
      expect(
        await readPhoneCodeState(elsewhere.app, {
          tenantId: elsewhere.tenantId,
          venueId: elsewhere.first,
          actor: boss.as,
          codeId: late.codeId,
        }),
      ).toEqual({ ok: false, code: 'code_missing' })
    })
  })

  it('no Log entry has a code, a key or an address', async () => {
    const { rows } = await world.owner.query<{ line: string }>(
      'select to_jsonb(l)::text as line from restro.log_entries l where tenant_id = any($1)',
      [[world.tenantId, elsewhere.tenantId]],
    )
    const all = rows.map(({ line }) => line).join('\n')
    expect(secrets.length).toBeGreaterThan(100)
    // A code of nine characters is looked for as the whole value it would be.
    expect(secrets.filter((secret) => all.includes(`"${secret}"`))).toEqual([])
    expect(all).not.toContain(PHONE_ACCOUNT_EMAIL_DOMAIN)
  })
})
