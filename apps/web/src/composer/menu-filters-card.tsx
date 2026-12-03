'use client'

// The Studio's "Menu filters" card (brief SH-05b, D71; D129: under Structure): the one guest
// feature that is the menu's own, the filters switch, and the allergen line that is never a switch
// (R6). The services at the table (call a waiter, the bill, ordering, paying) are Ordering's: they
// are the "For guests" card on Settings › Ordering (`settings/guest-features-card.tsx`, #462), and
// the Studio keeps no second copy of them. Saving goes through the same server action; a change
// reaches guests with the next publish.
import type { GuestFeatures } from '@restro/core'
import { LockIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { saveGuestFeaturesAction } from '@/server/composer/guest-features-actions'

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
  const id = useId()
  const [saved, setSaved] = useState(features.filters)
  const [draft, setDraft] = useState(features.filters)
  const [pending, startTransition] = useTransition()

  const dirty = draft !== saved
  const locked = !canEdit || pending

  function save() {
    startTransition(async () => {
      const result = await saveGuestFeaturesAction({
        venueId,
        features: { ...features, filters: draft },
      })
      if (!result.ok) {
        toast.error(t(`errors.${result.error}`))
        return
      }
      setSaved(draft)
      toast.success(t('saved'))
    })
  }

  return (
    <Card data-testid="menu-filters-card">
      <CardHeader>
        <CardTitle>
          <h3 className="text-base font-semibold">{t('title')}</h3>
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <form
        className="grid gap-6"
        onSubmit={(event) => {
          event.preventDefault()
          if (dirty && canEdit) save()
        }}
        data-testid="menu-filters-form"
      >
        <CardContent>
          <div className="grid gap-4">
            {canEdit ? null : <p className="text-sm text-muted-foreground">{t('readOnly')}</p>}
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor={`${id}-filters`} className="font-medium">
                {t('filters')}
              </Label>
              <Switch
                id={`${id}-filters`}
                checked={draft}
                disabled={locked}
                onCheckedChange={setDraft}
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
        <CardFooter className="justify-end">
          <Button type="submit" disabled={locked || !dirty} data-testid="menu-filters-save">
            {t('save')}
          </Button>
        </CardFooter>
      </form>
    </Card>
  )
}
