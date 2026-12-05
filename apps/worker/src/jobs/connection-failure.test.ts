// Why a POS connection fails (#918): the class a probe or a call is given, with fixed codes and
// numbers only. A thrown error's message, a response body, a URL or a host never reaches it.

import { BarsyHttpError, BarsyTimeoutError } from '@restro/barsy'
import type { ProbeResult } from '@restro/core'
import {
  BREAKER,
  ConnectionDiagnosisSchema,
  emptyDiagnosis,
  noteDiagnosis,
} from '@restro/core/service'
import { SimPosConnectorError } from '@restro/sim-pos'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { probeOnce } from './connection'
import { failureOfError, failureOfProbe, readingFailure } from './connection-failure'
import { InstanceBudgets } from './floor'

const LIVE: ProbeResult = { kind: 'answered', mode: 'live', degraded: null, fiscalDevice: null }
const SECRET = 'hunter2-made-up-secret'
const URL_WITH_SECRET = `https://pos.example.test/api?token=${SECRET}`

/** An error the way Node's fetch throws one: a TypeError whose cause holds the code. */
const fetchFailed = (code: string) =>
  new TypeError(`fetch failed for ${URL_WITH_SECRET}`, {
    cause: Object.assign(new Error(`connect ${code} 10.0.0.1:443 ${SECRET}`), { code }),
  })

const ctx = { method: 'probe', bid: null, requestId: null, durationMs: 12 }

describe('failureOfError', () => {
  it('takes a network code from the cause chain, and nothing of the text', () => {
    expect(failureOfError(fetchFailed('ECONNREFUSED'), 40)).toEqual({
      class: 'connect',
      netCode: 'ECONNREFUSED',
      ms: 40,
    })
    expect(failureOfError(fetchFailed('ENOTFOUND'))).toEqual({
      class: 'connect',
      netCode: 'ENOTFOUND',
    })
    expect(failureOfError(fetchFailed('CERT_HAS_EXPIRED'))).toEqual({
      class: 'connect',
      netCode: 'CERT_*',
    })
  })

  it('keeps an HTTP status only where the connector’s error type exposes it', () => {
    expect(failureOfError(new BarsyHttpError(ctx, 503), 80)).toEqual({
      class: 'http_5xx',
      httpStatus: 503,
      ms: 80,
    })
    expect(failureOfError(new BarsyHttpError(ctx, 404))).toEqual({
      class: 'http_4xx',
      httpStatus: 404,
    })
    // A status outside 400–599 is not an HTTP failure.
    expect(failureOfError(Object.assign(new Error('x'), { status: 200 })).class).toBe('other')
  })

  it('takes an abort or a connector’s timeout error as a timeout', () => {
    expect(failureOfError(new DOMException('aborted', 'AbortError')).class).toBe('timeout')
    expect(failureOfError(new BarsyTimeoutError(ctx, 30_000)).class).toBe('timeout')
    expect(
      failureOfError(Object.assign(new Error('late'), { code: 'UND_ERR_HEADERS_TIMEOUT' })).class,
    ).toBe('timeout')
  })

  it('takes a schema failure as unparseable', () => {
    const zod = z.object({ a: z.string() }).safeParse({ a: SECRET.length })
    expect(zod.success).toBe(false)
    expect(failureOfError(zod.error).class).toBe('unparseable')
    expect(failureOfError(new SimPosConnectorError('unexpected_answer', SECRET)).class).toBe(
      'unparseable',
    )
  })

  it('names only our own error classes, and an unknown code is no network code', () => {
    expect(failureOfError(new SimPosConnectorError('bad_request', SECRET))).toEqual({
      class: 'other',
      errorClass: 'SimPosConnectorError',
    })
    expect(failureOfError(Object.assign(new Error(SECRET), { code: 'EWHATEVER' }))).toEqual({
      class: 'other',
    })
    class SomeLibraryError extends Error {
      override name = 'SomeLibraryError'
    }
    expect(failureOfError(new SomeLibraryError(SECRET))).toEqual({ class: 'other' })
    expect(failureOfError(SECRET)).toEqual({ class: 'other' })
  })
})

describe('failureOfProbe and readingFailure', () => {
  it('classes an answer that is not good', () => {
    expect(failureOfProbe(LIVE, 200)).toBeNull()
    expect(failureOfProbe({ ...LIVE, degraded: true }, 200)).toEqual({ class: 'degraded', ms: 200 })
    expect(failureOfProbe(LIVE, BREAKER.probeBudgetMs + 1)).toEqual({
      class: 'slow',
      ms: BREAKER.probeBudgetMs + 1,
    })
    expect(failureOfProbe({ ...LIVE, mode: 'training' }, 200)).toEqual({
      class: 'refused',
      ms: 200,
      posCode: 'training_mode',
    })
    expect(failureOfProbe({ kind: 'unknown', reason: URL_WITH_SECRET }, 200)).toEqual({
      class: 'unknown',
      ms: 200,
    })
  })

  it('takes a reading of the wrong shape as unparseable, an incomplete one as unknown', () => {
    expect(readingFailure(false, 5)).toEqual({ class: 'unparseable', ms: 5 })
    expect(readingFailure(true)).toEqual({ class: 'unknown' })
  })
})

describe('probeOnce classifies', () => {
  const log = { warn: vi.fn() } as never
  const env = { log, now: () => new Date('2026-12-05T20:00:00Z') }
  const ref = { tenantId: 'tn_x', integrationId: 'in_x' }
  const connectorOf = (probe: () => Promise<unknown>) => ({ probe, callsPerSecond: 10 }) as never
  /** A clock that moves `step` ms per read. */
  const steps = (step: number) => {
    let at = -step
    return () => {
      at += step
      return at
    }
  }
  const run = (probe: () => Promise<unknown>, step = 120) =>
    probeOnce(env, ref, connectorOf(probe), { budgets: new InstanceBudgets(), clock: steps(step) })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('a probe past its budget as a timeout', async () => {
    vi.useFakeTimers()
    const pending = run(() => new Promise(() => {}))
    await vi.advanceTimersByTimeAsync(BREAKER.probeBudgetMs + 10)
    expect(await pending).toEqual({
      outcome: 'bad',
      cause: null,
      ms: BREAKER.probeBudgetMs,
      failure: { class: 'timeout', ms: BREAKER.probeBudgetMs },
    })
  })

  it('a refused connection, an unknown host, an HTTP 503 and an unknown code', async () => {
    const thrown = (error: unknown) => run(async () => Promise.reject(error))
    expect(await thrown(fetchFailed('ECONNREFUSED'))).toEqual({
      outcome: 'bad',
      cause: null,
      ms: 120,
      failure: { class: 'connect', netCode: 'ECONNREFUSED', ms: 120 },
    })
    expect(await thrown(fetchFailed('ENOTFOUND'))).toMatchObject({
      failure: { class: 'connect', netCode: 'ENOTFOUND' },
    })
    expect(await thrown(new BarsyHttpError(ctx, 503))).toMatchObject({
      outcome: 'bad',
      failure: { class: 'http_5xx', httpStatus: 503 },
    })
    const other = await thrown(Object.assign(new Error(SECRET), { code: 'EODDITY' }))
    expect(other).toMatchObject({ outcome: 'bad', failure: { class: 'other' } })
    expect(other).not.toHaveProperty('failure.netCode')
  })

  it('a degraded, a slow, a malformed and a training-mode answer', async () => {
    expect(await run(async () => ({ ...LIVE, degraded: true }))).toEqual({
      outcome: 'bad',
      cause: null,
      ms: 120,
      failure: { class: 'degraded', ms: 120 },
    })
    expect(await run(async () => LIVE, BREAKER.probeBudgetMs + 500)).toMatchObject({
      outcome: 'bad',
      failure: { class: 'slow' },
    })
    expect(await run(async () => ({ kind: 'answered', mode: SECRET }))).toMatchObject({
      outcome: 'bad',
      failure: { class: 'unparseable' },
    })
    expect(await run(async () => ({ ...LIVE, mode: 'training' }))).toEqual({
      outcome: 'refused',
      cause: 'training_mode',
      ms: 120,
      failure: { class: 'refused', ms: 120, posCode: 'training_mode' },
    })
  })

  it('a good probe with its time and no failure', async () => {
    expect(await run(async () => LIVE)).toEqual({ outcome: 'good', cause: null, ms: 120 })
  })

  it('never lets an error’s text into the diagnosis it feeds', async () => {
    const verdicts = await Promise.all(
      [
        fetchFailed('ECONNRESET'),
        new Error(URL_WITH_SECRET),
        new SimPosConnectorError('bad_request', SECRET),
      ].map((error) => run(async () => Promise.reject(error))),
    )
    let diagnosis = emptyDiagnosis()
    for (const verdict of verdicts) {
      if (verdict === 'no_turn') throw new Error('the probe never left')
      diagnosis = noteDiagnosis(diagnosis, { kind: 'probe', ...verdict }, Date.now())
    }
    expect(ConnectionDiagnosisSchema.parse(diagnosis)).toEqual(diagnosis)
    const text = JSON.stringify(diagnosis)
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain('example.test')
    expect(text).not.toContain('10.0.0.1')
    expect(diagnosis.recent).toHaveLength(3)
  })
})
