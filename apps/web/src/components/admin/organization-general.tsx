'use client'

// Settings › General (brief S3, D84, D91): the organisation's name and its address name, the first
// part of every guest address `/m/<organisation>/<venue>`. The name is edited in place with a pencil
// (Enter saves, Escape cancels); the address name is a field with its own Save, "Unsaved" while it
// holds an edit and the browser's warning on leaving. A refusal is the error toast that stays. An
// owner edits; an admin or member sees the values as text. The rules are the server action's
// (`updateOrganizationAction`, owners only, the name taken-check, the redirect from the old name
// and the guest-file jobs): this collects the two values, checks the shape of the address name
// with core's `isOrganizationSlug` while it is typed, and shows the answer. Ported from the
// Synex Platform's settings pages (`FormSection`: title and description in a left column, the
// fields in a card), already ported as `components/ui/form-section.tsx`.
import { guestMenuPath, isOrganizationSlug, MAX_ORGANIZATION_SLUG_LENGTH } from '@restro/core'
import { PencilIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { type FormEvent, useId, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { UnsavedBadge } from '@/components/admin/unsaved-badge'
import { useDrawnOrganization } from '@/components/admin/use-drawn-organization'
import { Button } from '@/components/ui/button'
import { FormSection } from '@/components/ui/form-section'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RenameField, useFocusAfterRename } from '@/composer/rename-field'
import { suggestSlug } from '@/lib/slug'
import { useLeaveWarning } from '@/lib/use-leave-warning'
import { updateOrganizationAction } from '@/server/organization-actions'
import { STAYS, useSignInAgain } from '@/service/use-settings-run'

/** The same limit as the action (core's `MAX_ORGANIZATION_NAME_LENGTH`; core's writers are server-only). */
const MAX_NAME_LENGTH = 200

/** The venue part of the example address: only there to show the shape. */
const EXAMPLE_VENUE = 'your-venue'

interface OrganizationGeneralProps {
  /** The organisation's name as saved. */
  readonly name: string
  /** The organisation's address name as saved. */
  readonly slug: string
  /** An owner: may change both. Decided again by the action. */
  readonly canEdit: boolean
}

export function OrganizationGeneral({ name, slug, canEdit }: OrganizationGeneralProps) {
  const t = useTranslations('settings.general')
  const rename = useTranslations('composer.rename')
  const drawn = useDrawnOrganization()
  const formId = useId()
  const [saved, setSaved] = useState({ name, slug })
  const [editingName, setEditingName] = useState(false)
  const [slugValue, setSlugValue] = useState(slug)
  const [namePending, startName] = useTransition()
  const [slugPending, startSlug] = useTransition()
  const pencil = useFocusAfterRename(editingName)
  // One per write: a pending name change and a pending address change are retried apart.
  const againName = useSignInAgain()
  const againSlug = useSignInAgain(() => submitSlug())

  const slugValid = isOrganizationSlug(slugValue)
  const slugDirty = slugValue !== saved.slug
  const suggestion = suggestSlug(saved.name)
  useLeaveWarning(canEdit && slugDirty)

  // The address as a guest will see it: what is typed while it is a valid address name.
  const shownSlug = slugValid ? slugValue : saved.slug
  const preview = isOrganizationSlug(shownSlug)
    ? guestMenuPath({ organization: shownSlug, venue: EXAMPLE_VENUE })
    : `/m/${shownSlug}/${EXAMPLE_VENUE}`

  function saveName(next: string) {
    if (!canEdit || namePending) return
    startName(async () => {
      const result = await updateOrganizationAction({
        organizationId: drawn.id,
        name: next,
      }).catch(() => ({ ok: false, error: 'failed' }) as const)
      if (drawn.refused(result)) return
      if (result.ok) {
        setSaved((previous) => ({ ...previous, name: result.name }))
        setEditingName(false)
        toast.success(t('name.saved'))
        return
      }
      if (result.error === 'sign_in_again') {
        againName.ask(() => saveName(next))
        return
      }
      // The field stays open with what was typed.
      toast.error(t(`errors.${result.error}`), STAYS)
    })
  }

  function submitSlug(event?: FormEvent) {
    event?.preventDefault()
    if (!canEdit || !slugDirty || slugPending) return
    if (!slugValid) {
      toast.error(t('address.invalid'), STAYS)
      return
    }
    startSlug(async () => {
      const result = await updateOrganizationAction({
        organizationId: drawn.id,
        slug: slugValue,
      }).catch(() => ({ ok: false, error: 'failed' }) as const)
      if (drawn.refused(result)) return
      if (result.ok) {
        setSaved((previous) => ({ ...previous, slug: result.slug }))
        setSlugValue(result.slug)
        if (result.filesQueued) toast.success(t('address.saved'))
        else toast.warning(t('address.savedLate'))
      } else {
        if (result.error === 'sign_in_again') {
          againSlug.ask()
          return
        }
        toast.error(t(`errors.${result.error}`), STAYS)
      }
    })
  }

  return (
    <div className="grid gap-8" data-testid="organization-general">
      {againName.dialog}
      {againSlug.dialog}
      <FormSection title={t('name.title')} description={t('name.description')}>
        {canEdit ? (
          editingName ? (
            <RenameField
              initial={saved.name}
              label={t('name.label')}
              maxLength={MAX_NAME_LENGTH}
              onSave={saveName}
              onCancel={() => setEditingName(false)}
              className="max-w-sm"
              testId="general-name-field"
            />
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <p
                className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]"
                data-testid="general-name-text"
              >
                {saved.name}
              </p>
              <Button
                ref={pencil}
                type="button"
                variant="ghost"
                size="icon"
                className="size-8 shrink-0"
                aria-label={rename('item', { name: saved.name })}
                onClick={() => setEditingName(true)}
                data-testid="general-name-edit"
              >
                <PencilIcon aria-hidden />
              </Button>
            </div>
          )
        ) : (
          <div className="grid gap-1">
            <p className="text-sm font-medium" data-testid="general-name-text">
              {saved.name}
            </p>
            <p className="text-xs text-muted-foreground" data-testid="general-read-only">
              {t('readOnly')}
            </p>
          </div>
        )}
      </FormSection>

      <form onSubmit={submitSlug} noValidate data-testid="general-slug-form">
        <FormSection
          title={t('address.title')}
          description={t('address.description')}
          actions={
            canEdit ? (
              <>
                {slugDirty ? <UnsavedBadge /> : null}
                <Button
                  type="submit"
                  disabled={slugPending || !slugDirty}
                  data-testid="general-slug-save"
                >
                  {slugPending ? t('address.saving') : t('address.save')}
                </Button>
              </>
            ) : null
          }
        >
          {canEdit ? (
            <div className="grid gap-2">
              <Label htmlFor={`${formId}-slug`}>{t('address.label')}</Label>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex w-full max-w-sm items-center gap-2">
                  <span aria-hidden className="font-mono text-sm text-muted-foreground">
                    /m/
                  </span>
                  <Input
                    id={`${formId}-slug`}
                    value={slugValue}
                    onChange={(event) => {
                      // Lower-case as typed, and a space becomes a hyphen.
                      setSlugValue(event.target.value.toLowerCase().replace(/\s+/g, '-'))
                    }}
                    maxLength={MAX_ORGANIZATION_SLUG_LENGTH}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className="min-w-0 flex-1 font-mono"
                    aria-invalid={!slugValid || undefined}
                    aria-describedby={`${formId}-slug-help ${formId}-slug-example ${formId}-slug-keep`}
                    data-testid="general-slug-input"
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={slugPending || suggestion === '' || suggestion === slugValue}
                  onClick={() => setSlugValue(suggestion)}
                  data-testid="general-slug-suggest"
                >
                  {t('address.suggest')}
                </Button>
              </div>
              <p id={`${formId}-slug-help`} className="text-xs text-muted-foreground">
                {t('address.help')}
              </p>
            </div>
          ) : (
            <p className="font-mono text-sm font-medium" data-testid="general-slug-text">
              {saved.slug}
            </p>
          )}

          <p
            id={`${formId}-slug-example`}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
          >
            {t('address.example')}
            <code
              className="break-all rounded-md bg-muted px-2 py-1 font-mono text-foreground ring-1 ring-border"
              data-testid="general-slug-preview"
            >
              {preview}
            </code>
          </p>
          {canEdit ? (
            <p
              id={`${formId}-slug-keep`}
              className="text-xs text-muted-foreground"
              data-testid="general-slug-keep"
            >
              {t('address.keep')}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground" data-testid="general-slug-read-only">
              {t('readOnly')}
            </p>
          )}
        </FormSection>
      </form>
    </div>
  )
}
