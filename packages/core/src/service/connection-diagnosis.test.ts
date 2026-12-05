// The diagnosis of a POS connection (#918): its strict schema holds fixed codes and numbers only,
// a breaker event moves it (the last good call, the last failure, the last five probes), the
// failure that explains a pause is one at or after the breaker opened, and a failure round-trips
// through a Log entry's flat details. The breaker decides exactly as without the diagnosis fields.
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { REFUSAL_CODES } from '../connectors/service/schemas'
import { type BreakerEvent, closedBreaker, stepBreaker } from './breaker'
import {
  type ConnectionDiagnosis,
  ConnectionDiagnosisSchema,
  diagnosisOf,
  diagnosisSince,
  emptyDiagnosis,
  failureLogDetails,
  failureOfLogDetails,
  failureView,
  noteDiagnosis,
  pauseFailure,
  RECENT_PROBES,
} from './connection-diagnosis'
import { FAILURE_CLASSES, NET_CODES, POS_CODES } from './connection-failure'

const T0 = Date.parse('2026-12-04T20:14:00.000Z')
const iso = (at: number) => new Date(at).toISOString()

describe('the diagnosis schema', () => {
  const full: ConnectionDiagnosis = {
    lastGood: { at: iso(T0 - 60_000), ms: 180 },
    lastFailure: {
      at: iso(T0),
      source: 'probe',
      class: 'http_5xx',
      ms: 412,
      httpStatus: 503,
    },
    recent: [{ at: iso(T0), outcome: 'bad', class: 'http_5xx', ms: 412 }],
  }

  it('takes a diagnosis of fixed codes and numbers', () => {
    expect(ConnectionDiagnosisSchema.parse(full)).toEqual(full)
    expect(ConnectionDiagnosisSchema.parse(emptyDiagnosis())).toEqual(emptyDiagnosis())
  })

  it('refuses any text that is not one of its codes', () => {
    const bad = (failure: Record<string, unknown>) =>
      ConnectionDiagnosisSchema.safeParse({
        ...full,
        lastFailure: { ...full.lastFailure, ...failure },
      }).success
    expect(bad({ message: 'connect ECONNREFUSED 10.0.0.1:443' })).toBe(false)
    expect(bad({ class: 'boom' })).toBe(false)
    expect(bad({ netCode: 'EPIPE' })).toBe(false)
    expect(bad({ netCode: 'CERT_HAS_EXPIRED' })).toBe(false)
    expect(bad({ posCode: 'https://user:secret@pos.example' })).toBe(false)
    expect(bad({ errorClass: 'TypeError' })).toBe(false)
    expect(bad({ httpStatus: 200 })).toBe(false)
    expect(bad({ ms: -1 })).toBe(false)
    expect(bad({ at: 'yesterday' })).toBe(false)
    expect(
      ConnectionDiagnosisSchema.safeParse({ ...full, lastGood: { at: iso(T0), body: '{}' } })
        .success,
    ).toBe(false)
  })

  it('keeps at most five probes', () => {
    const recent = Array.from({ length: RECENT_PROBES + 1 }, (_, i) => ({
      at: iso(T0 + i),
      outcome: 'good' as const,
      ms: 1,
    }))
    expect(ConnectionDiagnosisSchema.safeParse({ ...full, recent }).success).toBe(false)
  })

  it('keeps every refusal code and training mode as a POS code, and no other', () => {
    expect(POS_CODES).toEqual([...REFUSAL_CODES, 'training_mode'])
  })

  it('names every class and network code the ticket lists', () => {
    expect(FAILURE_CLASSES).toEqual([
      'timeout',
      'connect',
      'http_5xx',
      'http_4xx',
      'degraded',
      'slow',
      'unparseable',
      'refused',
      'unknown',
      'other',
    ])
    expect(NET_CODES).toContain('ECONNREFUSED')
    expect(NET_CODES).toContain('CERT_*')
  })

  it('reads a row written before the diagnosis as none', () => {
    expect(diagnosisOf({ breaker: {}, venueIds: [] })).toBeNull()
    expect(diagnosisOf({ diagnosis: { lastGood: 'x' } })).toBeNull()
    expect(diagnosisOf({ diagnosis: full })).toEqual(full)
  })
})

describe('noteDiagnosis', () => {
  const note = (events: readonly (readonly [number, BreakerEvent])[]) =>
    events.reduce((diagnosis, [at, event]) => noteDiagnosis(diagnosis, event, at), emptyDiagnosis())

  it('keeps the last good call with how long it took', () => {
    const diagnosis = note([[T0, { kind: 'call', ok: true, elapsedMs: 212.6 }]])
    expect(diagnosis).toEqual({ lastGood: { at: iso(T0), ms: 213 }, lastFailure: null, recent: [] })
  })

  it('keeps a failed call with its class, source call', () => {
    const diagnosis = note([
      [T0, { kind: 'call', ok: false, failure: { class: 'connect', netCode: 'ECONNREFUSED' } }],
    ])
    expect(diagnosis.lastFailure).toEqual({
      at: iso(T0),
      source: 'call',
      class: 'connect',
      netCode: 'ECONNREFUSED',
    })
  })

  it('gives a failed call without a class `other`, a timed-out write `timeout`', () => {
    expect(note([[T0, { kind: 'call', ok: false }]]).lastFailure).toMatchObject({
      source: 'call',
      class: 'other',
    })
    expect(note([[T0, { kind: 'write_timeout' }]]).lastFailure).toEqual({
      at: iso(T0),
      source: 'write',
      class: 'timeout',
    })
  })

  it('keeps a refusal with its code where it is one of the refusal codes', () => {
    expect(note([[T0, { kind: 'refused', cause: 'credentials' }]]).lastFailure).toEqual({
      at: iso(T0),
      source: 'call',
      class: 'refused',
      posCode: 'credentials',
    })
    expect(note([[T0, { kind: 'refused', cause: 'pos_unreachable' }]]).lastFailure).toEqual({
      at: iso(T0),
      source: 'call',
      class: 'refused',
    })
  })

  it('adds each probe to the last five, a good one as the last good answer', () => {
    const events: [number, BreakerEvent][] = [
      [T0, { kind: 'probe', outcome: 'bad', cause: null, ms: 3000, failure: { class: 'timeout' } }],
      [T0 + 15_000, { kind: 'probe', outcome: 'refused', cause: 'training_mode', ms: 90 }],
      ...Array.from({ length: 5 }, (_, i): [number, BreakerEvent] => [
        T0 + 30_000 * (i + 1),
        { kind: 'probe', outcome: 'good', cause: null, ms: 100 + i },
      ]),
    ]
    const diagnosis = note(events)
    expect(diagnosis.recent).toHaveLength(RECENT_PROBES)
    expect(diagnosis.recent.map((probe) => probe.outcome)).toEqual([
      'good',
      'good',
      'good',
      'good',
      'good',
    ])
    expect(diagnosis.lastGood).toEqual({ at: iso(T0 + 150_000), ms: 104 })
    expect(diagnosis.lastFailure).toEqual({
      at: iso(T0 + 15_000),
      source: 'probe',
      class: 'refused',
      ms: 90,
      posCode: 'training_mode',
    })
    const early = note(events.slice(0, 2))
    expect(early.recent).toEqual([
      { at: iso(T0), outcome: 'bad', class: 'timeout', ms: 3000 },
      { at: iso(T0 + 15_000), outcome: 'refused', class: 'refused', ms: 90 },
    ])
  })

  it('drops whatever else an event carries beside the fields', () => {
    const failure = {
      class: 'other',
      message: 'boom at https://admin:hunter2@pos.example/api',
    } as unknown as { class: 'other' }
    const diagnosis = note([[T0, { kind: 'call', ok: false, failure }]])
    expect(JSON.stringify(diagnosis)).not.toContain('hunter2')
    expect(ConnectionDiagnosisSchema.parse(diagnosis)).toEqual(diagnosis)
  })

  it('leaves the diagnosis alone for Unconfirmed orders and the clock', () => {
    const before = note([[T0, { kind: 'call', ok: true }]])
    expect(noteDiagnosis(before, { kind: 'unconfirmed', tableId: 'tb_x' }, T0 + 1)).toBe(before)
    expect(noteDiagnosis(before, { kind: 'tick' }, T0 + 1)).toBe(before)
  })

  it('always yields what the schema takes', () => {
    const failure = fc.record(
      {
        class: fc.constantFrom(...FAILURE_CLASSES),
        ms: fc.double({ min: -10, max: 1e9, noNaN: true }),
        httpStatus: fc.integer({ min: 400, max: 599 }),
        netCode: fc.constantFrom(...NET_CODES),
      },
      { requiredKeys: ['class'] },
    )
    const event: fc.Arbitrary<BreakerEvent> = fc.oneof(
      fc.record({
        kind: fc.constant('call' as const),
        ok: fc.boolean(),
        elapsedMs: fc.double({ min: 0, max: 1e6, noNaN: true }),
        failure,
      }),
      fc.record({ kind: fc.constant('write_timeout' as const), failure }),
      fc.record({ kind: fc.constant('refused' as const), cause: fc.string() }),
      fc.record({
        kind: fc.constant('probe' as const),
        outcome: fc.constantFrom('good' as const, 'bad' as const, 'refused' as const),
        cause: fc.option(fc.string(), { nil: null }),
        ms: fc.double({ min: 0, max: 1e6, noNaN: true }),
        failure,
      }),
    )
    fc.assert(
      fc.property(fc.array(event, { maxLength: 12 }), (events) => {
        const diagnosis = note(events.map((one, i) => [T0 + i * 1000, one] as const))
        expect(ConnectionDiagnosisSchema.safeParse(diagnosis).success).toBe(true)
      }),
    )
  })
})

describe('the breaker with the diagnosis fields', () => {
  it('decides exactly as without them', () => {
    const failure = { class: 'timeout', ms: 3000, httpStatus: 503 } as const
    const plain: fc.Arbitrary<BreakerEvent> = fc.oneof(
      fc.record({ kind: fc.constant('call' as const), ok: fc.boolean() }),
      fc.record({ kind: fc.constant('write_timeout' as const) }),
      fc.record({ kind: fc.constant('refused' as const), cause: fc.constant('credentials') }),
      fc.record({
        kind: fc.constant('unconfirmed' as const),
        tableId: fc.constantFrom('a', 'b', 'c'),
      }),
      fc.record({
        kind: fc.constant('probe' as const),
        outcome: fc.constantFrom('good' as const, 'bad' as const, 'refused' as const),
        cause: fc.constant(null),
      }),
      fc.record({ kind: fc.constant('tick' as const) }),
    )
    const withFields = (event: BreakerEvent): BreakerEvent =>
      event.kind === 'call' || event.kind === 'write_timeout' || event.kind === 'probe'
        ? { ...event, failure, ...(event.kind === 'probe' ? { ms: 3000 } : {}) }
        : event.kind === 'refused'
          ? { ...event, failure, ms: 10, source: 'probe' }
          : event
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.integer({ min: 0, max: 120_000 }), plain), { maxLength: 30 }),
        (steps) => {
          let a = closedBreaker()
          let b = closedBreaker()
          let at = T0
          for (const [gap, event] of steps) {
            at += gap
            const one = stepBreaker(a, event, at, () => 0.5)
            const two = stepBreaker(b, withFields(event), at, () => 0.5)
            expect(two).toEqual(one)
            a = one.state
            b = two.state
          }
        },
      ),
    )
  })
})

describe('diagnosisSince', () => {
  it('keeps only the probes at or after a new pause opened, and the last good and failed', () => {
    const before: ConnectionDiagnosis = {
      lastGood: { at: iso(T0 - 30_000), ms: 90 },
      lastFailure: { at: iso(T0), source: 'call', class: 'timeout', ms: 3000 },
      recent: [
        { at: iso(T0 - 120_000), outcome: 'bad', class: 'connect', ms: 12 },
        { at: iso(T0 - 30_000), outcome: 'good', ms: 90 },
        { at: iso(T0), outcome: 'bad', class: 'timeout', ms: 3000 },
      ],
    }
    expect(diagnosisSince(before, T0)).toEqual({ ...before, recent: [before.recent[2]] })
    expect(diagnosisSince(before, T0 + 1).recent).toEqual([])
    expect(diagnosisSince(emptyDiagnosis(), T0)).toEqual(emptyDiagnosis())
  })
})

describe('pauseFailure', () => {
  const diagnosis = (at: number): ConnectionDiagnosis => ({
    lastGood: null,
    lastFailure: { at: iso(at), source: 'call', class: 'connect' },
    recent: [],
  })

  it('explains a pause by a failure at or after the breaker opened', () => {
    expect(pauseFailure(diagnosis(T0), { open: { since: T0 } })).toMatchObject({
      class: 'connect',
    })
    expect(pauseFailure(diagnosis(T0 + 1), { open: { since: T0 } })).not.toBeNull()
  })

  it('not by an older one, and not without a diagnosis', () => {
    expect(pauseFailure(diagnosis(T0 - 1), { open: { since: T0 } })).toBeNull()
    expect(pauseFailure(null, { open: { since: T0 } })).toBeNull()
    expect(pauseFailure(emptyDiagnosis(), { open: { since: T0 } })).toBeNull()
  })

  it('takes the last failure where the breaker on the row is unreadable', () => {
    expect(pauseFailure(diagnosis(T0), {})).not.toBeNull()
    expect(pauseFailure(diagnosis(T0), null)).not.toBeNull()
  })
})

describe('a failure in a Log entry', () => {
  it('goes there as flat facts and comes back', () => {
    const failure = {
      class: 'http_5xx',
      ms: 412,
      httpStatus: 503,
      netCode: 'ECONNRESET',
      posCode: 'credentials',
      errorClass: 'SimPosConnectorError',
    } as const
    const details = failureLogDetails(failure)
    expect(details).toEqual({
      failureClass: 'http_5xx',
      failureMs: 412,
      httpStatus: 503,
      netCode: 'ECONNRESET',
      posCode: 'credentials',
      errorClass: 'SimPosConnectorError',
    })
    expect(failureOfLogDetails({ pauseId: 'pa_x', ...details })).toEqual(failure)
  })

  it('reads none from an entry without one, or with a bad one', () => {
    expect(failureOfLogDetails({ pauseId: 'pa_x', scope: 'connection' })).toBeNull()
    expect(failureOfLogDetails({ failureClass: 'not a class' })).toBeNull()
  })
})

describe('failureView', () => {
  const failure = { class: 'http_5xx', httpStatus: 503, ms: 812 } as const

  it('gives everyone the class and time, and the codes to Restro’s team only', () => {
    expect(failureView(failure, false)).toEqual({ class: 'http_5xx', ms: 812, team: null })
    expect(failureView(failure, true)).toEqual({ class: 'http_5xx', ms: 812, team: failure })
    expect(failureView({ class: 'connect', netCode: 'ENOTFOUND' }, false)).toEqual({
      class: 'connect',
      ms: null,
      team: null,
    })
    expect(failureView(null, true)).toBeNull()
  })
})
