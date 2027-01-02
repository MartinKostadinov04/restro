'use client'

// A list of tables that starts folded (#1172, fix C): a long area is one button, "Show 18 tables",
// until someone opens it, and nothing opens by itself. The area's own header stays above it.
import { ChevronDownIcon, CircleAlertIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type ReactNode, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'

/** The mark of a folded list, in place of the ones inside it: one icon, with the mark's own name. */
export function FoldedLook() {
  const t = useTranslations('tonight')
  return (
    <CircleAlertIcon
      role="img"
      aria-label={t('lk_payment')}
      className="size-4 shrink-0 text-warning"
    />
  )
}

export function FoldedList({
  count,
  children,
  open: given,
  onOpenChange,
  needsLook = false,
}: {
  count: number
  children: ReactNode
  /** Set when the screen needs to know whether the list is open (it then keeps that state). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** A card payment of a table in the list needs a look: said while its own mark is folded away. */
  needsLook?: boolean
}) {
  const t = useTranslations('tables.fold')

  const [own, setOwn] = useState(false)
  const open = given ?? own
  const setOpen = (next: boolean) => {
    setOwn(next)
    onOpenChange?.(next)
  }
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="space-y-3" data-testid="fold">
      <div className="flex items-center gap-2">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="outline" size="sm" data-testid="fold-toggle">
            <ChevronDownIcon
              className={open ? 'transition-transform' : 'transition-transform -rotate-90'}
              aria-hidden
            />
            {open ? t('hide') : t('show', { count })}
          </Button>
        </CollapsibleTrigger>
        {needsLook && !open ? <FoldedLook /> : null}
      </div>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}
