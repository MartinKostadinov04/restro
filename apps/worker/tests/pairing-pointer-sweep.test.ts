// The daily sweep of expired pairing pointers (#873; D153, D83) on Postgres, as restro_app: an
// expired `device-pairing:` row goes; a live one stays; another kind's expired row (Better Auth's
// own) stays. The job runs daily under its own name and logs a count, nothing else.
import { randomBytes } from 'node:crypto'

import { JOB_NAMES } from '@restro/core'
import {
  DEVICE_PAIRING_POINTER_PREFIX,
  PASSKEY_CHALLENGE_PREFIX,
  PHONE_CODE_POINTER_PREFIX,
} from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { jobs } from '../src/jobs'
import {
  pairingPointerSweep,
  SWEPT_PREFIXES,
  sweepExpiredPairingPointers,
} from '../src/jobs/pairing-pointer-sweep'
import type { WorkerContext } from '../src/jobs/types'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  SETUP_TIMEOUT_MS,
  type TestDatabase,
  withOwnerClient,
} from './database'

allowSlowSetup()

describe('the pairing pointer sweep, without a database (#873)', () => {
  it('runs daily, early morning, under its own name, on every worker', () => {
    expect(pairingPointerSweep.name).toBe(JOB_NAMES.pairingPointerSweep)
    expect(pairingPointerSweep.schedule).toEqual({ cron: '20 4 * * *', tz: 'Europe/Sofia' })
    expect(jobs).toContain(pairingPointerSweep)
  })

  it('matches its prefixes with LIKE, so none of them holds a LIKE wildcard', () => {
    expect(SWEPT_PREFIXES).toEqual(['device-pairing:', 'phone-code:', 'passkey-challenge:'])
    for (const prefix of SWEPT_PREFIXES) expect(prefix).not.toMatch(/[%_\\]/)
  })
})

describe.skipIf(!hasDatabase)('the pairing pointer sweep on Postgres (#873)', () => {
  let db: TestDatabase
  let pool: DbPool

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-pairing-sweep-tests', max: 2 })
  }, SETUP_TIMEOUT_MS)
  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  /** A verification row, as the owner writes it; its id. */
  const row = async (identifier: string, expiresIn: string) => {
    const id = `t_${randomBytes(8).toString('hex')}`
    await withOwnerClient(db.ownerUrl, (client) =>
      client.query(
        `insert into restro.auth_verification (id, identifier, value, expires_at)
         values ($1, $2, 'tn_test vn_test', now() + $3::interval)`,
        [id, identifier, expiresIn],
      ),
    )
    return id
  }
  const ids = () =>
    withOwnerClient(db.ownerUrl, async (client) =>
      (await client.query<{ id: string }>('select id from restro.auth_verification')).rows
        .map((found) => found.id)
        .sort(),
    )

  it("deletes only the expired pairing pointers, leaving live ones and Better Auth's own rows", async () => {
    const expired = await row(`${DEVICE_PAIRING_POINTER_PREFIX}ABC`, '-1 minute')
    const expiredToo = await row(`${DEVICE_PAIRING_POINTER_PREFIX}XYZ`, '-30 days')
    const live = await row(`${DEVICE_PAIRING_POINTER_PREFIX}DEF`, '5 minutes')
    const theirs = await row('reset-password:abc', '-1 day')
    const lookalike = await row('device-pairingABC', '-1 day')

    expect(await sweepExpiredPairingPointers(pool)).toBe(2)
    const left = await ids()
    expect(left).not.toContain(expired)
    expect(left).not.toContain(expiredToo)
    expect(left).toEqual([live, theirs, lookalike].sort())

    // A second run finds nothing more to do.
    expect(await sweepExpiredPairingPointers(pool)).toBe(0)
    expect(await ids()).toEqual(left)
  })

  it('takes the expired codes and challenges of a person’s own phone too (#1280)', async () => {
    await row(`${PHONE_CODE_POINTER_PREFIX}ABC`, '-1 minute')
    await row(`${PASSKEY_CHALLENGE_PREFIX}abc`, '-1 minute')
    const live = [
      await row(`${PHONE_CODE_POINTER_PREFIX}DEF`, '5 minutes'),
      await row(`${PASSKEY_CHALLENGE_PREFIX}def`, '5 minutes'),
    ]
    expect(await sweepExpiredPairingPointers(pool)).toBe(2)
    expect(await ids()).toEqual(expect.arrayContaining(live))
  })

  it('logs the count and nothing of the rows', async () => {
    const identifier = `${DEVICE_PAIRING_POINTER_PREFIX}GHJ`
    await row(identifier, '-1 hour')
    const said: { fields: unknown; message: string }[] = []
    const log = {
      info: (fields: unknown, message: string) => said.push({ fields, message }),
    }
    await pairingPointerSweep.handler([], { pool, log } as unknown as WorkerContext)
    expect(said).toEqual([{ fields: { swept: 1 }, message: 'expired pairing pointers swept' }])
    expect(JSON.stringify(said)).not.toContain('GHJ')
    expect(JSON.stringify(said)).not.toContain('tn_test')
  })
})
