'use client'

// How one item is paid (#218; D113, D122 §5), as the item panel and the bulk edit word it: null =
// "Same as the venue". The panel's radios are in item-panel-fields.tsx.
import { PAYMENT_MODES, type PaymentMode } from '@restro/core'
import { useLocale, useTranslations } from 'next-intl'

/** The item's own choice, or null for "Same as the venue". */
export type ItemPaymentChoice = PaymentMode | null

/** What a saved value of the field means: a mode, or none. */
export function paymentChoiceOf(value: unknown): ItemPaymentChoice {
  return PAYMENT_MODES.find((mode) => mode === value) ?? null
}

/** A mode's label inside a sentence: lower case in Bulgarian, as the plan words it. */
export function useModeInSentence(): (mode: PaymentMode) => string {
  const modes = useTranslations('options.payment_mode')
  const locale = useLocale()
  return (mode) => (locale === 'bg' ? modes(mode).toLocaleLowerCase('bg') : modes(mode))
}
