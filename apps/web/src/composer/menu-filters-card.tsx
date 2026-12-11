'use client'

// The Studio's "Menu filters" card (brief SH-05b, D71; D129: under Structure): the one guest
// feature that is the menu's own, the filters switch, and the allergen line that is never a switch
// (R6). The services at the table (call a waiter, the bill, ordering, paying) are Ordering's: they
// are the "For guests" card on Settings › Ordering (`settings/guest-features-card.tsx`, #462), and
// the Studio keeps no second copy of them. The switch saves at once and the toast says so, with Undo,
// as "For guests" does (a single reversible write); a refusal is the error toast that stays. It
// goes through the same server action; a change reaches guests with the next publish.
import type { GuestFeatures } from '@restro/core'
import { LockIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'
import { STAYS } from '@/service/use-settings-run'

export interface MenuFiltersCardProps {
  readonly venueId: string
  /**
   * The venue's guest features as saved: a save sends the whole set (the writer replaces it), with
   * only the filters switch changed here.
   */
  readonly features: GuestFeatures
  /** Owners and admins only; for anyone else the switch is read-only. */
  readonly canEdit: boolean
}

/** The menu's filters, as a card of their own in the Studio, under Structure (D129). */
export function MenuFiltersCard({ venueId, features, canEdit }: MenuFiltersCardProps) {
  const t = useTranslations('composer.menuFilters')
  const owner = useTranslations('ownerSettings')
  const id = useId()
  // What the switch shows: the saved value, moved at once and put back when the save is refused.
  const [shown, setShown] = useState(features.filters)
  const [pending, startTransition] = useTransition()
  const locked = !canEdit || pending

  /** Saves the whole set with the filters switch at `next`; Undo saves it as it was. */
  function write(next: boolean, undoTo: boolean | null, before: boolean) {
    startTransition(async () => {
      const result = await saveGuestFeaturesAction({
        venueId,
        features: { ...features, filters: next },
      }).catch(() => ({ ok: false, error: 'failed' }) as const)
      if (result.ok) {
        setShown(next)
        toast.success(
          t('saved'),
          undoTo === null
            ? undefined
            : {
                action: {
                  label: owner('st_undo'),
                  onClick: () => {
                    setShown(undoTo)
                    write(undoTo, null, next)
                  },
                },
              },
        )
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
    <Card data-testid="menu-filters-card">
      <CardHeader>
        <CardTitle>
          <h3 className="text-base font-semibold">{t('title')}</h3>
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-4">
          {canEdit ? null : <p className="text-sm text-muted-foreground">{t('readOnly')}</p>}
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor={`${id}-filters`} className="font-medium">
              {t('filters')}
            </Label>
            <Switch
              id={`${id}-filters`}
              checked={shown}
              disabled={locked}
              onCheckedChange={change}
              data-testid="feature-filters"
            />
          </div>
          <p
            className="flex items-center gap-2 text-sm text-muted-foreground"
            data-testid="allergens-always"
          >
            <LockIcon className="size-4 shrink-0" aria-hidden />
            {t('allergensAlways')}
          </p>
        </div>
      </CardContent>
    </Card>
  )
}
