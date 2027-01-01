// How long each step of a Send may take, and so how long the table's slot lease lasts in each
// state (#77). The worker bounds every wait itself (its turn at the POS instance's budget, each
// read, each write) and ends the read-back on a clock deadline, so a run always settles before its
// lease passes: the sweep settles only a sent order whose worker died, never one still being read
// back. Each lease is derived from the seam's timings, so tuning a timing moves its lease with it.

import { SERVICE_TIMINGS, type ServiceTimings } from '../timings'

/**
 * Tries of the sent order when its POS bill turns out closed or locked (D115: read the table again, the
 * next open bill or a new one). Nothing is written by a try that is refused.
 */
export const ADD_TRIES = 3

/** Tries of the read before the sent order, and the pause between two. */
export const BEFORE_READ_TRIES = 3
export const BEFORE_READ_PAUSE_MS = 1_000

/**
 * Reads of item availability before the sent order (#80): one, where the connector declares
 * `itemAvailability`. An incomplete one is not tried again: the POS's refusal still protects.
 */
export const AVAILABILITY_READS = 1

/**
 * The longest the read of the POS's current prices (#1482) waits for its turn, and then the longest
 * it may take to answer. Three seconds each: what a probe gives a healthy POS to answer, and a POS
 * slower than that is not worth a guest's wait for a check that never stops the order. So at worst
 * an order goes in six seconds later than without the check, and the card form of an order paid in
 * the app opens nine seconds later: there the check waits up to three seconds more, for the POS to
 * finish with another order first.
 */
export const PRICE_READ_LIMIT_MS = 3_000

/** How often the table is read back while a sent order is `checking`. */
export const READ_BACK_EVERY_MS = 5_000

/**
 * The longest a POS call waits for its turn at the instance's budget (one call at a time per
 * instance, shared with the floor reads and other tables' Sends). A call that gets no turn never
 * left: a read is incomplete, a sent order is Not sent. Starting value, tuned with the budgets.
 */
export const BUDGET_WAIT_MS = 15_000

/** Room for the database steps between POS calls (the state writes, the lease renewals). */
export const LEASE_MARGIN_MS = 15_000

export interface SlotLeaseSeconds {
  /**
   * From `sent_order.start`: the wait for the POS's turn among the tables, the probe the breaker
   * may ask for first (#79, after a write timed out), then the availability read (#80), the read
   * before the sent order, with its tries and pauses, and the read of the current prices (#1482).
   */
  readonly start: number
  /** From `sending`: the write, and its further tries after a closed or locked bill. */
  readonly sending: number
  /** From `checking`: the read-back window, then the last read it started. */
  readonly checking: number
}

/** The slot lease of each state, in whole seconds, for these timings. */
export function slotLeaseSeconds(timings: ServiceTimings = SERVICE_TIMINGS): SlotLeaseSeconds {
  const read = BUDGET_WAIT_MS + timings.readTimeoutMs
  const write = BUDGET_WAIT_MS + timings.writeTimeoutMs
  const probe = BUDGET_WAIT_MS + timings.probeBudgetMs
  const seconds = (ms: number) => Math.ceil((ms + LEASE_MARGIN_MS) / 1_000)
  return {
    start: seconds(
      BUDGET_WAIT_MS +
        probe +
        (AVAILABILITY_READS + BEFORE_READ_TRIES) * read +
        (BEFORE_READ_TRIES - 1) * BEFORE_READ_PAUSE_MS +
        2 * PRICE_READ_LIMIT_MS,
    ),
    sending: seconds(ADD_TRIES * write),
    checking: seconds(timings.readBackWindowMs + read),
  }
}

/**
 * How long the table's slot is held while Restro asks the POS to close an emptied bill (#1465): longer
 * than the wait for the POS's turn and the call's own time limit together. Were it shorter, an order or
 * a payment could write to the table while the call is still in the air.
 */
export function closeLeaseSeconds(timings: ServiceTimings = SERVICE_TIMINGS): number {
  return Math.ceil((BUDGET_WAIT_MS + timings.writeTimeoutMs + LEASE_MARGIN_MS) / 1_000)
}
