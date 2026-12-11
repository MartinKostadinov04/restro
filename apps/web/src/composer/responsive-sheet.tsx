'use client'

// "Everything about one thing" (docs/guides/operational-screens.md, Patterns): a side sheet on a
// wide screen, a bottom drawer on a phone, chosen the way the field editor chooses (`useIsMobile`,
// fields/field-editor-sheet.tsx). The composer's item sheet and Tags panel share it; the content
// scrolls inside, so every tab and action stays reachable in either.
import type { ReactNode } from 'react'

import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { cn } from '@/lib/utils'

export function ResponsiveSheet({
  open,
  onOpenChange,
  testId,
  sheetClassName,
  titleTestId,
  title,
  description,
  busy,
  children,
}: {
  open: boolean
  onOpenChange?: ((open: boolean) => void) | undefined
  testId: string
  /** The width of the side sheet above the phone breakpoint. */
  sheetClassName: string
  titleTestId?: string
  title: ReactNode
  description: ReactNode
  busy?: boolean
  children: ReactNode
}) {
  const isMobile = useIsMobile()
  if (isMobile) {
    return (
      <Drawer open={open} {...(onOpenChange ? { onOpenChange } : {})}>
        <DrawerContent className="max-h-[85svh] gap-0" data-testid={testId} aria-busy={busy}>
          <DrawerHeader className="border-b text-left">
            <DrawerTitle data-testid={titleTestId}>{title}</DrawerTitle>
            <DrawerDescription asChild>
              <div className="flex flex-wrap items-center gap-2">{description}</div>
            </DrawerDescription>
          </DrawerHeader>
          {children}
        </DrawerContent>
      </Drawer>
    )
  }
  return (
    <Sheet open={open} {...(onOpenChange ? { onOpenChange } : {})}>
      <SheetContent
        side="right"
        className={cn('w-full gap-0 p-0', sheetClassName)}
        data-testid={testId}
        aria-busy={busy}
      >
        <SheetHeader className="border-b pr-12">
          <SheetTitle data-testid={titleTestId}>{title}</SheetTitle>
          <SheetDescription asChild>
            <div className="flex flex-wrap items-center gap-2">{description}</div>
          </SheetDescription>
        </SheetHeader>
        {children}
      </SheetContent>
    </Sheet>
  )
}
