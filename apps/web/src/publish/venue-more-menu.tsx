'use client'

// The "…" beside the Publish bar (#1041): one item, "Unpublish…", for a published venue and a role
// that may unpublish it, opening the same confirmation as the All venues card
// (`UnpublishVenueForm`, unchanged). The item is off while a publish is running. When the dialog
// closes without unpublishing, focus goes back to the "…". The unpublish action revalidates the
// admin layout, so the bar shows the not-published state afterwards, as the card does.
import { EllipsisIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useRef, useState } from 'react'

import { UnpublishVenueForm } from '@/components/admin/unpublish-venue-dialog'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export function VenueMoreMenu({
  venueId,
  venueName,
  disabled,
}: {
  readonly venueId: string
  readonly venueName: string
  /** A publish is running: the item cannot be used now. */
  readonly disabled: boolean
}) {
  const tMore = useTranslations('tonight')
  const tUnpublish = useTranslations('venues.unpublish')
  const [asking, setAsking] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  // Radix returns focus only to a Dialog trigger, and this dialog has none (the menu item that
  // opened it is gone), so once the dialog has gone the "…" takes focus back itself.
  const close = () => {
    setAsking(false)
    setTimeout(() => trigger.current?.focus(), 0)
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={trigger}
            type="button"
            variant="outline"
            size="icon"
            className="size-11"
            aria-label={tMore('more')}
            data-testid="venue-more"
          >
            <EllipsisIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          // The dialog takes focus as the menu closes; the "…" gets it back when the dialog does.
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => setAsking(true)}
            data-testid="unpublish-venue-open"
          >
            {tUnpublish('button')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={asking} onOpenChange={(next) => (next ? setAsking(true) : close())}>
        {asking ? (
          <UnpublishVenueForm venueId={venueId} venueName={venueName} onClose={close} />
        ) : null}
      </Dialog>
    </>
  )
}
