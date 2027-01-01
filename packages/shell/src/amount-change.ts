// A price that changed between what a guest's page showed and the send (D222 point 6): the shape the
// booking page's and the song screen's answers carry it in. The order's own, which names an item,
// is `PriceChangeSchema` of `guest-api.ts`.
import { CURRENCIES } from '@restro/core'
import { z } from 'zod'

/** What the page showed and what it costs now, in minor units; 0 is free, or no prepayment. */
export const AmountChangeSchema = z.strictObject({
  oldMinor: z.int().nonnegative(),
  newMinor: z.int().nonnegative(),
  currency: z.enum(CURRENCIES),
})

export type AmountChange = z.output<typeof AmountChangeSchema>

/**
 * The refusal that asks the guest first. Its own branch of an answer and not one of the codes with
 * a sentence: the page shows both amounts and the guest confirms the new one or steps back.
 */
export const AmountChangedRefusalSchema = z.strictObject({
  ok: z.literal(false),
  refusal: z.literal('price_changed'),
  change: AmountChangeSchema,
})

/** The change a command's refusal carries, or null where the refusal is another one. */
export function amountChangeOf(
  code: string,
  details: Readonly<Record<string, unknown>>,
): AmountChange | null {
  if (code !== 'price_changed') return null
  const { oldMinor, newMinor, currency } = details
  return AmountChangeSchema.safeParse({ oldMinor, newMinor, currency }).data ?? null
}
