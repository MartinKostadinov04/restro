'use client'

import { PAYMENT_MODES, type PaymentMode } from '@restro/core'
// The bar at the bottom of the screen while items are ticked: "Move to…" (#1450), "Payment mode…"
// (#218), only where pay first can take effect, and "Clear selection". Each is one atomic change for
// the whole selection: every ticked item changes, or none does. (D217: tags are given in the Tags
// view.)
import { XIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useComposer } from './composer-context'
import { UNSORTED_KEY } from './dnd'
import { useModeInSentence } from './item-sheet-payment-mode'
import { sectionTitle } from './labels'
import { listedSections } from './truth'

export function SelectionBar() {
  const t = useTranslations('composer.selection')
  const composer = useTranslations('composer')
  const owner = useTranslations('ownerSettings')
  const modes = useTranslations('options.payment_mode')
  const inSentence = useModeInSentence()
  const {
    view,
    selection,
    can,
    selected,
    moveSelectedTo,
    setPaymentMode,
    payFirstDefault,
    clearSelection,
  } = useComposer()
  const items = [...selected].filter((id) => view.items[id] !== undefined)
  const places = can('menu.item_place')
  if ((!places && !can('menu.item_pay_rule')) || items.length === 0) return null
  const from = selection === UNSORTED_KEY ? null : selection
  // The places "Move to…" on one item lists, without the section these items are in.
  const targets = listedSections(view).filter(({ id }) => id !== from)

  return (
    <section
      aria-label={t('label')}
      data-testid="selection-bar"
      // Beside the sidebar where it is drawn, so the bar never covers its foot.
      className="fixed inset-x-0 bottom-[calc(1rem+var(--venue-bar-offset,0px))] z-40 mx-auto flex w-fit max-w-[calc(100vw-2rem)] flex-wrap items-center justify-center gap-2 rounded-xl border bg-popover p-2 text-popover-foreground shadow-lg md:left-(--sidebar-width) md:max-w-[calc(100vw-var(--sidebar-width)-2rem)] md:group-has-data-[state=collapsed]/sidebar-wrapper:left-(--sidebar-width-icon)"
    >
      <span className="px-2 text-sm font-medium" data-testid="selection-count" aria-live="polite">
        {t('count', { count: items.length })}
      </span>

      {places ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="sm"
              disabled={targets.length === 0 && from === null}
              data-testid="move-selected"
            >
              {composer('actions.moveTo')}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="center"
            side="top"
            className="max-h-80 min-w-52 overflow-y-auto"
          >
            {targets.map(({ id, depth }) => (
              <DropdownMenuItem
                key={id}
                className="phone:min-h-11"
                onSelect={() => moveSelectedTo(id)}
                data-testid="move-target"
              >
                <span style={{ paddingInlineStart: `${Math.max(0, depth - 1) * 0.75}rem` }}>
                  {sectionTitle(view, id, composer('untitledSection'))}
                </span>
              </DropdownMenuItem>
            ))}
            {from === null ? null : (
              <>
                {targets.length > 0 ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem className="phone:min-h-11" onSelect={() => moveSelectedTo(null)}>
                  {composer('actions.removeFromSection')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {payFirstDefault === null || !can('menu.item_pay_rule') ? null : (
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
      )}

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
