'use client'

import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { Toaster as Sonner, type ToasterProps } from 'sonner'

import { readThemeChoice, subscribeToTheme } from '@/lib/theme'

// The one Toaster of the admin, mounted once in the root layout. It follows our own theme
// choice (lib/theme.ts) instead of next-themes.
const Toaster = ({ ...props }: ToasterProps) => {
  const theme = useSyncExternalStore(subscribeToTheme, readThemeChoice, () => 'system' as const)

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      // One duration for every toast (operational-screens.md, Undo). The Undo (and any other action)
      // button meets the 44 px touch floor on a phone (D123) and has the shared focus ring (ring-ring,
      // as button.tsx); Sonner's own button is 24 px with its own focus shadow, so these are made
      // important to win over its stylesheet.
      toastOptions={{
        duration: 8000,
        classNames: {
          actionButton:
            'phone:h-11! phone:min-w-11! phone:px-4! focus-visible:ring-[3px]! focus-visible:ring-ring!',
        },
      }}
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleAlertIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <Loader2Icon className="size-4 animate-spin" />,
      }}
      style={
        {
          '--normal-bg': 'var(--popover)',
          '--normal-text': 'var(--popover-foreground)',
          '--normal-border': 'var(--border)',
          '--border-radius': 'var(--radius)',
          // A modal Radix dialog or sheet sets `pointer-events: none` on the body, which the toasts
          // inherit: a click then falls through to the dialog beneath, so Undo could not be pressed
          // while an item sheet was open. The toaster takes pointer events back.
          pointerEvents: 'auto',
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
