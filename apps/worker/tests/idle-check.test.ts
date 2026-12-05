// The idle check of a quiet POS connection in the worker (D192, #925) on Postgres: inside the
// venue's service hours a quiet connection is asked the connector's read-only probe and the answer
// feeds its breaker as any POS call's answer does. A good check is a good call and writes nothing;
// one failed check does not pause, the next comes 15–20 s later, and three failed checks over a
// minute pause by the breaker's existing rule; a refusal pauses at once; a probe that gets no turn
// records nothing; the simulated POS in production is never checked; nothing is checked outside
// the hours, after another good call, or while the breaker probes. The probes go to a fake
// connector: what a POS answers is the connector tests' business.
import {
  DEFAULT_ORDERING_SETTINGS,
  type IntegrationId,
  newId,
  type ProbeResult,
  type ServiceConnector,
  type VenueId,
} from '@restro/core'
import {
  createIntegration,
  mapBarsyVenue,
  provisionTenant,
  provisionVenue,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { BREAKER_CAUSES, IDLE_CHECK } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ConnectionBreakers } from '../src/jobs/breaker'
import { InstanceBudgets } from '../src/jobs/floor'
import { IdleChecks, idleCheckTargets, queueIdleChecks, runIdleCheck } from '../src/jobs/idle-check'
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

// Open Friday and Saturday 22:00, last orders 04:30, closing 05:30 (Sofia, the service day ends
// 07:00). Friday 2026-10-23 opens at 19:00Z (summer time) and closes at 02:30Z on Saturday.
const NIGHT = { opens: '22:00', lastOrders: '04:30', closes: '05:30' }
const HOURS = { ...DEFAULT_ORDERING_SETTINGS.serviceHours, fri: NIGHT, sat: NIGHT }
const IN_SERVICE = Date.parse('2026-10-23T21:00:00Z')
const LIVE: ProbeResult = { kind: 'answered', mode: 'live', degraded: null, fiscalDevice: null }
const DOWN: ProbeResult = { kind: 'unknown', reason: 'timed out' }
const S = 1000

describe.skipIf(!hasDatabase)('the idle check of a quiet connection', () => {
  let db: TestDatabase
  let pool: DbPool
  const tenantId = newId('tn')
  let log: Awaited<ReturnType<typeof createLogger>>
  let demo: { venueId: VenueId; integrationId: IntegrationId }
  let host = 0

  const query = <Row extends object = Record<string, unknown>>(
    sql: string,
    values: unknown[] = [],
  ) =>
    withOwnerClient(db.ownerUrl, async (client) => (await client.query(sql, values)).rows as Row[])

  /** The clock everything runs on; each test moves it. */
  let at = IN_SERVICE
  const sent: { name: string; data: object; startAfter: number | undefined }[] = []
  const queue = {
    async send(name: string, data: object, options?: { startAfter?: number | undefined }) {
      sent.push({ name, data, startAfter: options?.startAfter })
      return 'job'
    },
  }
  const env = () => ({ pool, log, now: () => new Date(at), queue })
  const ref = () => ({ tenantId, integrationId: demo.integrationId })

  /** A connector whose probe answers what the test says. */
  let answer: ProbeResult = LIVE
  let probes = 0
  const fake = {
    probe: async () => {
      probes += 1
      return answer
    },
  } as unknown as ServiceConnector
  let breakers: ConnectionBreakers
  let idle: IdleChecks
  const deps = (sim: { env: 'test' | 'production' } = { env: 'test' }) => ({
    sim: { ...sim, allowHosts: [] },
    budgets: new InstanceBudgets(),
    breakers,
    idle,
    connectorFor: () => fake,
    clock: () => 0,
    random: () => 0.5,
  })
  /** Runs the check due next: moves the clock to its time first. */
  const checkAtItsTime = () => {
    at = Math.max(at, idle.read(ref()).dueAt ?? at)
    return runIdleCheck(env(), ref(), deps())
  }

  const connectionPauses = () =>
    query<{ cause: string; lifted_at: Date | null }>(
      `select cause, lifted_at from restro.pauses where scope = 'connection' and target_id = $1`,
      [demo.integrationId],
    )
  /** Every row the worker could have written for this tenant. */
  const written = async () =>
    query<{ pauses: string; log: string; alerts: string; runs: string }>(
      `select (select count(*) from restro.pauses where tenant_id = $1)::text as pauses,
              (select count(*) from restro.log_entries where tenant_id = $1)::text as log,
              (select count(*) from restro.alerts where tenant_id = $1)::text as alerts,
              (select count(*) from restro.job_runs where tenant_id = $1)::text as runs`,
      [tenantId],
    )

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-idle-check-tests', max: 4 })
    await provisionTenant(pool, { tenantId, name: 'Idle club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Idle club', $2)`,
      [tenantId, `idle-${newId('tn').slice(3, 11)}`],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  beforeEach(async () => {
    // A fresh instance and venue per test, open on Friday night: no pause, no history.
    host += 1
    const integrationId = (
      await createIntegration(pool, tenantId, { kind: 'sim', host: `127.0.0.1:${9700 + host}` })
    ).id
    const venue = await provisionVenue(pool, tenantId, { name: 'Idle Bar', slug: testSlug('idle') })
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [venue.id, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    await upsertBarsyVenues(pool, tenantId, integrationId, [{ bid: 1, name: 'Idle Bar' }])
    expect((await mapBarsyVenue(pool, tenantId, integrationId, 1, venue.id)).ok).toBe(true)
    demo = { venueId: venue.id as VenueId, integrationId: integrationId as IntegrationId }
    at = IN_SERVICE
    sent.length = 0
    answer = LIVE
    probes = 0
    breakers = new ConnectionBreakers(() => 0.5)
    idle = new IdleChecks()
  })

  it('a good check feeds a good call, writes nothing, and the next comes a minute later', async () => {
    const before = await written()
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({ kind: 'checked', outcome: 'good' })
    expect(probes).toBe(1)
    expect(breakers.lastGoodAt(ref())).toBe(at)
    const state = await breakers.state(env(), ref())
    expect(state).toMatchObject({ open: null, failures: [], failingSince: null, nextProbeAt: null })
    expect(await written()).toEqual(before)
    // The breaker queued no probe of its own; the next idle check is a minute on (no jitter at 0.5).
    expect(sent).toEqual([{ name: 'connection-idle-check', data: ref(), startAfter: 60 }])
    expect(idle.read(ref()).dueAt).toBe(at + IDLE_CHECK.gapMs)
  })

  it('one failed check does not pause, and the next comes 15–20 s later', async () => {
    answer = DOWN
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({ kind: 'checked', outcome: 'bad' })
    expect(await connectionPauses()).toEqual([])
    const state = await breakers.state(env(), ref())
    expect(state.open).toBeNull()
    expect(state.failures).toEqual([at])
    const next = idle.read(ref()).dueAt ?? 0
    expect(next - at).toBeGreaterThanOrEqual(15 * S)
    expect(next - at).toBeLessThanOrEqual(20 * S)
    expect(sent.at(-1)).toMatchObject({ name: 'connection-idle-check', startAfter: 18 })
  })

  it('three failed checks over a minute pause the connection by the existing rule', async () => {
    answer = DOWN
    const started = at
    // The checks come 15–20 s apart (17.5 s at 0.5): the window decides once a minute has passed
    // with at least 3 attempts in it, not before.
    while (at - started < 60 * S) {
      expect(await checkAtItsTime()).toEqual({ kind: 'checked', outcome: 'bad' })
      if (at - started < 60 * S) expect(await connectionPauses()).toEqual([])
    }
    expect(probes).toBeGreaterThanOrEqual(3)
    expect(await connectionPauses()).toMatchObject([
      { cause: BREAKER_CAUSES.unreachable, lifted_at: null },
    ])
    // From here the pause's own probes run; the idle check stops.
    expect(await checkAtItsTime()).toEqual({ kind: 'stopped', reason: 'probing' })
    expect(sent.some((job) => job.name === 'connection-probe')).toBe(true)
  })

  it('a refusal pauses at once', async () => {
    answer = {
      kind: 'refused',
      refusal: { code: 'credentials', scope: 'login', line: null, detail: null },
    }
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'checked',
      outcome: 'refused',
    })
    expect(await connectionPauses()).toMatchObject([{ cause: 'credentials', lifted_at: null }])
    // From here the pause's own probes run; the idle check stops.
    expect(await checkAtItsTime()).toEqual({ kind: 'stopped', reason: 'probing' })
  })

  it('a probe that gets no turn is dropped and records nothing', async () => {
    // A definite busy says nothing of the connection: `probeOnce` takes it as no turn.
    answer = {
      kind: 'refused',
      refusal: { code: 'busy', scope: 'login', line: null, detail: null },
    }
    const before = await written()
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'checked',
      outcome: 'no_turn',
    })
    expect(probes).toBe(1)
    expect(breakers.lastGoodAt(ref())).toBeNull()
    const state = await breakers.state(env(), ref())
    expect(state).toMatchObject({ open: null, failures: [], failingSince: null })
    expect(idle.read(ref()).lastCheckAt).toBeNull()
    expect(await written()).toEqual(before)
  })

  it('never checks the simulated POS in production', async () => {
    expect(await runIdleCheck(env(), ref(), deps({ env: 'production' }))).toEqual({
      kind: 'skipped',
      reason: 'sim_in_production',
    })
    expect(probes).toBe(0)
    expect(
      await idleCheckTargets(pool, new Date(at), deps({ env: 'production' })),
    ).not.toContainEqual(ref())
    expect(await idleCheckTargets(pool, new Date(at), deps())).toContainEqual(ref())
  })

  it('checks nothing outside service hours, and the tick queues nothing then', async () => {
    // Friday 20:00 in Sofia, two hours before opening; Saturday 05:30, the closing.
    for (const iso of ['2026-10-23T17:00:00Z', '2026-10-24T02:30:00Z']) {
      at = Date.parse(iso)
      expect(await runIdleCheck(env(), ref(), deps())).toEqual({
        kind: 'stopped',
        reason: 'outside_hours',
      })
      expect(await idleCheckTargets(pool, new Date(at), deps())).not.toContainEqual(ref())
    }
    expect(probes).toBe(0)
  })

  it('checks nothing at a venue whose Ordering module is off', async () => {
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{modules}', $2::jsonb) where id = $1`,
      [demo.venueId, JSON.stringify({ ordering: false, reservations: true, song_requests: false })],
    )
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'stopped',
      reason: 'outside_hours',
    })
    expect(probes).toBe(0)
  })

  it('is skipped after another good call within the minute, and checks a minute after it', async () => {
    // An order's call succeeded 20 s ago.
    const callAt = at - 20 * S
    await breakers.record({ ...env(), now: () => new Date(callAt) }, ref(), {
      kind: 'call',
      ok: true,
      elapsedMs: 120,
    })
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'waiting',
      reason: 'recent_call',
      at: callAt + IDLE_CHECK.gapMs,
    })
    expect(probes).toBe(0)
    expect(sent.at(-1)).toMatchObject({ name: 'connection-idle-check', startAfter: 40 })
    expect(await checkAtItsTime()).toEqual({ kind: 'checked', outcome: 'good' })
    expect(probes).toBe(1)
  })

  it('never runs while the breaker probes the connection itself', async () => {
    await breakers.record(env(), ref(), { kind: 'refused', cause: 'credentials' })
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'stopped',
      reason: 'probing',
    })
    expect(probes).toBe(0)
    // A paused connection is not a target of the tick either.
    expect(await idleCheckTargets(pool, new Date(at), deps())).not.toContainEqual(ref())
  })

  it('the tick queues one check per connection, at its time, and a restart doubles none', async () => {
    expect(await queueIdleChecks(env(), deps())).toMatchObject({ queued: expect.any(Number) })
    const ours = () =>
      sent.filter(
        (job) =>
          job.name === 'connection-idle-check' &&
          (job.data as { integrationId: string }).integrationId === demo.integrationId,
      )
    expect(ours()).toEqual([{ name: 'connection-idle-check', data: ref(), startAfter: 60 }])
    // The next tick a little later asks for the same planned time (the queue keeps one per key).
    at += 10 * S
    await queueIdleChecks(env(), deps())
    expect(ours().at(-1)?.startAfter).toBe(50)
  })
})
