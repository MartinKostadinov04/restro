'use client'

// The systems picker (adjustments I1, D81): which POS systems this organisation uses, chosen from
// the ones we support (the connectors folder's list, handed in by the server). The choice is saved
// for the organisation, and each chosen system gets its own tab below. Unselecting a system that
// still has instances is refused by the server (`has_instances`) with a sentence that names it.
import { useTranslations } from 'next-intl'
import { useId, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { UnsavedBadge } from '@/components/admin/unsaved-badge'
import { useDrawnOrganization } from '@/components/admin/use-drawn-organization'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { FormSection } from '@/components/ui/form-section'
import { useLeaveWarning } from '@/lib/use-leave-warning'
import { saveSystemsAction } from '@/server/integration/actions'
import type { SystemOption } from '@/server/integration/view'
import { useSignInAgain } from '@/service/use-settings-run'

import { useErrorToast } from './error-note'

export function SystemsPicker({
  systems,
  chosen,
  canManage,
}: {
  systems: readonly SystemOption[]
  chosen: readonly string[]
  canManage: boolean
}) {
  const t = useTranslations('integration.systems')
  const groupId = useId()
  // What the person ticked or unticked on top of the saved choice. Kept as edits, not as a copy of
  // the choice: when the page catches up with a save the edits simply agree with `chosen`, and the
  // picker (with its "saved" notice) is never rebuilt.
  const [edits, setEdits] = useState<Readonly<Record<string, boolean>>>({})
  const drawn = useDrawnOrganization()
  const refuse = useErrorToast()
  const again = useSignInAgain()
  const [pending, startTransition] = useTransition()

  const isSelected = (kind: string) => edits[kind] ?? chosen.includes(kind)
  const dirty = systems.some((system) => isSelected(system.kind) !== chosen.includes(system.kind))
  useLeaveWarning(canManage && dirty)
  // The systems being left out that still have instances: the server will refuse, and the
  // sentence names them.
  const isBlocking = (system: (typeof systems)[number]) =>
    chosen.includes(system.kind) && !isSelected(system.kind) && system.instances > 0
  const blocking = systems
    .filter(isBlocking)
    .map((system) => system.label)
    .join(', ')

  // The names of the systems with instances, for the refusals that name them.
  const kept = systems
    .filter((system) => system.instances > 0)
    .map((system) => system.label)
    .join(', ')

  function toggle(kind: string, on: boolean) {
    setEdits({ ...edits, [kind]: on })
  }

  function submit() {
    startTransition(async () => {
      // In the picker's own order, whatever the order of the clicks.
      const result = await saveSystemsAction({
        organizationId: drawn.id,
        systems: systems.filter((system) => isSelected(system.kind)).map((system) => system.kind),
      })
      if (drawn.refused(result)) return
      if (result.ok) toast.success(t('saved'))
      else if (result.error === 'sign_in_again') again.ask(submit)
      else refuse(result.error, blocking !== '' ? blocking : kept)
    })
  }

  return (
    <FormSection title={t('title')} description={t('description')}>
      {again.dialog}
      <fieldset
        className="grid gap-2"
        disabled={!canManage || pending}
        data-testid="systems-picker"
      >
        <legend className="sr-only">{t('legend')}</legend>
        {systems.map((system) => {
          const id = `${groupId}-${system.kind}`
          return (
            <div
              key={system.kind}
              className="flex items-center gap-3 rounded-md border p-3 text-sm"
              data-testid="system-option"
              data-kind={system.kind}
            >
              <Checkbox
                id={id}
                checked={isSelected(system.kind)}
                onCheckedChange={(value) => toggle(system.kind, value === true)}
                aria-describedby={isBlocking(system) ? `${groupId}-keep` : undefined}
              />
              <label htmlFor={id} className="grid flex-1 gap-0.5">
                <span className="font-medium">{system.label}</span>
                <span className="text-xs text-muted-foreground" data-testid="system-instances">
                  {t('instances', { count: system.instances })}
                </span>
              </label>
            </div>
          )
        })}
      </fieldset>
      {blocking !== '' ? (
        <p
          id={`${groupId}-keep`}
          className="text-xs text-muted-foreground"
          data-testid="systems-blocking"
        >
          {t('keepHint', { source: blocking })}
        </p>
      ) : null}
      {canManage ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {dirty ? <UnsavedBadge /> : null}
          <Button type="button" onClick={submit} disabled={pending || !dirty}>
            {pending ? t('saving') : t('save')}
          </Button>
        </div>
      ) : null}
    </FormSection>
  )
}
