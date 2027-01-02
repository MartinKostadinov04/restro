'use client'

// Settings › Staff and roles (#87, plan `2026-10-27-settings-staff-roles-plan.md`): People, Roles and
// Shared devices on one page, each part for whoever may see it and each control for whoever holds
// its own permission, and after the devices the one
// list those devices follow: where the PIN falls (D141, #324), which `booking_settings.pin` moves.
// Every control saves through a server action; the service write path checks the rights again and
// logs the change.
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'

import type { StaffView } from '@/server/settings/staff-view'
import type { TeamView } from '@/server/settings/team-view'
import { useSettingsRun } from '@/service/use-settings-run'
import { PinFallList } from './pin-fall'
import { RoleView } from './role-view'
import { RolesList } from './roles-list'
import { StaffPeople } from './staff-people'
import { StaffDevices } from './staff-roles'
import { useRoleQueues } from './use-role-queues'

/** The query parameter that names the opened role, so reload and "back" keep the place. */
const ROLE = 'role'

function go(ref: string | null, how: 'pushState' | 'replaceState') {
  const url = new URL(window.location.href)
  if (ref === null) url.searchParams.delete(ROLE)
  else url.searchParams.set(ROLE, ref)
  window.history[how](null, '', url)
}

export function StaffPanel({ view, team }: { view: StaffView; team: TeamView }) {
  const t = useTranslations('ownerSettings')
  const runner = useSettingsRun(view.email)
  const queueOf = useRoleQueues(runner, view.venueId)
  // Said only when nothing on the page can be changed, where the PIN falls included.
  const movesPin = view.mayMovePinFall && view.pinFall.settingsExist
  const looksOnly = !movesPin && view.may.every((key) => key.endsWith('.see'))
  const wanted = useSearchParams().get(ROLE)
  // A default role gets its id with its first save: the opened one stays itself under the new name.
  const moved = useRef(new Map<string, string>())
  const before = wanted === null ? undefined : moved.current.get(wanted)
  const opened =
    team.roles?.find(({ ref }) => ref === wanted) ?? team.roles?.find(({ ref }) => ref === before)
  // Back from a role, the focus goes to the row it was opened from.
  const last = useRef<string | null>(null)
  useEffect(() => {
    if (opened !== undefined) last.current = opened.ref
    else if (last.current !== null) {
      document.querySelector<HTMLElement>(`[data-role="${last.current}"]`)?.focus()
      last.current = null
    }
  }, [opened])
  return (
    <div className="grid grid-cols-1 gap-8" data-testid="staff-panel" aria-busy={runner.pending}>
      <h2 className="text-xl font-semibold tracking-tight">{t('sf_title')}</h2>
      {looksOnly ? (
        <p className="text-sm text-muted-foreground" data-testid="staff-read-only">
          {t('sf_read_only')}
        </p>
      ) : null}
      {opened === undefined ? (
        <>
          {view.may.includes('people.see') ? (
            <StaffPeople view={view} team={team} runner={runner} />
          ) : null}
          {view.may.includes('roles.see') ? (
            <RolesList
              view={view}
              team={team}
              runner={runner}
              onOpen={(ref) => go(ref, 'pushState')}
            />
          ) : null}
          {view.may.includes('devices.see') ? <StaffDevices view={view} runner={runner} /> : null}
          <PinFallList view={view} runner={runner} />
        </>
      ) : (
        <RoleView
          key={before ?? opened.ref}
          view={view}
          team={team}
          role={opened}
          runner={runner}
          queue={queueOf(before ?? opened.ref, {
            ref: opened.ref,
            version: opened.version,
            name: opened.name,
            permissions: opened.permissions,
          })}
          onBack={() => go(null, 'pushState')}
          onRef={(ref) => {
            moved.current.set(ref, before ?? opened.ref)
            // Gone back to the list meanwhile: the role is not opened again.
            if (new URLSearchParams(window.location.search).has(ROLE)) go(ref, 'replaceState')
          }}
        />
      )}
      {runner.dialog}
    </div>
  )
}
