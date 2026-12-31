// What a tag lacks, with the icon every "To finish" line of the Studio has (./item-panel-finish.tsx).
// Spans, because it also stands inside a button and an option.
import { CircleAlertIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { cn } from '@/lib/utils'

export function TagGap({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn('flex min-w-0 items-start gap-1.5 text-left whitespace-normal', className)}
      data-testid="tag-gap"
    >
      <CircleAlertIcon className="size-4 shrink-0 text-warning" aria-hidden />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  )
}
