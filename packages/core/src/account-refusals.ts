import type { PaymentRefusalCode } from './connectors/payment/schemas'

/**
 * The refusals that are about the venue's account and not about the card: the provider refuses
 * Restro's access to it, or the account can't take payments now. Another card would be refused too,
 * so no guest is asked for one (#1290).
 */
const ACCOUNT_REFUSAL_CODES: readonly PaymentRefusalCode[] = ['access_lost', 'account_restricted']

/** True for a refusal that is about the venue's account and not about the card. */
export const isAccountRefusal = (code: string | null): boolean =>
  ACCOUNT_REFUSAL_CODES.some((refusal) => refusal === code)
