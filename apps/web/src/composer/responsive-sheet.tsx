'use client'

// "Everything about one thing" (docs/guides/operational-screens.md, Patterns): a side sheet on a
// wide screen, a bottom drawer on a phone, chosen the way the field editor chooses (`useIsMobile`,
// fields/field-editor-sheet.tsx). The composer's item sheet, names panel and "Add items" share it; the content
// scrolls inside, so every tab and action stays reachable in either.
import { XIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type ReactNode, useLayoutEffect, useRef } from 'react'

import {
  Drawer,
  DrawerClose,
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
  const ui = useTranslations('ui')
  // Where focus was when the sheet opened, so closing it (the close key included) hands focus
  // back there. A layout effect runs before the dialog moves focus into itself.
  const opener = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (open && document.activeElement instanceof HTMLElement) {
      opener.current = document.activeElement
    }
  }, [open])
  if (isMobile) {
    return (
      <Drawer open={open} {...(onOpenChange ? { onOpenChange } : {})}>
        <DrawerContent
          className="max-h-[85svh] gap-0"
          data-testid={testId}
          aria-busy={busy}
          onCloseAutoFocus={(event) => {
            if (opener.current?.isConnected) {
              event.preventDefault()
              opener.current.focus()
            }
          }}
        >
          <DrawerHeader className="relative border-b pr-12 text-left">
            <DrawerTitle data-testid={titleTestId}>{title}</DrawerTitle>
            <DrawerDescription asChild>
              <div className="flex flex-wrap items-center gap-2">{description}</div>
            </DrawerDescription>
            {/* A swipe is no way out for a screen reader or a single pointer (WCAG 2.5.1, 2.5.7):
              the same close key as the side sheet's, in a 44 px box. */}
            <DrawerClose className="absolute top-0.5 right-0.5 flex size-11 items-center justify-center rounded-xs opacity-70 transition-opacity hover:opacity-100 focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:outline-hidden">
              <XIcon className="size-4" aria-hidden />
              <span className="sr-only">{ui('close')}</span>
            </DrawerClose>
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
