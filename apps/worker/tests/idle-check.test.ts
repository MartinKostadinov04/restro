// The idle check of a quiet POS connection in the worker (D192, #925) on Postgres: inside the
// venue's service hours a quiet connection is asked the connector's read-only probe and the answer
// feeds its breaker as any POS call's answer does. A good check is a good call and writes nothing;
// one failed check does not pause, the next comes 15–20 s later, and three failed checks over a
// minute pause by the breaker's existing rule; a refusal pauses at once; a probe that gets no turn
// records nothing, and nor does one with no room in the instance's per-second budget (an order's
// turn); a pause that began meanwhile drops the answer; the simulated POS in production is never
// checked; nothing is checked outside the hours, where Ordering is off, after another good call,
// or while the breaker probes, and checks resume once a lift's watch ends; one connection whose
// connector fails to set up stops no other's. The probes go to a fake connector: what a POS
// answers is the connector tests' business.

import {
  DEFAULT_ORDERING_SETTINGS,
  type IntegrationId,
  newId,
  type ProbeResult,
  type ServiceConnector,
  type VenueId,
} from '@restro/core'
import {
  createArea,
  createIntegration,
  createTable,
  mapBarsyVenue,
  upsertBarsyVenues,
} from '@restro/core/apply'
import { prepareTenant, prepareVenue } from '@restro/core/prepare-venue'
import { seedAuthority } from '@restro/core/seed-authority'
import { BREAKER, BREAKER_CAUSES, IDLE_CHECK } from '@restro/core/service'
import { createPool, type DbPool } from '@restro/db'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ConnectionBreakers } from '../src/jobs/breaker'
import { runProbe } from '../src/jobs/connection'
import { InstanceBudgets } from '../src/jobs/floor'
import {
  connectionIdleCheckQueue,
  IdleChecks,
  idleCheckTargets,
  queueIdleChecks,
  runIdleCheck,
} from '../src/jobs/idle-check'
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
  let demo: { venueId: VenueId; integrationId: IntegrationId; tableId: string }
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

  /** A connector whose probe answers what the test says (`during` runs while it is asked). */
  let answer: ProbeResult = LIVE
  let during: (() => Promise<void>) | null = null
  let probes = 0
  const fake = {
    probe: async () => {
      probes += 1
      await during?.()
      return answer
    },
  } as unknown as ServiceConnector
  let breakers: ConnectionBreakers
  let budgets: InstanceBudgets
  let idle: IdleChecks
  /** The idle check's random draw for its gaps. */
  let draw = 0.5
  const deps = (
    over: {
      sim?: 'test' | 'production'
      connectorFor?: (integration: { host: string | null }) => ServiceConnector
    } = {},
  ) => ({
    sim: { env: over.sim ?? 'test', allowHosts: [] },
    budgets,
    breakers,
    idle,
    connectorFor: over.connectorFor ?? (() => fake),
    clock: () => 0,
    random: () => draw,
  })
  /**
   * Runs the check due next at the latest it can start: its time rounded up to the queue's whole
   * second, plus `lateMs` (the queue's polling).
   */
  const checkAtItsTime = (lateMs = 0) => {
    const due = idle.read(ref()).dueAt ?? at
    at = Math.max(at, Math.ceil(due / S) * S + lateMs)
    return runIdleCheck(env(), ref(), deps())
  }

  const connectionPauses = (integrationId: string = demo.integrationId) =>
    query<{ cause: string; lifted_at: Date | null }>(
      `select cause, lifted_at from restro.pauses where scope = 'connection' and target_id = $1`,
      [integrationId],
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
    await prepareTenant(pool, { tenantId, name: 'Idle club' })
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

  /** A fresh instance and its venue, open on Friday night: no pause, no history. */
  async function connection() {
    host += 1
    const integrationId = (
      await createIntegration(pool, seedAuthority(tenantId), {
        kind: 'sim',
        host: `127.0.0.1:${9700 + host}`,
      })
    ).id
    const venue = await prepareVenue(pool, tenantId, { name: 'Idle Bar', slug: testSlug('idle') })
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [venue.id, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    // Before the mapping: from then on the venue's areas and tables come from its till.
    const area = await createArea(pool, seedAuthority(tenantId), venue.id, 'Hall')
    if (!area.ok) throw new Error(area.reason)
    const table = await createTable(pool, seedAuthority(tenantId), {
      areaId: area.area.id,
      name: null,
      number: '1',
    })
    if (!table.ok) throw new Error(table.reason)
    await upsertBarsyVenues(pool, seedAuthority(tenantId), integrationId, [
      { bid: 1, name: 'Idle Bar' },
    ])
    expect(
      (await mapBarsyVenue(pool, seedAuthority(tenantId), integrationId, 1, venue.id)).ok,
    ).toBe(true)
    return {
      venueId: venue.id as VenueId,
      integrationId: integrationId as IntegrationId,
      tableId: table.table.id,
    }
  }

  beforeEach(async () => {
    demo = await connection()
    at = IN_SERVICE
    sent.length = 0
    answer = LIVE
    during = null
    probes = 0
    draw = 0.5
    breakers = new ConnectionBreakers(() => 0.5)
    budgets = new InstanceBudgets()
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

  it('three failed checks at the widest gap still pause by the existing rule', async () => {
    // The widest draw (20 s), its start rounded up to the queue's second, the queue's backstop poll,
    // since a check that falls due wakes no one (#1202), and a probe that uses its whole time: 28 s
    // between two failures. Three of them span 56 s, inside the minute's window, so the fourth pauses.
    const late = (connectionIdleCheckQueue.options.work?.notifyPollingIntervalSeconds ?? 30) * S
    answer = DOWN
    draw = 0.9999
    during = async () => {
      at += BREAKER.probeBudgetMs
    }
    const started = at
    const times: number[] = []
    for (let check = 0; check < 4; check++) {
      expect(await checkAtItsTime(late)).toEqual({ kind: 'checked', outcome: 'bad' })
      times.push(at - started)
      const paused = (await connectionPauses()).length > 0
      expect(paused).toBe(check === 3)
    }
    // The first failure, and those 28 s, 56 s and 84 s after it.
    expect(times.map((time) => time - (times[0] ?? 0))).toEqual([0, 28 * S, 56 * S, 84 * S])
    expect(await connectionPauses()).toMatchObject([{ cause: BREAKER_CAUSES.unreachable }])
  })

  it('two dead POSes at once both pause as soon as one alone would', async () => {
    // Each check starts as late as the queue's options can make it: at the widest gap above, and
    // behind the other POS's whole probe every time, unless a second fetcher takes it meanwhile.
    const work = connectionIdleCheckQueue.options.work
    const probe = BREAKER.probeBudgetMs
    const refs = [ref(), { tenantId, integrationId: (await connection()).integrationId }]
    const behind = Math.floor((refs.length - 1) / (work?.localConcurrency ?? 1)) * probe
    const late = (work?.notifyPollingIntervalSeconds ?? 30) * S + behind
    answer = DOWN
    draw = 0.9999
    during = async () => {
      at += probe
    }
    for (let check = 0; check < 4; check++) {
      for (const each of refs) {
        const due = idle.read(each).dueAt ?? IN_SERVICE
        at = Math.ceil(due / S) * S + late
        expect(await runIdleCheck(env(), each, deps())).toEqual({ kind: 'checked', outcome: 'bad' })
        const paused = (await connectionPauses(each.integrationId)).length > 0
        expect(paused).toBe(check === 3)
      }
    }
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

  it('leaves the turn to an order: with no room in the budget the check records nothing', async () => {
    // An order's calls took this second's room (`hasRoomForRead`, as a table read checks).
    const pace = budgets.paceOf(demo.integrationId, fake)
    for (let call = 0; call < 20 && budgets.hasRoomForRead(demo.integrationId, fake); call++) {
      await pace(new AbortController().signal)
    }
    expect(budgets.hasRoomForRead(demo.integrationId, fake)).toBe(false)
    const before = await written()
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'checked',
      outcome: 'no_turn',
    })
    expect(probes).toBe(0)
    const state = await breakers.state(env(), ref())
    expect(state).toMatchObject({ open: null, failures: [], failingSince: null })
    expect(await written()).toEqual(before)
    // Not failing: the next waits its minute.
    expect(idle.read(ref()).dueAt).toBe(at + IDLE_CHECK.gapMs)
  })

  it('a dropped check keeps the 15–20 s pace while the connection is failing', async () => {
    answer = DOWN
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({ kind: 'checked', outcome: 'bad' })
    // The next gets no turn (a definite busy): dropped, and the one after still 15–20 s on.
    answer = {
      kind: 'refused',
      refusal: { code: 'busy', scope: 'login', line: null, detail: null },
    }
    expect(await checkAtItsTime()).toEqual({ kind: 'checked', outcome: 'no_turn' })
    const next = (idle.read(ref()).dueAt ?? 0) - at
    expect(next).toBeGreaterThanOrEqual(15 * S)
    expect(next).toBeLessThanOrEqual(20 * S)
    expect((await breakers.state(env(), ref())).failures).toHaveLength(1)
  })

  it('drops its answer when a pause began while it asked', async () => {
    // A sent order's call is refused while the check waits for its answer: the pause is the
    // credentials', and the check's own refusal (training mode) must not switch it.
    during = async () => {
      during = null
      await breakers.record(env(), ref(), { kind: 'refused', cause: 'credentials' })
    }
    answer = { ...LIVE, mode: 'training' }
    const before = await breakers.state(env(), ref())
    expect(before.open).toBeNull()
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'checked',
      outcome: 'dropped',
    })
    expect(await connectionPauses()).toMatchObject([{ cause: 'credentials', lifted_at: null }])
    expect((await breakers.state(env(), ref())).open?.cause).toBe('credentials')
  })

  it('never checks the simulated POS in production', async () => {
    expect(await runIdleCheck(env(), ref(), deps({ sim: 'production' }))).toEqual({
      kind: 'skipped',
      reason: 'sim_in_production',
    })
    expect(probes).toBe(0)
    expect(
      await idleCheckTargets(env(), new Date(at), deps({ sim: 'production' })),
    ).not.toContainEqual(ref())
    expect(await idleCheckTargets(env(), new Date(at), deps())).toContainEqual(ref())
  })

  it('checks nothing outside service hours, and the tick queues nothing then', async () => {
    // Friday 20:00 in Sofia, two hours before opening; Saturday 05:30, the closing.
    for (const iso of ['2026-10-23T17:00:00Z', '2026-10-24T02:30:00Z']) {
      at = Date.parse(iso)
      expect(await runIdleCheck(env(), ref(), deps())).toEqual({
        kind: 'stopped',
        reason: 'outside_hours',
      })
      expect(await idleCheckTargets(env(), new Date(at), deps())).not.toContainEqual(ref())
    }
    expect(probes).toBe(0)
  })

  describe('with a table staff opened by hand outside opening hours (#1346)', () => {
    // Friday 20:00 in Sofia, two hours before opening.
    const BEFORE_OPENING = Date.parse('2026-10-23T17:00:00Z')
    // Saturday 11:00 in Sofia, after the closing that followed it.
    const NEXT_DAY = Date.parse('2026-10-24T08:00:00Z')

    /** Opens the venue's table, with the mark unless the test says not. */
    async function openTable(openedAt: number, mark = true) {
      await query(
        `insert into restro.sittings
           (id, tenant_id, venue_id, table_id, service_date, opened_at, opened_how,
            opened_outside_hours, source, actor, job_id)
         values ($1, $2, $3, $4, '2026-10-23', $5, 'one', $6, 'restro', 'system', 'test-seed')`,
        [newId('st'), tenantId, demo.venueId, demo.tableId, new Date(openedAt), mark],
      )
    }

    const noHours = () =>
      query(
        `update restro.venues set settings = settings #- '{ordering,serviceHours}' where id = $1`,
        [demo.venueId],
      )

    async function expectChecked() {
      expect(await idleCheckTargets(env(), new Date(at), deps())).toContainEqual(ref())
      expect(await runIdleCheck(env(), ref(), deps())).toEqual({ kind: 'checked', outcome: 'good' })
      expect(probes).toBe(1)
    }

    async function expectNotChecked() {
      expect(await idleCheckTargets(env(), new Date(at), deps())).not.toContainEqual(ref())
      expect(await runIdleCheck(env(), ref(), deps())).toEqual({
        kind: 'stopped',
        reason: 'outside_hours',
      })
      expect(probes).toBe(0)
    }

    it('checks a quiet connection', async () => {
      at = BEFORE_OPENING
      await openTable(at - 60 * S)
      await expectChecked()
    })

    it('checks a quiet connection of a venue with no opening hours', async () => {
      at = BEFORE_OPENING
      await noHours()
      await openTable(at - 60 * S)
      await expectChecked()
    })

    it('checks nothing once that table is closed', async () => {
      at = BEFORE_OPENING
      await openTable(at - 60 * S)
      await query(
        `update restro.sittings set ended_at = now(), end_reason = 'staff_closed' where venue_id = $1`,
        [demo.venueId],
      )
      await expectNotChecked()
    })

    it('checks nothing when the table is only kept open for a payment past the next closing', async () => {
      at = NEXT_DAY
      await openTable(BEFORE_OPENING)
      await expectNotChecked()
    })

    it('checks nothing for an open table without the mark', async () => {
      at = BEFORE_OPENING
      await openTable(at - 60 * S, false)
      await expectNotChecked()
    })

    it('still needs Ordering on, and stops while the connection is paused', async () => {
      at = BEFORE_OPENING
      await openTable(at - 60 * S)
      answer = {
        kind: 'refused',
        refusal: { code: 'credentials', scope: 'login', line: null, detail: null },
      }
      expect(await runIdleCheck(env(), ref(), deps())).toEqual({
        kind: 'checked',
        outcome: 'refused',
      })
      expect(await checkAtItsTime()).toEqual({ kind: 'stopped', reason: 'probing' })
      expect(await idleCheckTargets(env(), new Date(at), deps())).not.toContainEqual(ref())
      await query(
        `update restro.venues set settings = jsonb_set(settings, '{modules}', $2::jsonb) where id = $1`,
        [
          demo.venueId,
          JSON.stringify({ ordering: false, reservations: true, song_requests: false }),
        ],
      )
      expect(await runIdleCheck(env(), ref(), deps())).toEqual({
        kind: 'stopped',
        reason: 'ordering_off',
      })
    })
  })

  it('checks nothing at a venue whose Ordering module is off', async () => {
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{modules}', $2::jsonb) where id = $1`,
      [demo.venueId, JSON.stringify({ ordering: false, reservations: true, song_requests: false })],
    )
    expect(await runIdleCheck(env(), ref(), deps())).toEqual({
      kind: 'stopped',
      reason: 'ordering_off',
    })
    expect(await idleCheckTargets(env(), new Date(at), deps())).not.toContainEqual(ref())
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
    expect(await idleCheckTargets(env(), new Date(at), deps())).not.toContainEqual(ref())
  })

  it('checks again once a pause lifted and its watch ended', async () => {
    await breakers.record(env(), ref(), { kind: 'refused', cause: BREAKER_CAUSES.unreachable })
    // The breaker's own probes: three good ones lift it, then the watch's go on to its end.
    let state = await breakers.state(env(), ref())
    for (
      let probe = 0;
      probe < 100 && (state.open !== null || state.nextProbeAt !== null);
      probe++
    ) {
      at = state.open?.nextProbeAt ?? state.nextProbeAt ?? at
      await runProbe(env(), ref(), deps())
      state = await breakers.state(env(), ref())
      // While it lasts the idle check stays out of the way.
      if (state.open !== null || state.nextProbeAt !== null) {
        expect(await runIdleCheck(env(), ref(), deps())).toEqual({
          kind: 'stopped',
          reason: 'probing',
        })
      }
    }
    expect(await connectionPauses()).toMatchObject([{ lifted_at: expect.any(Date) }])
    expect(state).toMatchObject({ open: null, nextProbeAt: null })
    const probed = probes
    // The next tick queues a check again, and it runs at its time.
    sent.length = 0
    await queueIdleChecks(env(), deps())
    expect(sent).toContainEqual({ name: 'connection-idle-check', data: ref(), startAfter: 60 })
    expect(await checkAtItsTime()).toEqual({ kind: 'checked', outcome: 'good' })
    expect(probes).toBe(probed + 1)
  })

  it('one connection whose connector fails to set up stops no other', async () => {
    // A second instance at its own venue; the first's connector throws (a missing scenario file,
    // say).
    const other = (
      await createIntegration(pool, seedAuthority(tenantId), {
        kind: 'sim',
        host: `127.0.0.1:${9600 + host}`,
      })
    ).id
    const venue = await prepareVenue(pool, tenantId, {
      name: 'Other Bar',
      slug: testSlug('idle'),
    })
    await query(
      `update restro.venues set settings = jsonb_set(settings, '{ordering}', $2::jsonb) where id = $1`,
      [venue.id, JSON.stringify({ ...DEFAULT_ORDERING_SETTINGS, serviceHours: HOURS })],
    )
    await upsertBarsyVenues(pool, seedAuthority(tenantId), other, [{ bid: 2, name: 'Other Bar' }])
    expect((await mapBarsyVenue(pool, seedAuthority(tenantId), other, 2, venue.id)).ok).toBe(true)
    const brokenHost = `127.0.0.1:${9700 + host}`
    const broken = deps({
      connectorFor: (integration) => {
        if (integration.host === brokenHost) throw new Error(`no scenario at ${brokenHost}`)
        return fake
      },
    })
    const targets = await idleCheckTargets(env(), new Date(at), broken)
    expect(targets).not.toContainEqual(ref())
    expect(targets).toContainEqual({ tenantId, integrationId: other })
    await queueIdleChecks(env(), broken)
    expect(sent.map((job) => (job.data as { integrationId: string }).integrationId)).toContain(
      other,
    )
    // The job itself skips it with a fixed code, never the error's text.
    expect(await runIdleCheck(env(), ref(), broken)).toEqual({
      kind: 'skipped',
      reason: 'connector_setup_failed',
    })
  })

  it('the tick queues one check per connection, and a restart doubles none', async () => {
    // A queue that keeps one waiting job per singleton key, as pg-boss's `short` policy: a send
    // while one waits is refused (null).
    const waiting = new Map<string, number>()
    const accepted: { startAfter: number; key: string }[] = []
    const singleton = {
      async send(
        name: string,
        _data: object,
        options?: { startAfter?: number | undefined; singletonKey?: string | undefined },
      ) {
        const key = `${name}:${options?.singletonKey ?? ''}`
        if (waiting.has(key)) return null
        const startAfter = options?.startAfter ?? 0
        waiting.set(key, at + startAfter * S)
        accepted.push({ startAfter, key })
        return 'job'
      },
    }
    const envOf = () => ({ pool, log, now: () => new Date(at), queue: singleton })
    const ours = () => accepted.filter((job) => job.key.includes(demo.integrationId))
    /** The waiting job of ours starts: it leaves the queue's waiting state and runs. */
    const start = (process: ReturnType<typeof deps>) => {
      const key = [...waiting.keys()].find((k) => k.includes(demo.integrationId)) ?? ''
      at = waiting.get(key) ?? at
      waiting.delete(key)
      return runIdleCheck(envOf(), ref(), process)
    }

    const first = deps()
    await queueIdleChecks(envOf(), first)
    expect(ours()).toHaveLength(1)
    expect(ours()[0]?.startAfter).toBe(60)
    // A restart 10 s later: a new process, no memory. Its tick finds the job waiting: no second.
    at += 10 * S
    idle = new IdleChecks()
    breakers = new ConnectionBreakers(() => 0.5)
    const restarted = deps()
    await queueIdleChecks(envOf(), restarted)
    expect(ours()).toHaveLength(1)
    // The waiting job runs in the new process at the old time; the new process planned its first
    // check a minute after its start, so it waits for that, queued once.
    expect(await start(restarted)).toMatchObject({ kind: 'waiting', reason: 'not_due' })
    expect(ours()).toHaveLength(2)
    expect(probes).toBe(0)
    expect(await start(restarted)).toEqual({ kind: 'checked', outcome: 'good' })
    expect(probes).toBe(1)
    expect(ours()).toHaveLength(3)
  })
})
