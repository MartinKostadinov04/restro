// What a booking's prepayment may be at a venue (#582, D136): whether the platform's gate lets the
// switch show (`prepaymentsAllowed`: off by default and always off in production), whether the
// venue's Paying is set up, and the smallest amount its payment account takes, read from the
// provider's declared capabilities through the connectors' registry (no provider is named here, and
// nothing reaches a provider: `minimumMinor` is a plain table of the provider's minimums).
import {
  CARD_FLOOR_MINOR,
  CURRENCIES,
  type Currency,
  prepaymentsAllowed,
} from '@restro/core'
import { readPayingConnection } from '@restro/core/service'
import type { Venue } from '@restro/db'

import { providerOf } from '../connectors/providers'
import { getPool } from './db'

/** The venue's prepayment terms, as the settings and the sheet need them. */
export interface PrepaymentTerms {
  /** The platform's gate is open here (staging, development or a test, and switched on). */
  readonly allowed: boolean
  /** The venue's payment account is connected and every check passes. */
  readonly payingOn: boolean
  /** The venue's currency. */
  readonly currency: Currency
  /** The smallest amount the venue's payment account takes, minor units of `currency`. */
  readonly minimumMinor: number
}

/** The venue's currency as the money module knows it; the platform's default otherwise. */
function currencyOf(venue: Pick<Venue, 'currency'>): Currency {
  return CURRENCIES.find((c): c is Currency => c === venue.currency) ?? 'EUR'
}

/**
 * The venue's prepayment terms. With the gate closed nothing else is read: the screens show no
 * prepayment at all.
 */
export async function prepaymentTermsOf(
  tenantId: string,
  venue: Pick<Venue, 'id' | 'currency'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<PrepaymentTerms> {
  const currency = currencyOf(venue)
  if (!prepaymentsAllowed(env)) {
    return { allowed: false, payingOn: false, currency, minimumMinor: CARD_FLOOR_MINOR }
  }
  const connection = await readPayingConnection(getPool(), tenantId, venue.id)
  const provider = providerOf(connection.providerKind, env)
  return {
    allowed: true,
    payingOn: connection.readiness.on,
    currency,
    minimumMinor: Math.max(provider?.minimumMinor(currency) ?? CARD_FLOOR_MINOR, 1),
  }
}
