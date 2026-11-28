import type * as React from 'react'

import { cn } from '@/lib/utils'

/**
 * The error line under a shared date or time field (#450). Its line is always there, empty or not,
 * and the words are drawn on top of it, outside the flow: the field is left by the press on Save
 * (blur comes between mouse-down and mouse-up), so an error that pushed the content down would
 * move Save out from under the finger and the press would land on nothing. Nothing below moves
 * whether the line is empty, one line long, or wraps in a narrow field.
 *
 * The words never take pointer events, so a press that starts on them still reaches the control
 * beneath.
 */
export function FieldError({
  id,
  children,
  className,
}: {
  id: string
  /** The message, or nothing while the field is fine. */
  children?: React.ReactNode
  className?: string
}) {
  return (
    <div className="relative min-h-6" data-testid="field-error-slot">
      {children ? (
        <p
          id={id}
          role="alert"
          className={cn(
            'pointer-events-none absolute top-1 left-0 w-max max-w-[min(24rem,calc(100vw-3rem))] min-w-full text-sm text-destructive',
            className,
          )}
        >
          {children}
        </p>
      ) : null}
    </div>
  )
}
