// The payment recovery's own alarm on Postgres (#1050), as the restro_app role: the two commands
// keep one open alert per organisation and phase, for Restro's team, on one of the organisation's
// venues, carrying the phase and the failure's codes only; the close ends it and logs it; and a
// recovery pass that starts with an empty memory (a restarted worker) reads the alert left open and
// closes it on the phase's first good pass. Which pass raises it is proved without a database in
// payment-recovery-isolation.test.ts.
import { randomUUID } from 'node:crypto'

import { newId, type VenueId } from '@restro/core'
import { provisionTenant, provisionVenue } from '@restro/core/apply'
import { applyService, type ServiceCommand, type ServiceContext } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { newRecoveryFailures, recoverPayments } from '../src/jobs/payment-recovery'
import type { JobQueue } from '../src/jobs/types'
import { createLogger } from '../src/logger'
import {
  allowSlowSetup,
  createTestDatabase,
  hasDatabase,
  type TestDatabase,
  testSlug,
  withOwnerClient,
} from './database'

allowSlowSetup()

describe.skipIf(!hasDatabase)("the payment recovery's alarm (#1050)", () => {
  let db: TestDatabase
  let pool: DbPool
  const tenantId = newId('tn')
  let venueId: VenueId
  let log: Awaited<ReturnType<typeof createLogger>>
  const queue: JobQueue = { send: async () => randomUUID() }

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  const worker = (): ServiceContext => ({
    tenantId,
    venueId,
    origin: 'worker',
    actor: { kind: 'system' },
    jobId: `payment-recovery-${tenantId}`,
  })
  const apply = async (command: Record<string, unknown>) =>
    (await applyService(pool, command as ServiceCommand, worker())).result

  const alertsOfPhase = (phase: string) =>
    query<{
      venue_id: string
      audience: string
      subject_id: string
      details: Record<string, unknown>
      done_at: Date | null
    }>(
      `select venue_id, audience, subject_id, details, done_at from restro.alerts
        where kind = 'payment_recovery_failing' and details ->> 'phase' = $1 order by raised_at`,
      [phase],
    )

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-recovery-alert', max: 4 })
    await provisionTenant(pool, { tenantId, name: 'Recovery club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Recovery club', $2)`,
      [tenantId, `recovery-${newId('tn').slice(3, 11)}`],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
    const venue = await provisionVenue(pool, tenantId, {
      name: 'Club Nova',
      slug: testSlug('recovery-alert'),
    })
    venueId = venue.id as VenueId
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  it("raises one alert per organisation and phase, for Restro's team, with the codes and nothing else", async () => {
    const failing = {
      type: 'payment_recovery.failing',
      phase: 'song_payments',
      types: ['DrizzleQueryError', 'DatabaseError'],
      codes: ['42702'],
    }
    expect(await apply(failing)).toMatchObject({
      status: 'accepted',
      details: { raised: true },
    })
    // A second ask while it is open adds nothing.
    expect(await apply(failing)).toMatchObject({
      status: 'accepted',
      details: { raised: false },
    })
    // Another phase has its own.
    expect(await apply({ ...failing, phase: 'probes' })).toMatchObject({
      details: { raised: true },
    })

    const raised = await alertsOfPhase('song_payments')
    expect(raised).toHaveLength(1)
    expect(raised[0]).toEqual({
      venue_id: venueId,
      audience: 'restro',
      subject_id: tenantId,
      details: {
        phase: 'song_payments',
        types: ['DrizzleQueryError', 'DatabaseError'],
        codes: ['42702'],
      },
      done_at: null,
    })
    const [entry] = await query<{ reason: string; details: Record<string, unknown> }>(
      `select reason, details from restro.log_entries
        where kind = 'alert.raised' and reason = 'payment_recovery_failing'
        order by seq limit 1`,
    )
    expect(entry).toMatchObject({
      reason: 'payment_recovery_failing',
      details: { phase: 'song_payments' },
    })

    // Closed by the phase's good pass, once; the other phase's stays open.
    expect(
      await apply({ type: 'payment_recovery.recovered', phase: 'song_payments' }),
    ).toMatchObject({ details: { closed: true } })
    expect(
      await apply({ type: 'payment_recovery.recovered', phase: 'song_payments' }),
    ).toMatchObject({ details: { closed: false } })
    expect((await alertsOfPhase('song_payments'))[0]?.done_at).toEqual(expect.any(Date))
    expect((await alertsOfPhase('probes'))[0]?.done_at).toBeNull()
    const [done] = await query<{ n: number }>(
      `select count(*)::int as n from restro.log_entries
        where kind = 'alert.done' and reason = 'payment_recovery_failing'`,
    )
    expect(done?.n).toBe(1)

    // Failing again after the close is a new alert.
    expect(await apply(failing)).toMatchObject({ details: { raised: true } })
    expect(await alertsOfPhase('song_payments')).toHaveLength(2)
  })

  it('closes, on the first good pass of a restarted worker, the alerts it left open', async () => {
    expect((await alertsOfPhase('probes'))[0]?.done_at).toBeNull()
    const summary = await recoverPayments(
      { pool, log, now: () => new Date(), queue },
      { providers: new Map() } as never,
      newRecoveryFailures(),
    )
    expect(summary.failed).toBe(0)
    for (const phase of ['probes', 'song_payments']) {
      const rows = await alertsOfPhase(phase)
      expect(
        rows.every((row) => row.done_at !== null),
        phase,
      ).toBe(true)
    }
  })
})
