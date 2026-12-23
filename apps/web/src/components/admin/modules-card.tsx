'use client'

// Venue › Settings › General › Modules (D155, #461; D210, #1026), the tab's last card before the
// danger zone: one switch per module. A switch saves at once, says so with Undo, and a refusal is an
// error toast that names the fix. The owner switches the modules the venue has access to; one it has
// no access to is off and says who gives it. Restro's team switches too, and reads on every row
// whether the venue has access, with one button that gives or removes it. Everyone else reads the
// switches and a line saying who can. A hand-made venue's Ordering is off and says why.
import type { VenueModule, VenueModules } from '@restro/core'
import { useTranslations } from 'next-intl'
import { type ReactNode, useId, useOptimistic } from 'react'

import { Button } from '@/components/ui/button'
import { FormSection } from '@/components/ui/form-section'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { openModuleAction, switchModuleAction } from '@/server/settings/modules-actions'
import { useSettingsRun } from '@/service/use-settings-run'

/** The modules in the card's order. */
const ROWS = ['ordering', 'reservations', 'song_requests'] as const satisfies readonly VenueModule[]

/** The card's sentence for each refusal the actions can answer. */
const REFUSALS: Readonly<Record<string, string>> = {
  guest_features_on: 'md_guest_features_on',
  tables_open: 'md_tables_open',
  booking_page_on: 'md_booking_page_on',
  bookings_to_come: 'md_bookings_to_come',
  no_bill: 'md_no_bill',
  module_not_opened: 'md_no_access',
  module_on: 'md_access_on',
  forbidden: 'err.permission_denied',
  venue_missing: 'err.venue_missing',
}

export function ModulesCard({
  venueId,
  email,
  modules,
  opened,
  takesOrders,
  canSwitch,
  restroTeam,
}: {
  venueId: string
  /** The signed-in person's email, for the password asked again after 15 minutes (D122 §7). */
  email: string
  /** The venue's modules as saved (`readModules`). */
  modules: VenueModules
  /** The modules the venue has access to (`readOpenedModules`). */
  opened: VenueModules
  /** The venue's source can take orders onto a bill; a hand-made venue's cannot. */
  takesOrders: boolean
  /** The organisation's owner, or Restro's team (`canSwitchModules`); the action checks again. */
  canSwitch: boolean
  /** A sign-in of Restro's team, which alone gives and removes access; the action checks again. */
  restroTeam: boolean
}) {
  const t = useTranslations('ownerSettings')
  // A switch older than 15 minutes since the password asks for it again, then switches (D122 §7).
  const { pending, run, dialog } = useSettingsRun(email)
  const [shown, show] = useOptimistic(modules)
  const [access, showAccess] = useOptimistic(opened)
  const id = useId()

  const words = (error: string) => {
    const key = REFUSALS[error]
    return key === undefined ? undefined : t(key)
  }

  function change(module: VenueModule, on: boolean) {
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

  function changeAccess(module: VenueModule, given: boolean) {
    run(
      async () => {
        showAccess({ ...access, [module]: given })
        return openModuleAction({ venueId, module, opened: given })
      },
      {
        done: t(given ? 'md_access_given' : 'md_access_removed', { module: t(`md_${module}`) }),
        undo: () => openModuleAction({ venueId, module, opened: !given }),
        words,
      },
    )
  }

  /**
   * Why a module that is off cannot be turned on, one reason a row: Ordering where the source has
   * no bill comes before the missing access, which Restro's team reads as the row's state instead.
   */
  function rowOf(module: VenueModule): { locked: boolean; reason: string | null } {
    if (shown[module]) return { locked: false, reason: null }
    if (module === 'ordering' && !takesOrders) return { locked: true, reason: t('md_no_bill') }
    if (access[module]) return { locked: false, reason: null }
    return { locked: true, reason: restroTeam ? null : t('md_no_access') }
  }

  return (
    <FormSection title={t('md_title')} description={t('md_line')}>
      <ul className="divide-y rounded-md border" data-testid="modules-card" aria-busy={pending}>
        {ROWS.map((module) => {
          const { locked, reason } = rowOf(module)
          return (
            <ModuleRow
              key={module}
              id={`${id}-${module}`}
              module={module}
              name={t(`md_${module}`)}
              line={t(`md_${module}_line`)}
              reason={reason}
              checked={shown[module]}
              disabled={!canSwitch || pending || locked}
              onChange={(on) => change(module, on)}
            >
              {restroTeam ? (
                <ModuleAccess
                  name={t(`md_${module}`)}
                  given={access[module]}
                  disabled={pending}
                  onChange={(given) => changeAccess(module, given)}
                />
              ) : null}
            </ModuleRow>
          )
        })}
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
  children,
}: {
  id: string
  module: VenueModule
  name: string
  line: string
  /** Why the switch cannot be turned on here, under the line. */
  reason: string | null
  checked: boolean
  disabled: boolean
  onChange: (on: boolean) => void
  /** Under the words and outside the switch's label. */
  children?: ReactNode
}) {
  return (
    <li className="flex min-h-11 items-center gap-3 px-3 py-2" data-module={module}>
      <div className="min-w-0 flex-1">
        {/* The words are the switch's label: the whole row's text is a 44 px target (D123). */}
        <Label htmlFor={id} className="block cursor-pointer py-1 font-normal">
          <span className="block break-words font-medium">{name}</span>
          <span className="block text-sm text-muted-foreground">{line}</span>
          {reason === null ? null : (
            <span className="block text-sm text-muted-foreground" data-testid="modules-reason">
              {reason}
            </span>
          )}
        </Label>
        {children}
      </div>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </li>
  )
}

/** Restro's team only: whether the venue has access to the module, and the button that changes it. */
function ModuleAccess({
  name,
  given,
  disabled,
  onChange,
}: {
  name: string
  given: boolean
  disabled: boolean
  onChange: (given: boolean) => void
}) {
  const t = useTranslations('ownerSettings')
  const label = t(given ? 'md_access_remove' : 'md_access_give')
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1">
      <span className="text-sm text-muted-foreground" data-testid="modules-access">
        {t(given ? 'md_access_yes' : 'md_access_no')}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`${label}: ${name}`}
        disabled={disabled}
        onClick={() => onChange(!given)}
      >
        {label}
      </Button>
    </div>
  )
}
