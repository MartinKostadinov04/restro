'use client'

// Settings › Publish = the venue's Automation settings (D82, D96, T76), for a venue with a till:
//
//   Sync       automatic (a change check every N minutes, and a full read daily at HH:MM in the
//              venue's own time zone) or manual (only when someone presses "Sync this venue");
//   Publish    after a sync, publish by itself, or wait until a person presses Publish.
//
// Both are the venue's own. Until it saves them the venue follows what its connection said before
// the settings moved here ("inherited"), so nothing changed for it; a save writes both as its own.
// The "new items from the till" rule is gone (D96). Owners and admins change them; everyone else
// sees what is set. The form is saved as a whole: Save waits for a change (a venue still following
// its connection can save as it is, to make the values its own), "Unsaved" shows while there are
// edits, the browser warns on leaving, and a refusal is the error toast that stays.
import {
  AFTER_SYNC_MODES,
  type AfterSyncMode,
  CLOCK_TIME_PATTERN,
  FULL_PULL_TIME_WITHOUT_OPENING,
  INCREMENTAL_MINUTES,
  type IncrementalMinutes,
  SYNC_MODES,
  type SyncMode,
} from '@restro/core'
import { useTranslations } from 'next-intl'
import { type FormEvent, useId, useState, useTransition } from 'react'
import { toast } from 'sonner'

import { UnsavedBadge } from '@/components/admin/unsaved-badge'
import { Button } from '@/components/ui/button'
import { FormSection } from '@/components/ui/form-section'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { TimeField } from '@/components/ui/time-field'
import { useFieldValidity } from '@/lib/use-field-validity'
import { useLeaveWarning } from '@/lib/use-leave-warning'
import { saveAutomationAction } from '@/server/publish/actions'
import type { AutomationView } from '@/server/publish/view'
import { STAYS } from '@/service/use-settings-run'

/** One choice of a radio group, with a line of help. */
function Choice<T extends string>({
  name,
  value,
  current,
  onSelect,
  label,
  help,
  disabled,
  testId,
}: {
  name: string
  value: T
  current: T
  onSelect: (value: T) => void
  label: string
  help: string
  disabled: boolean
  testId: string
}) {
  return (
    <label className="flex items-start gap-3 rounded-md border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-accent has-[:disabled]:opacity-70">
      <input
        type="radio"
        name={name}
        value={value}
        className="mt-0.5 size-4 accent-primary"
        checked={current === value}
        disabled={disabled}
        onChange={() => onSelect(value)}
        data-testid={testId}
      />
      <span className="grid gap-0.5">
        <span className="font-medium">{label}</span>
        <span className="text-xs text-muted-foreground">{help}</span>
      </span>
    </label>
  )
}

export function AutomationSettings({
  venueId,
  canManage,
  view,
}: {
  venueId: string
  canManage: boolean
  view: AutomationView
}) {
  const t = useTranslations('publish.automation')
  const errors = useTranslations('publish.errors')
  const formId = useId()
  const validity = useFieldValidity()
  const source = view.source
  const [mode, setMode] = useState<SyncMode>(view.sync.mode)
  const [minutes, setMinutes] = useState<IncrementalMinutes>(view.sync.incremental_minutes)
  // A time is the venue's own only when one is stored, or when a person types one here (D222):
  // without one the field is empty, a line under it saying when the read starts, and with no opening
  // hours it shows the 12:00 the read keeps. Neither is sent with a save. Where there is a
  // "before opening" to go back to, clearing the field unsets a stored time.
  const stored = view.sync.full_pull_time
  const [time, setTime] = useState(
    stored ?? (view.beforeOpening === null ? FULL_PULL_TIME_WITHOUT_OPENING : ''),
  )
  const [chosen, setChosen] = useState(stored !== undefined)
  const [afterSync, setAfterSync] = useState<AfterSyncMode>(view.afterSync)
  const [pending, startTransition] = useTransition()
  // The time field commits what is typed only when it is left, so text still being typed (or left
  // half typed) is an edit too: Save must be pressable then, as the first press counts (#428).
  const [typing, setTyping] = useState(false)
  const [halfTyped, setHalfTyped] = useState(false)
  // What is saved now: the edits are measured against it, and it moves when a save goes through.
  const [base, setBase] = useState({
    mode,
    minutes,
    time,
    // The time a save would send: the venue's own, or none.
    ownTime: stored,
    afterSync,
    inherited: view.syncInherited || view.afterSyncInherited,
  })

  const inherited = base.inherited
  // Empty is fine while no time is stored, or where clearing means "before opening"; half-typed
  // text is refused either way (`validity`).
  const cleared = time === '' && view.beforeOpening !== null
  const timeValid =
    CLOCK_TIME_PATTERN.test(time) || cleared || (time === '' && base.ownTime === undefined)
  const typedTime = chosen && CLOCK_TIME_PATTERN.test(time) ? time : base.ownTime
  const ownTime = cleared ? undefined : typedTime
  const dirty =
    mode !== base.mode ||
    minutes !== base.minutes ||
    time !== base.time ||
    ownTime !== base.ownTime ||
    afterSync !== base.afterSync ||
    typing ||
    halfTyped
  useLeaveWarning(canManage && dirty)

  function submit(event: FormEvent) {
    event.preventDefault()
    // Save stays pressable while the time is empty or half typed: say so, and move to the field.
    // A hidden schedule (manual mode) keeps the time it had.
    const typing = validity.blocked()
    if (typing || (!timeValid && mode === 'auto')) {
      toast.error(t('sync.timeInvalid'), STAYS)
      if (!typing) document.getElementById(`${formId}-time`)?.focus()
      return
    }
    startTransition(async () => {
      const result = await saveAutomationAction({
        venueId,
        sync: {
          mode,
          incremental_minutes: minutes,
          ...(ownTime === undefined ? {} : { full_pull_time: ownTime }),
        },
        afterSync,
      })
      if (result.ok) {
        setBase({ mode, minutes, time, ownTime, afterSync, inherited: false })
        toast.success(t('saved'))
      } else {
        toast.error(errors(result.error), STAYS)
      }
    })
  }

  return (
    <FormSection title={t('title')} description={t('description', { source })}>
      <form onSubmit={submit} className="grid gap-5" data-testid="automation-form">
        {/* A role that may read but not change: one line says so before the greyed choices (S27). */}
        {canManage ? null : (
          <p className="text-sm text-muted-foreground" data-testid="automation-readonly">
            {t('readOnly')}
          </p>
        )}
        <fieldset className="grid gap-2" disabled={!canManage}>
          <legend className="mb-1 text-sm font-medium">{t('sync.legend', { source })}</legend>
          {SYNC_MODES.map((value) => (
            <Choice
              key={value}
              name={`${formId}-sync`}
              value={value}
              current={mode}
              onSelect={setMode}
              label={t(`sync.${value}`)}
              help={t(`sync.${value}Help`, { source })}
              disabled={!canManage}
              testId={`automation-sync-${value}`}
            />
          ))}
          {mode === 'auto' ? (
            <div className="grid gap-4 rounded-md border border-dashed p-3 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-minutes`}>{t('sync.interval')}</Label>
                <Select
                  value={String(minutes)}
                  onValueChange={(value) => setMinutes(Number(value) as IncrementalMinutes)}
                  disabled={!canManage}
                >
                  <SelectTrigger id={`${formId}-minutes`} data-testid="automation-interval">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {INCREMENTAL_MINUTES.map((value) => (
                      <SelectItem key={value} value={String(value)}>
                        {t('sync.minutes', { count: value })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${formId}-time`}>{t('sync.fullRead')}</Label>
                <div className="flex items-center gap-2">
                  <TimeField
                    id={`${formId}-time`}
                    className="w-32"
                    value={time}
                    onChange={(value) => {
                      setTime(value)
                      // The arrow keys change the time without an input event.
                      if (value !== '') setChosen(true)
                    }}
                    onInput={() => {
                      setTyping(true)
                      setChosen(true)
                    }}
                    onBlur={() => setTyping(false)}
                    onValidityChange={(invalid, id) => {
                      validity.onValidityChange(invalid, id)
                      setHalfTyped(invalid)
                    }}
                    aria-invalid={!timeValid}
                    aria-describedby={
                      view.beforeOpening !== null && (ownTime === undefined || canManage)
                        ? `${formId}-time-description`
                        : undefined
                    }
                    disabled={!canManage}
                    data-testid="automation-time"
                  />
                  <span className="text-xs text-muted-foreground" data-testid="automation-zone">
                    {view.timeZone}
                  </span>
                </div>
                {view.beforeOpening === null ? null : ownTime === undefined ? (
                  <p
                    id={`${formId}-time-description`}
                    className="text-xs text-muted-foreground"
                    data-testid="automation-before"
                  >
                    {t('sync.beforeOpening', { time: view.beforeOpening })}
                  </p>
                ) : canManage ? (
                  <p
                    id={`${formId}-time-description`}
                    className="text-xs text-muted-foreground"
                    data-testid="automation-clear-hint"
                  >
                    {t('sync.clearHint')}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </fieldset>

        <fieldset className="grid gap-2" disabled={!canManage}>
          <legend className="mb-1 text-sm font-medium">{t('afterSync.legend')}</legend>
          {AFTER_SYNC_MODES.map((value) => (
            <Choice
              key={value}
              name={`${formId}-after-sync`}
              value={value}
              current={afterSync}
              onSelect={setAfterSync}
              label={t(`afterSync.${value}`)}
              help={t(`afterSync.${value}Help`, { source })}
              disabled={!canManage}
              testId={`automation-after-${value}`}
            />
          ))}
        </fieldset>

        {inherited ? (
          <p className="text-xs text-muted-foreground" data-testid="automation-inherited">
            {t('inherited')}
          </p>
        ) : null}
        {canManage ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {dirty ? <UnsavedBadge /> : null}
            <Button
              type="submit"
              disabled={pending || !(dirty || inherited)}
              data-testid="automation-save"
            >
              {pending ? t('saving') : t('save')}
            </Button>
          </div>
        ) : null}
      </form>
    </FormSection>
  )
}
