'use client'

// A list of tables that starts folded (#1172, fix C): a long area is one button, "Show 18 tables",
// until someone opens it, and nothing opens by itself. The area's own header stays above it.
import { ChevronDownIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type ReactNode, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'

export function FoldedList({
  count,
  children,
  open: given,
  onOpenChange,
}: {
  count: number
  children: ReactNode
  /** Set when the screen needs to know whether the list is open (it then keeps that state). */
  open?: boolean
  onOpenChange?: (open: boolean) => void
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
      <CollapsibleTrigger asChild>
        <Button type="button" variant="outline" size="sm" data-testid="fold-toggle">
          <ChevronDownIcon
            className={open ? 'transition-transform' : 'transition-transform -rotate-90'}
            aria-hidden
          />
          {open ? t('hide') : t('show', { count })}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  )
}
