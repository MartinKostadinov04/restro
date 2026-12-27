// What watches a payment provider's refusals in a test file whose tests share one venue (#1290): the
// breakers and the proofs a refused access starts. A test that has the provider refuse Restro may
// leave paying paused at the venue, as it should; `fresh` waits for the proofs that still run, takes
// card payments up again and forgets both registries. It also closes the alert about an account that
// was lost: `removed-access.ts` connects the venue again without the reading that would close it.
import { PaymentBreakers } from '../src/jobs/payment-breaker'
import { AccessProofs } from '../src/payments/access-proof'

type Query = (sql: string, values?: unknown[]) => Promise<unknown>

export function accessWatch(query: Query, venueId: () => string) {
  let breakers = new PaymentBreakers()
  let accessProofs = new AccessProofs()
  return {
    deps: () => ({ breakers, accessProofs }),
    /** Waits for the proofs that run now. */
    settled: () => accessProofs.settled(),
    async fresh(): Promise<void> {
      await accessProofs.settled()
      breakers = new PaymentBreakers()
      accessProofs = new AccessProofs()
      await query(
        `update restro.payment_accounts set paying_paused_at = null, breaker = null
          where venue_id = $1`,
        [venueId()],
      )
      await query(
        `update restro.alerts set done_at = now(), done_by = 'system', via = 'worker'
          where venue_id = $1 and done_at is null and subject_id = $1
            and kind in ('payment_access_refused', 'payment_access_refused_team',
                         'payment_key_refused', 'payment_permission_missing',
                         'payment_account_lost', 'payment_call_refused')`,
        [venueId()],
      )
    },
  }
}
