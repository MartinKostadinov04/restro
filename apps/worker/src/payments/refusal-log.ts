// What a log line says about a payment provider's refusal: its word, its reach and the trace the
// provider package kept in safe shapes (a type, a status, a code, a request id). Never `detail`:
// the provider's own words can quote what a guest typed.

import type { PaymentRefusal } from '@restro/core'

/** The fields of a refusal that are safe to log, to spread into a log line. */
export function refusalFields(refusal: PaymentRefusal) {
  return {
    code: refusal.code,
    scope: refusal.scope,
    ...(refusal.trace === undefined ? {} : { trace: refusal.trace }),
  }
}
