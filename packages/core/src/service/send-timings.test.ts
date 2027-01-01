import { describe, expect, it } from 'vitest'

import { SERVICE_TIMINGS } from '../timings'
import {
  ADD_TRIES,
  AVAILABILITY_READS,
  BEFORE_READ_PAUSE_MS,
  BEFORE_READ_TRIES,
  BUDGET_WAIT_MS,
  closeLeaseSeconds,
  LEASE_MARGIN_MS,
  PRICE_READ_LIMIT_MS,
  slotLeaseSeconds,
} from './send-timings'
import { SLOT_CHECKING_SECONDS, SLOT_SENDING_SECONDS, SLOT_START_SECONDS } from './sent-order'

describe('the slot lease of each state', () => {
  it('outlasts the slowest run of its step, with a margin', () => {
    const read = BUDGET_WAIT_MS + SERVICE_TIMINGS.readTimeoutMs
    const write = BUDGET_WAIT_MS + SERVICE_TIMINGS.writeTimeoutMs
    const probe = BUDGET_WAIT_MS + SERVICE_TIMINGS.probeBudgetMs
    const lease = slotLeaseSeconds()
    // The probe (#79), the availability read (#80), then the read with its tries and pauses,
    // and the read of the current prices: its turn, then its answer (#1482).
    expect(lease.start * 1_000).toBeGreaterThanOrEqual(
      probe +
        (AVAILABILITY_READS + BEFORE_READ_TRIES) * read +
        (BEFORE_READ_TRIES - 1) * BEFORE_READ_PAUSE_MS +
        2 * PRICE_READ_LIMIT_MS +
        LEASE_MARGIN_MS,
    )
    // The write, and its further tries after a closed or locked bill.
    expect(lease.sending * 1_000).toBeGreaterThanOrEqual(ADD_TRIES * write + LEASE_MARGIN_MS)
    // The window, and the last read it started.
    expect(lease.checking * 1_000).toBeGreaterThanOrEqual(
      SERVICE_TIMINGS.readBackWindowMs + read + LEASE_MARGIN_MS,
    )
  })

  it('while an emptied bill is closed, outlasts the wait for the turn and the call (#1465)', () => {
    const write = BUDGET_WAIT_MS + SERVICE_TIMINGS.writeTimeoutMs
    expect(closeLeaseSeconds() * 1_000).toBeGreaterThanOrEqual(write + LEASE_MARGIN_MS)
    const slower = { ...SERVICE_TIMINGS, writeTimeoutMs: SERVICE_TIMINGS.writeTimeoutMs + 5_000 }
    expect(closeLeaseSeconds(slower)).toBe(closeLeaseSeconds() + 5)
  })

  it('is what the engine holds the slot for', () => {
    expect({
      start: SLOT_START_SECONDS,
      sending: SLOT_SENDING_SECONDS,
      checking: SLOT_CHECKING_SECONDS,
    }).toEqual(slotLeaseSeconds(SERVICE_TIMINGS))
  })

  it('moves with the timings', () => {
    const longer = { ...SERVICE_TIMINGS, readBackWindowMs: 120_000 }
    expect(slotLeaseSeconds(longer).checking).toBe(slotLeaseSeconds().checking + 60)
    const slowerProbe = { ...SERVICE_TIMINGS, probeBudgetMs: SERVICE_TIMINGS.probeBudgetMs + 5_000 }
    expect(slotLeaseSeconds(slowerProbe).start).toBe(slotLeaseSeconds().start + 5)
  })
})
