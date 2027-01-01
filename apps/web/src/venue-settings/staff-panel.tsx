'use client'

// Settings › Staff and roles (#87, plan `2026-10-27-settings-staff-roles-plan.md`): People, Roles and
// Shared devices on one page, each part for whoever may see it and each control for whoever holds
// its own permission, and after the devices the one
// list those devices follow: where the PIN falls (D141, #324), which `settings.reservations` moves.
// Every control saves through a server action; the service write path checks the rights again and
// logs the change.
import { useTranslations } from 'next-intl'

import type { StaffView } from '@/server/settings/staff-view'
import { useSettingsRun } from '@/service/use-settings-run'
import { PinFallList } from './pin-fall'
import { StaffPeople } from './staff-people'
import { StaffDevices, StaffRoles } from './staff-roles'

export function StaffPanel({ view }: { view: StaffView }) {
  const t = useTranslations('ownerSettings')
  const runner = useSettingsRun(view.email)
  // Said only when nothing on the page can be changed, where the PIN falls included.
  const movesPin =
    (view.operator || view.held.includes('settings.reservations')) && view.pinFall.settingsExist
  const looksOnly = !movesPin && view.may.every((key) => key.endsWith('.see'))
  return (
    <div className="grid grid-cols-1 gap-8" data-testid="staff-panel" aria-busy={runner.pending}>
      <h2 className="text-xl font-semibold tracking-tight">{t('sf_title')}</h2>
      {looksOnly ? (
        <p className="text-sm text-muted-foreground" data-testid="staff-read-only">
          {t('sf_read_only')}
        </p>
      ) : null}
      {view.may.includes('people.see') ? <StaffPeople view={view} runner={runner} /> : null}
      {view.may.includes('roles.see') ? <StaffRoles view={view} runner={runner} /> : null}
      {view.may.includes('devices.see') ? <StaffDevices view={view} runner={runner} /> : null}
      <PinFallList view={view} runner={runner} />
      {runner.dialog}
    </div>
  )
}
