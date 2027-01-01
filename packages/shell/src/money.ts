// R4 Money: amounts arrive as integer minor units and leave as text for the locale and the
// snapshot currency. The shell may format; it never computes a price (no sums, no products), and
// it never turns minor units into a float (`formatMoney` hands Intl an exact decimal string).
// The one sum it does is the guest's bag estimate (bag.ts), added up with core's money module
// (D72); every other amount a face shows comes from the platform.

import {
  type Currency,
  decimalToMinor,
  formatMoney,
  formatSignedMoney,
  type Locale,
  type Money,
  MoneyError,
  minorToDecimal,
} from '@restro/core'

import type { Strings } from './strings'

/** An amount as shown: the minor units it came from and its text. */
export interface ViewMoney {
  readonly minor: number
  readonly currency: Currency
  readonly text: string
}

/** A price as shown: `from` marks "from 12,50 €" (the cheapest way to order the item). */
export interface ViewPrice {
  readonly minor: number
  readonly currency: Currency
  /** The amount alone: "12,50 €". */
  readonly amount: string
  readonly from: boolean
  /** What a face prints: the amount, or "from …". */
  readonly text: string
}

/** One amount in the snapshot currency. */
export function viewMoney(money: Money, currency: Currency, locale: Locale): ViewMoney {
  return {
    minor: money.amount_minor,
    currency,
    text: formatMoney(money.amount_minor, currency, locale),
  }
}

/** An amount of integer minor units as shown. Throws (core's `MoneyError`) for anything that is not one. */
export function viewMinor(minor: number, currency: Currency, locale: Locale): ViewMoney {
  return { minor, currency, text: formatMoney(minor, currency, locale) }
}

/**
 * A signed amount of integer minor units as shown, for the POS's own amounts alone: a waiter's
 * discount line reads "-4,00 €" instead of throwing (#293, DA-8). Everything Restro prices goes
 * through `viewMinor`, which refuses a negative amount (rule 8). Still a format, never a sum.
 */
export function viewSignedMinor(minor: number, currency: Currency, locale: Locale): ViewMoney {
  return { minor, currency, text: formatSignedMoney(minor, currency, locale) }
}

/**
 * An amount a guest typed ("2,50", "3", "0.5") as minor units, through core's decimal conversion,
 * or null when it is not an amount of at most two decimals. Parsing only: nothing is computed.
 */
export function parseMinor(text: string): number | null {
  const decimal = text.trim().replace(',', '.')
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(decimal)) return null
  try {
    return decimalToMinor(decimal)
  } catch (error) {
    if (error instanceof MoneyError) return null
    throw error
  }
}

/** An amount as a guest would type it ("2.5" is "2.50"): what `parseMinor` reads back. */
export function typedMinor(minor: number): string {
  return minorToDecimal(minor)
}

/** An option's price delta, "+3,00 €". A delta of zero shows nothing (R8), and so does none. */
export function viewDelta(
  money: Money | null,
  currency: Currency,
  locale: Locale,
): ViewMoney | null {
  if (money === null || money.amount_minor === 0) return null
  const amount = viewMoney(money, currency, locale)
  return { ...amount, text: `+${amount.text}` }
}

/**
 * The item's price: `price_from` (the cheapest total, shown as "from …") when the snapshot has
 * one, otherwise the price, otherwise nothing (unpriced items have no price slot).
 */
export function viewPrice(
  price: Money | null,
  priceFrom: Money | null,
  currency: Currency,
  locale: Locale,
  strings: Strings,
): ViewPrice | null {
  const shown = priceFrom ?? price
  if (shown === null) return null
  const amount = formatMoney(shown.amount_minor, currency, locale)
  const from = priceFrom !== null
  return {
    minor: shown.amount_minor,
    currency,
    amount,
    from,
    text: from ? strings.fromPrice(amount) : amount,
  }
}
