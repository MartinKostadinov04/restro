// Settings › Staff and roles, a server component (U4, #87): it reads the venue's roles, people and
// shared devices as the signed-in account and hands the panel plain data. Nothing here writes; the
// writes are the server actions in server/settings/staff-actions.ts, which the service write path
// checks again.
import { shippedRole } from '@restro/core'
import type { Venue } from '@restro/db'
import { getTranslations } from 'next-intl/server'

import { standingToShow } from '@/server/composer/access'
import { loadStaffView } from '@/server/settings/staff-view'

import { SectionFailed } from '@/service/section-notices'
import { StaffPanel } from './staff-panel'

export async function StaffSection({
  tenantId,
  venue,
  userId,
  sessionId,
  email,
  held,
}: {
  tenantId: string
  venue: Venue
  userId: string
  sessionId: string
  email: string
  held: Parameters<typeof loadStaffView>[0]['held']
}) {
  // A module that is off says nothing about who may: the list shows as it does while it is on.
  const mayMovePinFall = (await standingToShow())
    .whyNot('booking_settings.pin', { venueId: venue.id })
    .every((why) => why === 'sign_in_again' || why === 'module_off')
  const view = await loadStaffView({
    tenantId,
    venueId: venue.id,
    venueName: venue.name,
    userId,
    sessionId,
    email,
    held,
    mayMovePinFall,
  })
  if (view === null) return <SectionFailed what="staff" />
  // The shipped roles are stored under English names; the screen words them itself.
  const t = await getTranslations('ownerSettings')
  const named = (name: string, kind: string | null) => {
    if (kind === 'shared_tablet') {
      // One the venue renamed keeps the venue's own name.
      return name === shippedRole(kind).name ? t(`sf_role_default.${kind}`) : name
    }
    return kind === 'staff' || kind === 'manager' || kind === 'owner'
      ? t(`sf_role_default.${kind}`)
      : name
  }
  const roles = view.roles.map((role) => ({ ...role, name: named(role.name, role.defaultKind) }))
  const tabletRole = <Role extends { readonly name: string; readonly kind: string | null }>(
    role: Role,
  ): Role => ({ ...role, name: named(role.name, role.kind) })
  return (
    <StaffPanel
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
