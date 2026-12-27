'use client'

import { PAYMENT_MODES, type PaymentMode } from '@restro/core'
// The bar at the bottom of the screen while items are ticked: "Payment mode…" (#218) and "Clear
// selection". One atomic change for the whole selection: every ticked item changes, or none does.
// Ticks, and so the bar, are there only where pay first can take effect (D217: tags are given in
// the Tags view).
import { XIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useComposer } from './composer-context'
import { useModeInSentence } from './item-sheet-payment-mode'

export function SelectionBar() {
  const t = useTranslations('composer.selection')
  const owner = useTranslations('ownerSettings')
  const modes = useTranslations('options.payment_mode')
  const inSentence = useModeInSentence()
  const { view, selected, setPaymentMode, payFirstDefault, clearSelection } = useComposer()
  const items = [...selected].filter((id) => view.items[id] !== undefined)
  if (items.length === 0 || payFirstDefault === null) return null

  return (
    <section
      aria-label={t('label')}
      data-testid="selection-bar"
      className="fixed inset-x-0 bottom-[calc(1rem+var(--venue-bar-offset,0px))] z-40 mx-auto flex w-fit max-w-[calc(100vw-2rem)] flex-wrap items-center justify-center gap-2 rounded-xl border bg-popover p-2 text-popover-foreground shadow-lg"
    >
      <span className="px-2 text-sm font-medium" data-testid="selection-count" aria-live="polite">
        {t('count', { count: items.length })}
      </span>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="sm" variant="outline" data-testid="payment-mode">
            {owner('pf_sel')}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" side="top" className="min-w-56">
          <DropdownMenuLabel>{owner('pf_sel')}</DropdownMenuLabel>
          {[null, ...PAYMENT_MODES].map((mode: PaymentMode | null) => (
            <DropdownMenuItem
              key={mode ?? 'same'}
              onSelect={() => setPaymentMode(items, mode)}
              data-testid={`payment-mode-option-${mode ?? 'same'}`}
            >
              {mode === null
                ? owner('pf_i_same', { mode: inSentence(payFirstDefault) })
                : modes(mode)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={clearSelection}
        data-testid="clear-selection"
      >
        <XIcon aria-hidden />
        {t('clear')}
      </Button>
    </section>
  )
}
