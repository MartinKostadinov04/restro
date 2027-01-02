// Whether the sign-in an internal request names still counts (RR-10): its own end, its account, and for
// one made with a passkey, the passkey (#1280).
import { randomUUID } from 'node:crypto'

import { PHONE_ACCOUNT_EMAIL_DOMAIN } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { sessionIsLive } from '../src/session-check'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  withOwnerClient,
} from './database'

allowSlowSetup()

describe.skipIf(!hasDatabase)('the sign-in an internal request names', () => {
  let db: TestDatabase
  let pool: DbPool

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-session-tests', max: 2 })
  })
  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  const query = (sql: string, values: unknown[]) =>
    withOwnerClient(db.ownerUrl, (client) => client.query(sql, values))
  const account = async (domain = 'example.test') => {
    const id = `acct-${randomUUID()}`
    await query('insert into restro.auth_user (id, name, email) values ($1, $2, $3)', [
      id,
      'A person',
      `${id}@${domain}`,
    ])
    return id
  }
  const passkeyOf = async (userId: string) => {
    const id = randomUUID()
    await query(
      `insert into restro.auth_passkey (id, user_id, credential_id, public_key, rp_id, copyable, copied)
       values ($1, $2, $1, 'key', 'localhost', true, true)`,
      [id, userId],
    )
    return id
  }
  const signIn = async (userId: string, passkeyId: string | null = null, lasts = '1 hour') => {
    const sessionId = `sess-${randomUUID()}`
    await query(
      `insert into restro.auth_session (id, token, user_id, expires_at, made_by, passkey_id)
       values ($1, $1, $2, now() + $3::interval, $4, $5)`,
      [sessionId, userId, lasts, passkeyId === null ? 'password' : 'passkey', passkeyId],
    )
    return { kind: 'user', userId, sessionId } as const
  }

  it('counts until it ends, and only for its own account', async () => {
    const actor = await signIn(await account())
    expect(await sessionIsLive(pool, actor)).toBe(true)
    expect(await sessionIsLive(pool, { ...actor, userId: await account() })).toBe(false)
    expect(await sessionIsLive(pool, { ...actor, sessionId: 'sess-none' })).toBe(false)
    expect(await sessionIsLive(pool, await signIn(await account(), null, '-1 second'))).toBe(false)
  })

  it('made with a passkey, it counts as long as the passkey', async () => {
    const userId = await account(PHONE_ACCOUNT_EMAIL_DOMAIN)
    const [ended, other] = [await passkeyOf(userId), await passkeyOf(userId)]
    const actor = await signIn(userId, ended)
    const onTheOther = await signIn(userId, other)
    expect(await sessionIsLive(pool, actor)).toBe(true)
    await query('update restro.auth_passkey set revoked_at = now() where id = $1', [ended])
    expect(await sessionIsLive(pool, actor)).toBe(false)
    expect(await sessionIsLive(pool, onTheOther)).toBe(true)
  })

  it('of an account made for somebody’s phones, it counts only with a passkey of that account', async () => {
    const userId = await account(PHONE_ACCOUNT_EMAIL_DOMAIN)
    expect(await sessionIsLive(pool, await signIn(userId))).toBe(false)
    const theirs = await passkeyOf(await account(PHONE_ACCOUNT_EMAIL_DOMAIN))
    expect(await sessionIsLive(pool, await signIn(userId, theirs))).toBe(false)
  })
})
