// Quantities as exact decimal text, compared as the number they are (rule 8: never a float).

/** A decimal quantity as a scaled integer (6 places), so "2", "2.0" and "2.000000" compare equal. */
export function quantityKey(quantity: string): bigint {
  const negative = quantity.startsWith('-')
  const [whole = '0', fraction = ''] = (negative ? quantity.slice(1) : quantity).split('.')
  const scaled = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0').slice(0, 6) || '0')
  return negative ? -scaled : scaled
}

/** True when two decimal quantities are the same number. */
export function sameQuantity(a: string, b: string): boolean {
  return quantityKey(a) === quantityKey(b)
}
