// The platform-level gate on prepayments (#582; D136): a venue may ask for a prepayment only where
// this deployment allows it. Not switched on at a live venue until the venue's accountant has
// answered (questions P4–P6 in `docs/deliverables/2026-11-25-prepayment-online-receipt.md`), and
// that is the lead's call, so the gate is code, not a promise:
// - off by default: only `PREPAYMENTS_ALLOWED=true` opens it;
// - off in production whatever the setting says: `PAYMENTS_ENV=production` (real money) closes it,
//   and so does an unset or unknown `PAYMENTS_ENV`;
// - read by every side that could start one: the settings screen (the switch shows only here), the
//   booking request (no prepayment is written without it), the booking file (the page is told of
//   none) and the worker (no hold is asked for without it).
// Opening it in production is a change to this file, reviewed like any other.

/** The setting that opens the gate where the environment is not production. */
export const PREPAYMENTS_SETTING = 'PREPAYMENTS_ALLOWED'

/** The environments a prepayment may be asked in: never `production`. */
const OPEN_ENVIRONMENTS: readonly string[] = ['development', 'test', 'staging']

/** True where this deployment lets a venue ask for a prepayment. */
export function prepaymentsAllowed(env: Readonly<Record<string, string | undefined>>): boolean {
  const environment = (env.PAYMENTS_ENV ?? '').trim().toLowerCase()
  if (!OPEN_ENVIRONMENTS.includes(environment)) return false
  return (env[PREPAYMENTS_SETTING] ?? '').trim().toLowerCase() === 'true'
}
