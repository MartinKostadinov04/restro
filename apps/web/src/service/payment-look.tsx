'use client'

// "Card payment needs a look" (#1290, D214): the mark on a table, a booking, a song request and a
// waiting refund, and the line its opening shows. One label for every cause; the line says what is
// true of the payment, never why. No amount, no guest's name and no reason: the payment's own line
// keeps those and its permission.
import { CircleAlertIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import type { LookView } from '@/server/paying-flag'

/**
 * The mark: its icon and its label, which wraps rather than being cut. A badge's own curved ends
 * would cut the letters in the corners of a label on several lines.
 */
export function LookMark({ of = 'payment' }: { of?: 'payment' | 'refund' }) {
  const t = useTranslations('tonight')
  return (
    <Badge
      variant="warning"
      className="max-w-full shrink rounded-md text-left whitespace-normal"
      data-testid="payment-look"
    >
      <CircleAlertIcon aria-hidden className="shrink-0" />
      {t(of === 'refund' ? 'lk_refund' : 'lk_payment')}
    </Badge>
  )
}

/**
 * The mark with a line for each thing that is true of a table's or a song request's payment. A
 * payment none of the lines fits shows the label alone: one whose items are still set aside though
 * a card was charged, one the provider answered after it had ended as not known, an order paid first
 * that may be at the POS, and an unknown one at a provider that has no name here.
 */
export function PaymentLooks({
  looks,
  source,
  className,
}: {
  looks: readonly LookView[]
  /** The POS's name; null for a venue with none. */
  source: string | null
  className?: string
}) {
  const t = useTranslations('tonight')
  if (looks.length === 0) return null
  const lines = looks.flatMap(({ look, provider }) => {
    if (look === 'open') return [t('lk_open')]
    if (look === 'unknown') return provider === null ? [] : [t('lk_unknown', { provider })]
    if (look === 'locked') return [t('lk_locked', { source: source ?? t('source_none') })]
    return []
  })
  return (
    <div className={cn('space-y-1', className)} data-testid="payment-looks">
      <LookMark />
      {[...new Set(lines)].map((line) => (
        <p
          key={line}
          className="text-base [overflow-wrap:anywhere]"
          data-testid="payment-look-line"
        >
          {line}
        </p>
      ))}
    </div>
  )
}
