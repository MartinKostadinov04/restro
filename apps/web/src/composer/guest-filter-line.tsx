'use client'

// The guests' filter, on top of the Studio's Tags view (D217; it was a card under Structure, D129):
// the one guest feature that is the menu's own, the filters switch, and the allergen line that is
// never a switch (R6). The services at the table are Ordering's "For guests" card (#462). The
// switch saves at once and the toast says so, with Undo (a single reversible write); a refusal is
// the error toast that stays. A change reaches guests with the next publish. While it is on, one
// button opens the sheet where the filter can be tried.
import type { GuestFeatures } from '@restro/core'
import { FilterIcon, LockIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useEffect, useId, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'
import { STAYS } from '@/service/use-settings-run'

export interface GuestFilterLineProps {
  readonly venueId: string
  /**
   * The venue's guest features as saved: a save sends the whole set (the writer replaces it), with
   * only the filters switch changed here.
   */
  readonly features: GuestFeatures
  /** Owners and admins only; for anyone else the switch is read-only. */
  readonly canEdit: boolean
  /** Opens the try-it sheet. */
  readonly onTry: () => void
}

const TOAST_ID = 'guest-filter'

export function GuestFilterLine({ venueId, features, canEdit, onTry }: GuestFilterLineProps) {
  const tv = useTranslations('composer.tagsView')
  const t = useTranslations('composer.menuFilters')
  const toasts = useTranslations('songs.toasts')
  const id = useId()
  // What the switch shows: the saved value, moved at once and put back when the save is refused.
  const [shown, setShown] = useState(features.filters)
  const [pending, startTransition] = useTransition()
  const locked = !canEdit || pending
  // An Undo may be tapped later: it writes over the other features as they are then.
  const latest = useRef(features)
  latest.current = features
  // Gone with the view: the toast would otherwise write over features it no longer sees.
  useEffect(() => () => void toast.dismiss(TOAST_ID), [])

  /** Saves the whole set with the filters switch at `next`; Undo saves it as it was. */
  function write(next: boolean, undoTo: boolean | null, before: boolean) {
    startTransition(async () => {
      const result = await saveGuestFeaturesAction({
        venueId,
        features: { ...latest.current, filters: next },
      }).catch(() => ({ ok: false, error: 'failed' }) as const)
      if (result.ok) {
        setShown(next)
        toast.success(t('saved'), {
          id: TOAST_ID,
          action:
            undoTo === null
              ? undefined
              : {
                  label: toasts('undo'),
                  onClick: () => {
                    setShown(undoTo)
                    write(undoTo, null, next)
                  },
                },
        })
        return
      }
      setShown(before)
      toast.error(t(`errors.${result.error}`), STAYS)
    })
  }

  function change(next: boolean) {
    const before = shown
    setShown(next)
    write(next, before, before)
  }

  return (
    <section
      className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4"
      data-testid="guest-filter-line"
    >
      <div className="grid min-w-0 flex-1 basis-64 gap-1.5">
        {canEdit ? null : <p className="text-sm text-muted-foreground">{t('readOnly')}</p>}
        <div className="flex items-center gap-3">
          <Switch
            id={`${id}-filters`}
            checked={shown}
            disabled={locked}
            aria-describedby={[
              shown ? null : `${id}-filters-description`,
              `${id}-filters-allergens`,
            ]
              .filter((each) => each !== null)
              .join(' ')}
            onCheckedChange={change}
            data-testid="feature-filters"
          />
          <Label htmlFor={`${id}-filters`} className="min-w-0 font-medium">
            {tv('filterLabel')}
          </Label>
        </div>
        {shown ? null : (
          <p id={`${id}-filters-description`} className="text-sm text-muted-foreground">
            {tv('filterOff')}
          </p>
        )}
        <p
          id={`${id}-filters-allergens`}
          className="flex items-center gap-2 text-sm text-muted-foreground"
          data-testid="allergens-always"
        >
          <LockIcon className="size-4 shrink-0" aria-hidden />
          {t('allergensAlways')}
        </p>
      </div>
      {shown ? (
        <Button
          type="button"
          variant="outline"
          className="h-auto min-h-9 max-w-full whitespace-normal phone:min-h-11"
          onClick={onTry}
          data-testid="filter-try"
        >
          <FilterIcon aria-hidden />
          {tv('seeAsGuest')}
        </Button>
      ) : null}
    </section>
  )
}
