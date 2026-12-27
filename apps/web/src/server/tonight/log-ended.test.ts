// The Log's two reads of the chain (#1290) as the browser asks them: what `logAction` and
// `logEndedAction` answer carries our own ids and names only, a line's number from another venue
// finds nothing, and a reader without the Log gets nothing. What counts as ended is core's
// (`stop-chain.test.ts`). Real Postgres as restro_app; skipped without a database.
import type pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import * as nightActions from '@/server/tonight/night-actions'

import { getPool } from '../db'
import { asked, seen } from '../security/attack-session'
import {
  removeOrgs,
  type SeededOrg,
  type SeededVenue,
  seedOrg,
} from '../security/tests/attack-world'
import { hasDatabase, openOwnerPool, useTestServerEnvironment } from '../test-database'

vi.mock('@/server/session', async () => (await import('../security/attack-session')).sessionModule)
vi.mock('next/cache', async () => (await import('../security/attack-session')).cacheModule)
vi.mock('next/headers', async () => (await import('../security/attack-session')).headersModule)
vi.mock('next-intl/server', async () => (await import('../security/attack-session')).intlModule)
vi.mock('@/server/jobs', async () => (await import('../security/attack-session')).jobsModule)
vi.mock('@/server/log', async () => (await import('../security/attack-session')).logModule)

describe.skipIf(!hasDatabase)('the payments a stop ended, as the browser asks for them', () => {
  let owner: pg.Pool
  let org: SeededOrg
  let mine: SeededVenue
  let theirs: SeededVenue
  let cause = 0

  const wrote = async (
    venue: SeededVenue,
    kind: string,
    fields: { paymentId?: string; to?: string; causeSeq?: number; reason?: string },
  ) => {
    const { rows } = await owner.query<{ seq: string }>(
      `insert into restro.log_entries
         (tenant_id, venue_id, service_date, kind, payment_id, from_state, to_state, reason,
          cause_seq, details, retention, source, actor, job_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'record', 'restro', 'system',
               'attack-seed') returning seq`,
      [
        org.tenantId,
        venue.id,
        venue.night,
        kind,
        fields.paymentId ?? null,
        fields.to === undefined ? null : 'held',
        fields.to ?? null,
        fields.reason ?? null,
        fields.causeSeq ?? null,
        JSON.stringify({ account: 'current', providerKind: 'sim-pay', noticeId: 'evt_secret_1' }),
      ],
    )
    return Number(rows[0]?.seq)
  }
  const askedBy = (userId: string, role: string) => {
    asked.person = { userId, tenantId: org.tenantId, role, sessionId: `s-${userId}` }
  }

  beforeAll(async () => {
    useTestServerEnvironment()
    owner = openOwnerPool()
    org = await seedOrg(getPool(), owner, 'CHAIN')
    ;[mine, theirs] = org.venues as [SeededVenue, SeededVenue]
    await owner.query(
      `update restro.payments set state = 'not_charged', settled_at = now(),
         provider_payment_ref = 'pi_secret_1', provider_account_ref = 'acct_secret_1'
       where id = $1`,
      [mine.payment],
    )
    cause = await wrote(mine, 'payment_account.removed', { reason: 'access_removed' })
    await wrote(mine, 'payment.state', {
      paymentId: mine.payment,
      to: 'not_charged',
      causeSeq: cause,
    })
  }, 60_000)

  beforeEach(() => {
    askedBy(org.ownerId, 'owner')
    seen.reset()
  })

  afterAll(async () => {
    await removeOrgs(owner, [org])
    await owner?.end()
  }, 60_000)

  it('lists them with our own ids alone, and so does the Log', async () => {
    const answer = await nightActions.logEndedAction({ venueId: mine.id, seq: cause })
    expect(answer).toMatchObject({ ok: true, rows: [{ paymentId: mine.payment }] })
    const log = await nightActions.logAction({ venueId: mine.id, day: mine.night, reach: cause })
    if (!log.ok) throw new Error(JSON.stringify(log))
    expect(log.log.rows.find((row) => row.seq === cause)?.stop?.ended?.total).toBe(1)
    expect(log.log.rows.find((row) => row.paymentId === mine.payment)?.why?.seq).toBe(cause)
    expect(JSON.stringify([answer, log])).not.toMatch(
      /evt_secret_1|pi_secret_1|acct_secret_1|sim-pay/,
    )
  })

  it('finds nothing for a line of another venue', async () => {
    expect(await nightActions.logEndedAction({ venueId: theirs.id, seq: cause })).toMatchObject({
      ok: true,
      rows: [],
    })
  })

  it('refuses a number that is no line, and a person who may not read the Log', async () => {
    for (const seq of [0, -1, 1.5, String(cause)]) {
      expect(await nightActions.logEndedAction({ venueId: mine.id, seq })).toMatchObject({
        ok: false,
      })
    }
    askedBy('us_nobody', 'member')
    expect(await nightActions.logEndedAction({ venueId: mine.id, seq: cause })).toMatchObject({
      ok: false,
    })
  })
})
