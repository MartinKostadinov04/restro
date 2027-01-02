'use client'

// The name of a venue in its Settings tab (brief CF-18, D76). Owners and admins get the name with a
// pencil: it opens in place, Enter saves, Escape cancels (the composer's `RenameField`, "Rename" in
// docs/guides/operational-screens.md); everyone else sees the name. The rules are the server
// action's (`renameVenueAction`): a refusal is the error toast that stays. A new name reaches
// guests with the next publish, which the toast says, as the Design tab does. The sidebar and the
// page title follow at once: the action revalidates the layout.
import { PencilIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useId, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { RenameField, useFocusAfterRename } from '@/composer/rename-field'
import { renameVenueAction } from '@/server/venues-actions'
import { STAYS, useSignInAgain } from '@/service/use-settings-run'

/** The same limit as creating a venue (core's `MAX_VENUE_NAME_LENGTH`). */
const MAX_NAME_LENGTH = 120

interface VenueNameProps {
  readonly venueId: string
  readonly name: string
  /** Owner or admin: may rename. Decided again by the action. */
  readonly canEdit: boolean
}

export function VenueName({ venueId, name, canEdit }: VenueNameProps) {
  const t = useTranslations('workspace.settings.rename')
  const rename = useTranslations('composer.rename')
  const [saved, setSaved] = useState(name)
  const [editing, setEditing] = useState(false)
  const [pending, startTransition] = useTransition()
  const pencil = useFocusAfterRename(editing)
  const nameId = useId()
  const pencilId = `${nameId}-name`
  const helpId = `${pencilId}-description`
  const again = useSignInAgain()

  if (!canEdit) return <span data-testid="venue-name">{name}</span>

  function save(next: string) {
    if (pending) return
    startTransition(async () => {
      const result = await renameVenueAction({ venueId, name: next }).catch(
        () => ({ ok: false, error: 'failed' }) as const,
      )
      if (result.ok) {
        setSaved(result.name)
        setEditing(false)
        toast.success(t('saved'))
        return
      }
      if (result.error === 'sign_in_again') {
        again.ask(() => save(next))
        return
      }
      // The field stays open with what was typed.
      toast.error(t(`errors.${result.error}`), STAYS)
    })
  }

  return (
    <div className="grid grid-cols-1 gap-1" data-testid="venue-name-form">
      {again.dialog}
      {editing ? (
        <RenameField
          initial={saved}
          label={t('label')}
          maxLength={MAX_NAME_LENGTH}
          onSave={save}
          onCancel={() => setEditing(false)}
          className="max-w-xs"
          testId="venue-name-field"
          describedBy={helpId}
        />
      ) : (
        <div className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 [overflow-wrap:anywhere]" data-testid="venue-name">
            {saved}
          </span>
          <Button
            ref={pencil}
            id={pencilId}
            aria-describedby={helpId}
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label={rename('item', { name: saved })}
            onClick={() => setEditing(true)}
            data-testid="venue-name-edit"
          >
            <PencilIcon aria-hidden />
          </Button>
        </div>
      )}
      <p id={helpId} className="text-xs text-muted-foreground">
        {t('help')}
      </p>
    </div>
  )
}
