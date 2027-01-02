// Settings › Staff and roles, a server component (U4, #87): it reads the venue's roles, people and
// shared devices as the signed-in account and hands the panel plain data. Nothing here writes; the
// writes are the server actions in server/settings/staff-actions.ts, which the service write path
// checks again.
import type { Venue } from '@restro/db'
import { getTranslations } from 'next-intl/server'

import { standingToShow } from '@/server/composer/access'
import { loadStaffView } from '@/server/settings/staff-view'
import { loadTeamView } from '@/server/settings/team-view'

import { SectionFailed } from '@/service/section-notices'
import { roleName } from './role-names'
import { StaffPanel } from './staff-panel'

export async function StaffSection({
  tenantId,
  venue,
  userId,
  sessionId,
  email,
}: {
  tenantId: string
  venue: Venue
  userId: string
  sessionId: string
  email: string
}) {
  // A module that is off says nothing about who may: the list shows as it does while it is on.
  const standing = await standingToShow()
  const mayMovePinFall = standing
    .whyNot('booking_settings.pin', { venueId: venue.id })
    .every((why) => why === 'sign_in_again' || why === 'module_off')
  const view = await loadStaffView({
    tenantId,
    venueId: venue.id,
    venueName: venue.name,
    timeZone: venue.timezone,
    userId,
    sessionId,
    email,
    mayMovePinFall,
  })
  if (view === null) return <SectionFailed what="staff" />
  const team = await loadTeamView({
    tenantId,
    venueId: venue.id,
    userId,
    sessionId,
    may: view.may,
    standing,
  })
  // The shipped roles are stored under English names; the screen words them itself.
  const t = await getTranslations('ownerSettings')
  const roles = view.roles.map((role) => ({
    ...role,
    name: roleName(t, role.name, role.defaultKind),
  }))
  const tabletRole = <Role extends { readonly name: string; readonly kind: string | null }>(
    role: Role,
  ): Role => ({ ...role, name: roleName(t, role.name, role.kind) })
  return (
    <StaffPanel
      team={team}
      view={{
        ...view,
        roles,
        tabletRoles: view.tabletRoles.map(tabletRole),
        devices: view.devices.map((device) => ({
          ...device,
          role: device.role === null ? null : tabletRole(device.role),
        })),
      }}
    />
  )
}
