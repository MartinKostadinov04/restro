// The connection breaker in the worker (#79; D120, D122 §6) on Postgres: a refusal of the login
// pauses the instance at once (one `pauses` row of scope `connection`, the breaker's state on it,
// a probe queued for its time); a worker restarted from the row neither lifts nor doubles the
// pause and probes no earlier than the row says; three good probes, never before a minute, lift
// it and the watch goes on; a pause Restro's team lifted by hand closes the breaker at the next
// probe; a minute of failed calls pauses it; the tick queues a probe for each paused connection.
// The probes go to a fake connector: what a POS answers is the connector tests' business.

import {
  type IntegrationId,
  newId,
  type ProbeResult,
  type ServiceConnector,
  type VenueId,
} from '@restro/core'
import { createIntegration, mapBarsyVenue, upsertBarsyVenues } from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { BREAKER, BREAKER_CAUSES } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ConnectionBreakers } from '../src/jobs/breaker'
import { judgeProbe, pausedConnections, runProbe } from '../src/jobs/connection'
import { InstanceBudgets } from '../src/jobs/floor'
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

const LIVE: ProbeResult = { kind: 'answered', mode: 'live', degraded: null, fiscalDevice: null }
const SECRET = 'hunter2-made-up-secret'

describe('judgeProbe', () => {
  it('is good only for a correct answer within 3 s', () => {
    expect(judgeProbe(LIVE, 200)).toEqual({ outcome: 'good', cause: null })
    expect(judgeProbe({ ...LIVE, mode: null }, 200).outcome).toBe('good')
    expect(judgeProbe(LIVE, BREAKER.probeBudgetMs + 1).outcome).toBe('bad')
    expect(judgeProbe({ ...LIVE, degraded: true }, 200).outcome).toBe('bad')
    expect(judgeProbe({ kind: 'unknown', reason: 'timed out' }, 200).outcome).toBe('bad')
  })

  it('takes training mode, a fiscal device out and a refusal as refusals', () => {
    expect(judgeProbe({ ...LIVE, mode: 'training' }, 200)).toEqual({
      outcome: 'refused',
      cause: 'training_mode',
    })
    expect(judgeProbe({ ...LIVE, fiscalDevice: 'fault' }, 200)).toEqual({
      outcome: 'refused',
      cause: 'fiscal_device',
    })
    expect(
      judgeProbe(
        {
          kind: 'refused',
          refusal: { code: 'credentials', scope: 'login', line: null, detail: null },
        },
        200,
      ),
    ).toEqual({ outcome: 'refused', cause: 'credentials' })
  })
})

describe.skipIf(!hasDatabase)('the connection breaker', () => {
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

  /** The clock the breaker runs on; each test moves it. */
  let at = 0
  const sent: { name: string; data: object; startAfter: number | undefined }[] = []
  const queue = {
    async send(name: string, data: object, options?: { startAfter?: number | undefined }) {
      sent.push({ name, data, startAfter: options?.startAfter })
      return 'job'
    },
  }
  const env = () => ({ pool, log, now: () => new Date(at), queue })
  const ref = () => ({ tenantId, integrationId: demo.integrationId })
  const policy = { env: 'test', allowHosts: [] } as const

  /** A connector whose probe answers what the test says. */
  let answer: ProbeResult = LIVE
  let probes = 0
  const fake = {
    probe: async () => {
      probes += 1
      return answer
    },
  } as unknown as ServiceConnector
  const deps = (breakers: ConnectionBreakers) => ({
    sim: policy,
    budgets: new InstanceBudgets(),
    breakers,
    connectorFor: () => fake,
    clock: () => 0,
  })

  const connectionPauses = () =>
    query<{
      id: string
      cause: string
      restro_started: boolean
      lifted_at: Date | null
      lift_reason: string | null
      probe_count: number
      next_probe_at: Date | null
      details: Record<string, unknown>
    }>(
      `select id, cause, restro_started, lifted_at, lift_reason, probe_count, next_probe_at, details
       from restro.pauses where scope = 'connection' and target_id = $1 order by started_at`,
      [demo.integrationId],
    )

  beforeAll(async () => {
    db = await createTestDatabase()
    pool = createPool(db.appUrl, { applicationName: 'restro-worker-breaker-tests', max: 4 })
    await prepareTenant(pool, { tenantId, name: 'Breaker club' })
    await query(
      `insert into restro.auth_organization (id, name, slug) values ($1, 'Breaker club', $2)`,
      [tenantId, `breaker-${newId('tn').slice(3, 11)}`],
    )
    log = await createLogger({ level: 'debug', pretty: false, destination: { write: () => {} } })
  })

  afterAll(async () => {
    await pool?.end()
    await db?.drop()
  })

  beforeEach(async () => {
    // A fresh instance and venue per test: no pause, no history.
    host += 1
    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), {
        kind: 'sim',
        host: `127.0.0.1:${9000 + host}`,
      })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Breaker Bar',
      slug: testSlug('breaker'),
    })
    await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
      { bid: 1, name: 'Breaker Bar' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venue.id)).ok,
    ).toBe(true)
    demo = { venueId: venue.id as VenueId, integrationId: integrationId as IntegrationId }
    at = Date.now()
    sent.length = 0
    answer = LIVE
    probes = 0
  })

  const refusal = { kind: 'refused', cause: 'credentials' } as const

  it('pauses the instance at once on a refusal of its login, with a probe queued', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    const state = await breakers.record(env(), ref(), refusal)
    expect(state.open?.cause).toBe('credentials')
    expect(await breakers.gate(env(), ref())).toBe('paused')

    const [pause, ...more] = await connectionPauses()
    expect(more).toEqual([])
    expect(pause).toMatchObject({ cause: 'credentials', restro_started: true, lifted_at: null })
    expect(pause?.details.venueIds).toEqual([demo.venueId])
    const saved = pause?.details.breaker as { open: { since: number } } | undefined
    expect(saved?.open.since).toBe(at)
    // A refusal backs off: the first probe after 60 s (no jitter with random 0.5).
    expect(pause?.next_probe_at?.getTime()).toBe(at + 60_000)
    expect(sent).toEqual([{ name: 'connection-probe', data: ref(), startAfter: 60 }])
  })

  it('a restarted worker neither lifts nor doubles the pause, nor probes early', async () => {
    await new ConnectionBreakers(() => 0.5).record(env(), ref(), refusal)
    const [before] = await connectionPauses()

    // A new process: the breaker comes back from the row.
    const restarted = new ConnectionBreakers(() => 0.5)
    at += 10_000
    expect(await restarted.gate(env(), ref())).toBe('paused')
    await restarted.record(env(), ref(), refusal)
    await restarted.record(env(), ref(), { kind: 'call', ok: true, elapsedMs: 100 })
    const run = await runProbe(env(), ref(), deps(restarted))
    expect(run).toEqual({ kind: 'not_due', at: expect.any(Number) })
    expect(probes).toBe(0)

    const after = await connectionPauses()
    expect(after).toHaveLength(1)
    expect(after[0]?.id).toBe(before?.id)
    expect(after[0]?.lifted_at).toBeNull()
  })

  it('lifts after three good probes and not before a minute, then watches', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    await breakers.record(env(), ref(), { kind: 'refused', cause: BREAKER_CAUSES.unreachable })
    const probeAt = async () => {
      const state = await breakers.state(env(), ref())
      at = state.open?.nextProbeAt ?? state.nextProbeAt ?? at
      return runProbe(env(), ref(), deps(breakers))
    }

    expect(await probeAt()).toEqual({ kind: 'probed', outcome: 'good' })
    expect(await probeAt()).toEqual({ kind: 'probed', outcome: 'good' })
    let [pause] = await connectionPauses()
    expect(pause?.lifted_at).toBeNull()
    expect(pause?.probe_count).toBe(2)

    expect(await probeAt()).toEqual({ kind: 'probed', outcome: 'good' })
    ;[pause] = await connectionPauses()
    expect(pause?.lifted_at).not.toBeNull()
    expect(pause?.lift_reason).toBe('probes_good')
    expect(pause?.probe_count).toBe(3)
    const state = await breakers.state(env(), ref())
    expect(state.open).toBeNull()
    expect(state.watchUntil).toBe(at + BREAKER.watchMs)
    expect(await breakers.gate(env(), ref())).toBe('open')
    // The watch probes on.
    expect(sent.at(-1)).toEqual({ name: 'connection-probe', data: ref(), startAfter: 15 })
  })

  it('keeps the pause while the probe finds training mode', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    await breakers.record(env(), ref(), refusal)
    answer = { ...LIVE, mode: 'training' }
    for (let i = 0; i < 4; i++) {
      const state = await breakers.state(env(), ref())
      at = state.open?.nextProbeAt ?? at
      expect(await runProbe(env(), ref(), deps(breakers))).toEqual({
        kind: 'probed',
        outcome: 'refused',
      })
    }
    const [pause] = await connectionPauses()
    expect(pause?.lifted_at).toBeNull()
    expect(pause?.probe_count).toBe(4)
  })

  it('closes when Restro’s team lifted the pause by hand', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    await breakers.record(env(), ref(), refusal)
    await query(
      `update restro.pauses set lifted_at = now(), lift_reason = 'lifted' where target_id = $1`,
      [demo.integrationId],
    )
    at = (await breakers.state(env(), ref())).open?.nextProbeAt ?? at
    answer = { kind: 'unknown', reason: 'still down' }
    await runProbe(env(), ref(), deps(breakers))
    const state = await breakers.state(env(), ref())
    expect(state.open).toBeNull()
    expect(state.watchUntil).toBe(at + BREAKER.watchMs)
    expect(await connectionPauses()).toHaveLength(1)
  })

  it('pauses after a minute of failed calls, and a restart remembers the recent pauses', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    for (let i = 0; i <= 3; i++) {
      await breakers.record(env(), ref(), { kind: 'call', ok: false })
      at += 20_000
    }
    const [pause] = await connectionPauses()
    expect(pause?.cause).toBe(BREAKER_CAUSES.unreachable)

    await query(`update restro.pauses set lifted_at = now() where target_id = $1`, [
      demo.integrationId,
    ])
    const restarted = new ConnectionBreakers(() => 0.5)
    const state = await restarted.state(env(), ref())
    expect(state.open).toBeNull()
    expect(state.autoPauses).toHaveLength(1)
    // Lifted moments ago: the watch runs, and a probe is due.
    expect(state.watchUntil).not.toBeNull()
  })

  it('keeps why it fails with the pause, and each probe refreshes it (#918)', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    const good = at
    await breakers.record(env(), ref(), { kind: 'call', ok: true, elapsedMs: 90 })
    // Nothing is written on a good call: the registry keeps it until a pause needs it.
    expect(await connectionPauses()).toEqual([])
    at += 1_000
    let failedAt = at
    for (let i = 0; i <= 3; i++) {
      failedAt = at
      await breakers.record(env(), ref(), {
        kind: 'call',
        ok: false,
        failure: { class: 'connect', netCode: 'ECONNREFUSED' },
      })
      at += 20_000
    }
    let [pause] = await connectionPauses()
    expect(pause?.cause).toBe(BREAKER_CAUSES.unreachable)
    expect(pause?.details.diagnosis).toEqual({
      lastGood: { at: new Date(good).toISOString(), ms: 90 },
      lastFailure: {
        at: new Date(failedAt).toISOString(),
        source: 'call',
        class: 'connect',
        netCode: 'ECONNREFUSED',
      },
      recent: [],
    })
    const [started] = await query<{ details: Record<string, unknown> }>(
      `select details from restro.log_entries where kind = 'pause.started' and details ->> 'pauseId' = $1`,
      [pause?.id],
    )
    expect(started?.details).toMatchObject({ failureClass: 'connect', netCode: 'ECONNREFUSED' })

    // The probe throws an error whose text holds a made-up secret and a URL.
    const failing = {
      probe: async () => {
        probes += 1
        throw new TypeError(`fetch failed for https://pos.example.test/?key=${SECRET}`, {
          cause: Object.assign(new Error(`connect ECONNRESET ${SECRET}`), { code: 'ECONNRESET' }),
        })
      },
    } as unknown as ServiceConnector
    at = (await breakers.state(env(), ref())).open?.nextProbeAt ?? at
    const probedAt = at
    expect(
      await runProbe(env(), ref(), { ...deps(breakers), connectorFor: () => failing }),
    ).toEqual({ kind: 'probed', outcome: 'bad' })
    ;[pause] = await connectionPauses()
    expect(pause?.details.diagnosis).toMatchObject({
      lastGood: { at: new Date(good).toISOString(), ms: 90 },
      lastFailure: {
        at: new Date(probedAt).toISOString(),
        source: 'probe',
        class: 'connect',
        netCode: 'ECONNRESET',
      },
      recent: [{ at: new Date(probedAt).toISOString(), outcome: 'bad', class: 'connect' }],
    })

    // A good probe is recorded too, and a restarted worker reads the diagnosis back.
    at = (await breakers.state(env(), ref())).open?.nextProbeAt ?? at
    await runProbe(env(), ref(), deps(new ConnectionBreakers(() => 0.5)))
    ;[pause] = await connectionPauses()
    const diagnosis = pause?.details.diagnosis as { recent: { outcome: string }[] }
    expect(diagnosis.recent.map((probe) => probe.outcome)).toEqual(['bad', 'good'])

    // Leak check: nothing of the error's text on the row or in the Log.
    const log = await query(
      `select details from restro.log_entries where details ->> 'pauseId' = $1`,
      [pause?.id],
    )
    for (const text of [JSON.stringify(pause?.details), JSON.stringify(log)]) {
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain('example.test')
    }
  })

  it('a refused login keeps the refusal as the failure, from the call', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    await breakers.record(env(), ref(), { ...refusal, ms: 40 })
    const [pause] = await connectionPauses()
    expect(pause?.details.diagnosis).toEqual({
      lastGood: null,
      lastFailure: {
        at: new Date(at).toISOString(),
        source: 'call',
        class: 'refused',
        posCode: 'credentials',
        ms: 40,
      },
      recent: [],
    })
  })

  it('a new pause shows its own probes only, none from an earlier pause (#918)', async () => {
    const recentOf = (row: { details: Record<string, unknown> } | undefined) =>
      (row?.details.diagnosis as { recent: { at: string; outcome: string }[] } | undefined)
        ?.recent ?? []
    const breakers = new ConnectionBreakers(() => 0.5)
    await breakers.record(env(), ref(), refusal)
    // Three good probes lift the first pause.
    for (let i = 0; i < 3; i++) {
      const state = await breakers.state(env(), ref())
      at = state.open?.nextProbeAt ?? at
      await runProbe(env(), ref(), deps(breakers))
    }
    let [first] = await connectionPauses()
    expect(first?.lifted_at).not.toBeNull()
    const firstProbes = recentOf(first)
    expect(firstProbes).toHaveLength(3)

    // Refused again: a second pause.
    at += 5_000
    const secondSince = at
    await breakers.record(env(), ref(), refusal)
    let [, second] = await connectionPauses()
    expect(second?.lifted_at).toBeNull()
    expect(second?.details.diagnosis).toMatchObject({ recent: [] })

    // Its first probe is the one it shows.
    answer = { ...LIVE, mode: 'training' }
    at = (await breakers.state(env(), ref())).open?.nextProbeAt ?? at
    await runProbe(env(), ref(), deps(breakers))
    ;[first, second] = await connectionPauses()
    const recent = recentOf(second)
    expect(recent.map((probe) => probe.outcome)).toEqual(['refused'])
    for (const probe of recent) {
      expect(Date.parse(probe.at)).toBeGreaterThanOrEqual(secondSince)
      expect(firstProbes.map((one) => one.at)).not.toContain(probe.at)
    }
    // The first pause's row keeps its own.
    expect(recentOf(first)).toEqual(firstProbes)
  })

  it('still pauses, without the diagnosis, when the schema refuses it (#918)', async () => {
    const lines: string[] = []
    const watched = await createLogger({
      level: 'debug',
      pretty: false,
      destination: { write: (line: string) => lines.push(line) },
    })
    const breakers = new ConnectionBreakers(() => 0.5)
    // A failure class the schema does not know.
    await breakers.record({ ...env(), log: watched }, ref(), {
      ...refusal,
      failure: { class: 'made-up-class' } as never,
    })
    const [pause, ...more] = await connectionPauses()
    expect(more).toEqual([])
    expect(pause).toMatchObject({ cause: 'credentials', lifted_at: null })
    expect(pause?.details).not.toHaveProperty('diagnosis')
    expect(await breakers.gate(env(), ref())).toBe('paused')
    const left = lines.filter((line) => line.includes('the connection diagnosis was left out'))
    expect(left).toHaveLength(1)
    expect(JSON.parse(left[0] ?? '{}')).toMatchObject({ integrationId: demo.integrationId })
    expect(left[0]).not.toContain('made-up-class')
  })

  it('pauses as its own cause when Restro can’t read the answers, tells the team once per pause, and backs off (#919)', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    const teamAlerts = () =>
      query<{ audience: string; details: Record<string, unknown> }>(
        `select audience, details from restro.alerts where kind = 'connection_unreadable'
          and subject_id = $1 order by raised_at, id`,
        [demo.integrationId],
      )
    // A minute of reads whose answers failed the connector's schema.
    for (let i = 0; i <= 3; i++) {
      await breakers.record(env(), ref(), {
        kind: 'call',
        ok: false,
        failure: { class: 'unparseable', ms: 40 },
      })
      at += 20_000
    }
    let [pause] = await connectionPauses()
    expect(pause).toMatchObject({ cause: BREAKER_CAUSES.unreadable, lifted_at: null })
    expect(await teamAlerts()).toEqual([{ audience: 'restro', details: { pauseId: pause?.id } }])
    // The refusal schedule: the first probe a minute on, then 2 minutes.
    expect(sent.at(-1)).toMatchObject({ name: 'connection-probe', startAfter: 60 })

    // The probe's answer fails the schema too: still paused, the next one 2 minutes on.
    answer = { kind: 'nonsense' } as unknown as ProbeResult
    let state = await breakers.state(env(), ref())
    at = state.open?.nextProbeAt ?? at
    expect(await runProbe(env(), ref(), deps(breakers))).toEqual({ kind: 'probed', outcome: 'bad' })
    state = await breakers.state(env(), ref())
    expect((state.open?.nextProbeAt ?? 0) - at).toBe(2 * 60_000)
    expect(await teamAlerts()).toHaveLength(1)

    // Fixed: three good probes lift it, as any pause.
    answer = LIVE
    for (let i = 0; i < 3; i++) {
      state = await breakers.state(env(), ref())
      at = state.open?.nextProbeAt ?? at
      expect(await runProbe(env(), ref(), deps(breakers))).toEqual({
        kind: 'probed',
        outcome: 'good',
      })
    }
    ;[pause] = await connectionPauses()
    expect(pause?.lift_reason).toBe('probes_good')

    // In the watch after it, two probes whose answers can't be read pause it again: a new pause,
    // and the team is told of that one too.
    answer = { kind: 'nonsense' } as unknown as ProbeResult
    for (let i = 0; i < 2; i++) {
      state = await breakers.state(env(), ref())
      at = state.nextProbeAt ?? at
      await runProbe(env(), ref(), deps(breakers))
    }
    const pauses = await connectionPauses()
    expect(pauses).toHaveLength(2)
    expect(pauses[1]).toMatchObject({ cause: BREAKER_CAUSES.unreadable, lifted_at: null })
    expect((await teamAlerts()).map((alert) => alert.details)).toEqual([
      { pauseId: pauses[0]?.id },
      { pauseId: pauses[1]?.id },
    ])
  })

  it('pauses as `pos_unreachable` on any other failure, with no alert to the team at its start (#919)', async () => {
    const breakers = new ConnectionBreakers(() => 0.5)
    for (let i = 0; i <= 3; i++) {
      await breakers.record(env(), ref(), {
        kind: 'call',
        ok: false,
        failure: { class: 'timeout', ms: 3000 },
      })
      at += 20_000
    }
    const [pause] = await connectionPauses()
    expect(pause?.cause).toBe(BREAKER_CAUSES.unreachable)
    expect(
      await query(`select id from restro.alerts where audience = 'restro' and subject_id = $1`, [
        demo.integrationId,
      ]),
    ).toEqual([])
  })

  it('the tick finds each paused connection with its probe time', async () => {
    await new ConnectionBreakers(() => 0.5).record(env(), ref(), refusal)
    const paused = await pausedConnections(pool)
    expect(paused).toContainEqual({
      tenantId,
      integrationId: demo.integrationId,
      nextProbeAt: new Date(at + 60_000),
    })
  })
})
