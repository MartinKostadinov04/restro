// The payment recovery run is isolated per organisation (#166) and per phase (#1050): one
// organisation whose reads fail is logged at error level, without personal data, and counted in
// the run's `failed`; the organisations after it are recovered all the same, and a phase that fails
// never silences another phase's stuck alarm. A phase that fails three passes in a row tells
// Restro's team once, and its first good pass closes that alert. No database: each read is answered
// by hand, by the columns it selects, and the service commands are recorded instead of applied.
import { newId } from '@restro/core'
import type { DbPool } from '@restro/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '../src/logger'

/** The reads of one organisation's pass, named by what they select. */
type Read =
  | 'table_payments'
  | 'prepayments'
  | 'receipts'
  | 'song_payments'
  | 'orphan_tables'
  | 'probes'
  | 'warnings'
  | 'venue'
  | 'open_alerts'

interface Applied {
  readonly command: Record<string, unknown>
  readonly context: Record<string, unknown>
}

const world = vi.hoisted(() => ({
  organisations: [] as string[],
  /** `tenantId:read` pairs whose read throws. */
  failing: new Set<string>(),
  /** What each read answers, by `tenantId:read`. */
  rows: new Map<string, Record<string, unknown>[]>(),
  /** The service commands the pass applied, in order. */
  applied: [] as Applied[],
  /** Command types whose apply throws. */
  throwing: new Set<string>(),
}))

/** Which read a select is, from the columns it names. */
function readOf(fields: Record<string, unknown>): Read {
  const keys = Object.keys(fields)
  if (keys.includes('songStepDue')) return 'song_payments'
  if (keys.includes('overdueMs')) return 'prepayments'
  if (keys.includes('holdUnread')) return 'table_payments'
  if (keys.includes('warnDue')) return 'warnings'
  if (keys.includes('holder')) return 'orphan_tables'
  if (keys.includes('providerKind')) return 'probes'
  if (keys.includes('phase')) return 'open_alerts'
  if (keys.includes('venueId')) return 'receipts'
  return 'venue'
}

vi.mock('@restro/db', async (original) => {
  const db = await original<typeof import('@restro/db')>()
  return {
    ...db,
    withSystem: () => Promise.resolve(world.organisations.map((id) => ({ id }))),
    withTenant: (_pool: unknown, tenantId: string, fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        select(fields: Record<string, unknown>) {
          const key = `${tenantId}:${readOf(fields)}`
          const answer = () =>
            world.failing.has(key)
              ? Promise.reject(
                  // As Drizzle wraps a Postgres error: the query with its values, and the error
                  // that failed it, both quoting a guest.
                  new Error('Failed query: select ... params: Anna P., anna@example.test', {
                    cause: Object.assign(new Error('key (name)=(Anna P.) is taken'), {
                      code: '23505',
                    }),
                  }),
                )
              : Promise.resolve(world.rows.get(key) ?? [])
          const chain: Record<string, unknown> = {
            // biome-ignore lint/suspicious/noThenProperty: a drizzle query is awaited as a thenable
            then: (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) =>
              answer().then(resolve, reject),
          }
          for (const step of ['from', 'where', 'orderBy', 'leftJoin', 'innerJoin', 'limit']) {
            chain[step] = () => chain
          }
          return chain
        },
      }
      return fn(tx)
    },
  }
})

vi.mock('@restro/core/service', async (original) => {
  const service = await original<typeof import('@restro/core/service')>()
  return {
    ...service,
    applyService: (_pool: unknown, command: Record<string, unknown>, context: object) => {
      world.applied.push({ command, context: context as Record<string, unknown> })
      if (world.throwing.has(command.type as string)) {
        return Promise.reject(new Error('Failed query: insert ... params: Anna P.'))
      }
      return Promise.resolve({
        result: {
          status: 'accepted',
          actionId: null,
          ref: null,
          details: { changed: true, raised: true, closed: true },
        },
      })
    },
  }
})

const { newRecoveryFailures, recoverPayments, RECOVERY_FAILURES_TO_ALERT } = await import(
  '../src/jobs/payment-recovery'
)

/** A payment nobody touched for two minutes, of a kind and in a state. */
const payment = (id: string, venueId: string, more: Record<string, unknown> = {}) => ({
  id,
  venueId,
  kind: 'on_bill',
  state: 'priced',
  reason: null,
  paymentTableId: null,
  idleMs: '120000',
  changedMs: '120000',
  captureDue: false,
  emailKept: false,
  releaseRefused: false,
  holdUnread: false,
  // The account it was asked at, beside the venue's own (D213): none recorded.
  providerKind: 'sim-pay',
  providerAccountRef: null,
  venueAccount: null,
  ...more,
})
/** Last changed 11 minutes ago: past the stuck bound. */
const ELEVEN_MINUTES = String(11 * 60_000)

function harness() {
  const log = { warn: vi.fn(), error: vi.fn(), debug: vi.fn(), info: vi.fn() }
  const send = vi.fn((_name: string, _data: object, _options?: object) => Promise.resolve('job'))
  const env = {
    pool: {} as DbPool,
    log: log as unknown as Logger,
    now: () => new Date('2026-12-11T12:00:00Z'),
    queue: { send },
  }
  const failures = newRecoveryFailures()
  const pass = () => recoverPayments(env, { providers: new Map() } as never, failures)
  const alertCommands = () =>
    world.applied.filter((one) => String(one.command.type).startsWith('payment_recovery.'))
  return { log, send, pass, alertCommands }
}

beforeEach(() => {
  world.organisations = []
  world.failing = new Set()
  world.rows = new Map()
  world.applied = []
  world.throwing = new Set()
})

describe('the payment recovery across organisations', () => {
  it('logs a failed organisation at error level, by phase, type and SQLSTATE, never its message, counts it and recovers the ones after it', async () => {
    const broken = newId('tn')
    const fine = newId('tn')
    const paymentId = newId('py')
    world.organisations = [broken, fine]
    for (const read of [
      'table_payments',
      'prepayments',
      'song_payments',
      'orphan_tables',
      'probes',
      'warnings',
    ]) {
      world.failing.add(`${broken}:${read}`)
    }
    world.rows.set(`${fine}:table_payments`, [payment(paymentId, newId('vn'))])
    const { log, send, pass } = harness()

    const summary = await pass()
    // The fine organisation's stale payment was taken on again.
    expect(summary.prepared).toBe(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ tenantId: fine, paymentId }),
      expect.anything(),
    )
    // Each of the broken organisation's six phases failed, and the run counts them.
    expect(summary.failed).toBe(6)
    expect(log.error).toHaveBeenCalledTimes(6)
    for (const call of log.error.mock.calls) {
      const [fields] = call as unknown as [Record<string, unknown>]
      expect(fields).toEqual({
        tenantId: broken,
        phase: expect.any(String),
        failure: { types: ['Error', 'Error'], codes: ['23505'] },
      })
    }
    expect(log.warn).not.toHaveBeenCalled()
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('Anna')
  })
})

describe('a recovery phase that fails (#1050)', () => {
  it('keeps the other phases and organisations working, counts it, tells the team on the third pass in a row once, and closes on the first good pass', async () => {
    const broken = newId('tn')
    const fine = newId('tn')
    const venue = newId('vn')
    const stuckTable = newId('py')
    const stuckPrepayment = newId('py')
    const fineTable = newId('py')
    world.organisations = [broken, fine]
    // The broken organisation's song holds cannot be read, as #1030's ambiguous column made it.
    world.failing.add(`${broken}:song_payments`)
    world.rows.set(`${broken}:table_payments`, [
      payment(stuckTable, venue, { changedMs: ELEVEN_MINUTES }),
    ])
    world.rows.set(`${broken}:prepayments`, [
      payment(stuckPrepayment, venue, {
        kind: 'prepayment',
        state: 'cancelling',
        changedMs: ELEVEN_MINUTES,
        overdueMs: null,
        prepaymentAnswered: false,
      }),
    ])
    world.rows.set(`${broken}:venue`, [{ id: venue }])
    world.rows.set(`${fine}:table_payments`, [payment(fineTable, newId('vn'))])
    const { log, send, pass, alertCommands } = harness()

    // (a) and (b): the first pass. The other phases' stuck alarms are raised, the other
    // organisation is recovered, and the failure is counted.
    const first = await pass()
    expect(first.failed).toBe(1)
    expect(first.stuck).toBe(2)
    expect(first.prepared).toBe(3)
    const stuck = world.applied.filter((one) => String(one.command.type).endsWith('.stuck'))
    expect(stuck.map((one) => one.command)).toEqual([
      { type: 'payment.stuck', paymentId: stuckTable },
      { type: 'prepayment.stuck', paymentId: stuckPrepayment },
    ])
    expect(send).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ tenantId: fine, paymentId: fineTable }),
      expect.anything(),
    )
    expect(log.error).toHaveBeenCalledWith(
      {
        tenantId: broken,
        phase: 'song_payments',
        failure: { types: ['Error', 'Error'], codes: ['23505'] },
      },
      expect.any(String),
    )
    expect(alertCommands()).toEqual([])

    // (c): nothing until the third failed pass in a row, then exactly one alert, and a fourth
    // pass adds none.
    expect(RECOVERY_FAILURES_TO_ALERT).toBe(3)
    await pass()
    expect(alertCommands()).toEqual([])
    const third = await pass()
    expect(third.failed).toBe(1)
    expect(third.stuck).toBe(2)
    expect(alertCommands()).toEqual([
      {
        command: {
          type: 'payment_recovery.failing',
          phase: 'song_payments',
          types: ['Error', 'Error'],
          codes: ['23505'],
        },
        context: expect.objectContaining({
          tenantId: broken,
          venueId: venue,
          origin: 'worker',
          actor: { kind: 'system' },
        }),
      },
    ])
    await pass()
    expect(alertCommands()).toHaveLength(1)

    // (d): the phase reads again: its alert closes, once.
    world.failing.clear()
    const good = await pass()
    expect(good.failed).toBe(0)
    expect(alertCommands().map((one) => one.command)).toEqual([
      expect.objectContaining({ type: 'payment_recovery.failing' }),
      { type: 'payment_recovery.recovered', phase: 'song_payments' },
    ])
    await pass()
    expect(alertCommands()).toHaveLength(2)

    // (e): nothing of the rows or of the guest in the alert or in any log line.
    const written = JSON.stringify([alertCommands(), log.error.mock.calls, log.warn.mock.calls])
    expect(written).not.toContain('Anna')
    expect(written).not.toContain('anna@example.test')
    expect(written).not.toContain('is taken')
  })

  it('reports each organisation’s overdue song hold at its own venue, whatever fails elsewhere (#1261)', async () => {
    const broken = newId('tn')
    const [one, other] = [newId('tn'), newId('tn')]
    const [oneVenue, otherVenue] = [newId('vn'), newId('vn')]
    const [oneHold, otherHold] = [newId('py'), newId('py')]
    world.organisations = [broken, one, other]
    world.failing.add(`${broken}:song_payments`)
    const overdue = {
      kind: 'song_request',
      state: 'held',
      songStepDue: true,
      songReconcileDue: false,
      overdueMs: ELEVEN_MINUTES,
    }
    world.rows.set(`${one}:song_payments`, [payment(oneHold, oneVenue, overdue)])
    world.rows.set(`${other}:song_payments`, [payment(otherHold, otherVenue, overdue)])
    const { send, pass } = harness()

    const summary = await pass()
    expect(summary).toMatchObject({ failed: 1, stuck: 2, prepared: 2 })
    expect(
      world.applied.map((applied) => [
        applied.context.tenantId,
        applied.context.venueId,
        applied.command,
      ]),
    ).toEqual([
      [one, oneVenue, { type: 'songs.hold_stuck', paymentId: oneHold }],
      [other, otherVenue, { type: 'songs.hold_stuck', paymentId: otherHold }],
    ])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('counts the failures in a row of each organisation and phase apart, and a good pass starts them again', async () => {
    const broken = newId('tn')
    world.organisations = [broken]
    world.rows.set(`${broken}:venue`, [{ id: newId('vn') }])
    const { pass, alertCommands } = harness()

    world.failing.add(`${broken}:probes`)
    await pass()
    await pass()
    // A good pass in between: the count starts again, so two more failures raise nothing.
    world.failing.clear()
    await pass()
    world.failing.add(`${broken}:probes`)
    await pass()
    await pass()
    expect(alertCommands()).toEqual([])
    // Another phase failing alongside has its own count.
    world.failing.add(`${broken}:orphan_tables`)
    await pass()
    expect(alertCommands().map((one) => one.command.phase)).toEqual(['probes'])
  })

  it('logs an alert that cannot be raised at error level, never lets it stop the run, and tries again on the next pass', async () => {
    const broken = newId('tn')
    const fine = newId('tn')
    const fineTable = newId('py')
    world.organisations = [broken, fine]
    world.failing.add(`${broken}:warnings`)
    world.rows.set(`${broken}:venue`, [{ id: newId('vn') }])
    world.rows.set(`${fine}:table_payments`, [payment(fineTable, newId('vn'))])
    world.throwing.add('payment_recovery.failing')
    const { log, send, pass, alertCommands } = harness()

    await pass()
    await pass()
    send.mockClear()
    const third = await pass()
    expect(third.prepared).toBe(1)
    expect(send).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ tenantId: fine, paymentId: fineTable }),
      expect.anything(),
    )
    expect(alertCommands()).toHaveLength(1)
    expect(log.error).toHaveBeenCalledWith(
      {
        tenantId: broken,
        phase: 'warnings',
        failure: { types: ['Error'], codes: [] },
      },
      'the payment recovery’s alert could not be raised',
    )

    // Not raised, so the next failed pass asks again, and this time it lands.
    world.throwing.clear()
    await pass()
    expect(alertCommands()).toHaveLength(2)
    await pass()
    expect(alertCommands()).toHaveLength(2)
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('Anna')
  })

  it('closes an alert a restarted worker left open, and asks nothing where none is open', async () => {
    const left = newId('tn')
    const clean = newId('tn')
    world.organisations = [left, clean]
    world.rows.set(`${left}:venue`, [{ id: newId('vn') }])
    world.rows.set(`${left}:open_alerts`, [{ phase: 'probes' }])
    world.rows.set(`${clean}:venue`, [{ id: newId('vn') }])
    const { pass, alertCommands } = harness()

    await pass()
    expect(alertCommands().map((one) => [one.context.tenantId, one.command])).toEqual([
      [left, { type: 'payment_recovery.recovered', phase: 'probes' }],
    ])
    // Read once: later good passes ask the database nothing more.
    await pass()
    expect(alertCommands()).toHaveLength(1)
  })
})
