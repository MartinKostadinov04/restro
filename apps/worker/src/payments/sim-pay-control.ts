// The simulated payment provider's control (#597): what the simulated POS's `/control` calls are
// for the till, this is for the card provider. A test or a walk outside this process makes the
// next `hold`, `capture` or `release` of the simulated provider refuse with a named code, makes the
// next card the guest presents be declined by the bank, or clears what it set. The engine's faults
// were reachable only from inside the worker's own process before, so no browser could ever meet a
// refused card.
//
// It exists only where the process runs the simulated provider (`simPayControl` in
// ../connectors.ts): without `WORKER_PAYMENTS_SIM=on` there is no control and the health server has
// no route for it at all, and the simulator itself is refused in production. Where it exists it is
// an internal endpoint like the others (health-server.ts): `POST`, a private host name only, the
// service token as a bearer. It changes only the next call of the simulator; it holds no guest data
// and answers none.

import { PAYMENT_REFUSAL_CODES } from '@restro/core'
import type { SimPayEngine, SimPayStep } from '@restro/sim-pay'
import { z } from 'zod'

import type { Logger } from '../logger'

/** Where the control listens, beside the other internal endpoints. */
export const SIM_PAY_CONTROL_PATH = '/internal/sim-pay/control'

/** The largest request body read, in bytes. */
export const MAX_SIM_PAY_CONTROL_BODY_BYTES = 1024

/** The steps a refusal can be set on, as a walk names them, and the engine's own name for each. */
const STEPS = {
  hold: 'createHold',
  capture: 'capture',
  release: 'release',
} as const satisfies Record<string, SimPayStep>

/** What a caller asks. */
export const SimPayControlRequestSchema = z.discriminatedUnion('do', [
  /** The next call of `step` is refused with `code`. */
  z.strictObject({
    do: z.literal('refuse'),
    step: z.enum(['hold', 'capture', 'release']),
    code: z.enum(PAYMENT_REFUSAL_CODES),
  }),
  /** The next card the guest presents at the form is declined by the bank. */
  z.strictObject({ do: z.literal('decline_card') }),
  /** Everything set here, and every other scripted fault, is cleared. */
  z.strictObject({ do: z.literal('clear') }),
])
export type SimPayControlRequest = z.output<typeof SimPayControlRequestSchema>

/** The answer: what is now set, restated. */
export interface SimPayControlAnswer {
  readonly status: 'accepted'
  readonly set: SimPayControlRequest
}

/** The control over one engine (the process's shared one). */
export type SimPayControl = (request: SimPayControlRequest) => Promise<SimPayControlAnswer>

export function createSimPayControl(engine: SimPayEngine, log: Logger): SimPayControl {
  return async (request) => {
    switch (request.do) {
      case 'refuse':
        engine.fault(STEPS[request.step], { kind: 'refuse', code: request.code })
        break
      case 'decline_card':
        engine.declineNextCard()
        break
      case 'clear':
        engine.clearFaults()
        break
    }
    log.info({ control: request }, 'the simulated payment provider was set from outside')
    return { status: 'accepted', set: request }
  }
}
