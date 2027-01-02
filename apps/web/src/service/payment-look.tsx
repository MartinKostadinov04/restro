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

/** The line of a table's payment the provider answered after it had ended (`EndedAnswer`). */
const LATE_LINES = {
  charged: 'lk_late_charged',
  not_charged: 'lk_late_not_charged',
  all: 'lk_late_all',
  some: 'lk_late_some',
  none: 'lk_late_none',
} as const

/**
 * The line that says what is true of the payment; null where the label stands alone: a song request
 * whose payment the provider answered after it had ended. A provider with no name here has its own
 * line wherever "the payment provider" cannot simply take the name's place.
 */
function lineOf(
  t: ReturnType<typeof useTranslations<'tonight'>>,
  { look, provider, answer }: LookView,
  source: string,
): string | null {
  switch (look) {
    case 'open':
      return t('lk_open')
    case 'unknown':
      return provider === null ? t('lk_unknown_n') : t('lk_unknown', { provider })
    case 'unknown_answered': {
      if (answer === undefined) return null
      if (provider !== null) return t(LATE_LINES[answer], { provider })
      if (answer === 'some') return t('lk_late_some_n')
      const line = t(LATE_LINES[answer], { provider: t('pb_provider_none') })
      // The English line starts with the name.
      return line.charAt(0).toUpperCase() + line.slice(1)
    }
    case 'locked':
      return t('lk_locked', { source })
    case 'locked_charged':
      return provider === null
        ? t('lk_locked_charged_n', { source })
        : t('lk_locked_charged', { provider, source })
    case 'locked_order':
      return t('lk_locked_order', { source })
    case 'locked_order_charged':
      return t('lk_locked_order_charged', { source })
  }
}

/** The mark with a line for each thing that is true of a table's or a song request's payment. */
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
  const lines = looks.flatMap((look) => lineOf(t, look, source ?? t('source_none')) ?? [])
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
