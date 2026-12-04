'use client'

// Venue › Settings › General › Modules (D155, #461), the tab's last card before the danger zone:
// one switch per module. A switch saves at once, says so with Undo, and a refusal is an error toast
// that names the fix (the writer's three refusals). The owner switches; everyone else reads the
// switches and a line saying who can. A hand-made venue's Ordering is off and says why. Song
// requests show as they are saved, and their switch is locked for everyone: only Restro moves it,
// until the abuse limits are settled (#879, #911).
import type { VenueModules } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useId, useOptimistic } from 'react'

import { FormSection } from '@/components/ui/form-section'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { type SwitchedModule, switchModuleAction } from '@/server/settings/modules-actions'
import { useSettingsRun } from '@/service/use-settings-run'

/** The card's sentence for each refusal the action can answer. */
const REFUSALS: Readonly<Record<string, string>> = {
  guest_features_on: 'md_guest_features_on',
  tables_open: 'md_tables_open',
  booking_page_on: 'md_booking_page_on',
  bookings_to_come: 'md_bookings_to_come',
  no_bill: 'md_no_bill',
  forbidden: 'err.permission_denied',
  venue_missing: 'err.venue_missing',
}

export function ModulesCard({
  venueId,
  email,
  modules,
  takesOrders,
  canSwitch,
}: {
  venueId: string
  /** The signed-in person's email, for the password asked again after 15 minutes (D122 §7). */
  email: string
  /** The venue's modules as saved (`readModules`). */
  modules: VenueModules
  /** The venue's source can take orders onto a bill; a hand-made venue's cannot. */
  takesOrders: boolean
  /** The organisation's owner (`canSwitchModules`); the action checks again. */
  canSwitch: boolean
}) {
  const t = useTranslations('ownerSettings')
  // A switch older than 15 minutes since the password asks for it again, then switches (D122 §7).
  const { pending, run, dialog } = useSettingsRun(email)
  const [shown, show] = useOptimistic(modules)
  const id = useId()

  const words = (error: string) => {
    const key = REFUSALS[error]
    return key === undefined ? undefined : t(key)
  }

  function change(module: SwitchedModule, on: boolean) {
    const name = t(`md_${module}`)
    // Ordering switched off where the source has no bill cannot come back on (`no_bill`): no Undo
    // is offered that the server would refuse.
    const undoable = !(module === 'ordering' && !on && !takesOrders)
    run(
      async () => {
        show({ ...shown, [module]: on })
        return switchModuleAction({ venueId, module, on })
      },
      {
        done: t(on ? 'md_on' : 'md_off', { module: name }),
        ...(undoable ? { undo: () => switchModuleAction({ venueId, module, on: !on }) } : {}),
        words,
      },
    )
  }

  // Ordering cannot go on where the source has no bill; once on, it can still go off.
  const orderingLocked = !takesOrders && !shown.ordering

  return (
    <FormSection title={t('md_title')} description={t('md_line')}>
      <ul className="divide-y rounded-md border" data-testid="modules-card" aria-busy={pending}>
        <ModuleRow
          id={`${id}-ordering`}
          module="ordering"
          name={t('md_ordering')}
          line={t('md_ordering_line')}
          reason={orderingLocked ? t('md_no_bill') : null}
          checked={shown.ordering}
          disabled={!canSwitch || pending || orderingLocked}
          onChange={(on) => change('ordering', on)}
        />
        <ModuleRow
          id={`${id}-reservations`}
          module="reservations"
          name={t('md_reservations')}
          line={t('md_reservations_line')}
          reason={null}
          checked={shown.reservations}
          disabled={!canSwitch || pending}
          onChange={(on) => change('reservations', on)}
        />
        {/*
          Song requests show the venue's real state and no owner may move them: the demo club's are
          on (#911) and every other venue's are off, and in both cases only Restro switches them,
          until the abuse limits are settled (#879). So `disabled` and the reason are unconditional,
          unlike Ordering's, whose lock depends on the source; `onChange` is never reached.
        */}
        <ModuleRow
          id={`${id}-song-requests`}
          module="song_requests"
          name={t('md_song_requests')}
          line={t('md_song_requests_line')}
          reason={t('md_song_requests_locked')}
          checked={shown.song_requests}
          disabled
          onChange={() => undefined}
        />
      </ul>
      {canSwitch ? null : (
        <p className="text-sm text-muted-foreground" data-testid="modules-read-only">
          {t('md_read_only')}
        </p>
      )}
      {dialog}
    </FormSection>
  )
}

function ModuleRow({
  id,
  module,
  name,
  line,
  reason,
  checked,
  disabled,
  onChange,
}: {
  id: string
  module: keyof VenueModules
  name: string
  line: string
  /** Why the switch cannot be turned on here, under the line. */
  reason: string | null
  checked: boolean
  disabled: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <li className="flex min-h-11 items-center gap-3 px-3 py-2" data-module={module}>
      {/* The words are the switch's label: the whole row's text is a 44 px target (D123). */}
      <Label htmlFor={id} className="block min-w-0 flex-1 cursor-pointer py-1 font-normal">
        <span className="block break-words font-medium">{name}</span>
        <span className="block text-sm text-muted-foreground">{line}</span>
        {reason === null ? null : (
          <span className="block text-sm text-muted-foreground" data-testid="modules-reason">
            {reason}
          </span>
        )}
      </Label>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </li>
  )
}
