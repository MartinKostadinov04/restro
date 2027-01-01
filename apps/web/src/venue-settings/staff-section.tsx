// Settings › Staff and roles, a server component (U4, #87): it reads the venue's roles, people and
// shared devices as the signed-in account and hands the panel plain data. Nothing here writes; the
// writes are the server actions in server/settings/staff-actions.ts, which the service write path
// checks again.
import type { Venue } from '@restro/db'
import { getTranslations } from 'next-intl/server'

import { standingToShow } from '@/server/composer/access'
import { heldAt } from '@/server/held-keys'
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
  const mayMovePinFall =
    heldAt(await standingToShow(), venue.id, ['booking_settings.pin']).length > 0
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
  // The three default roles are stored under English names; the screen words them itself.
  const t = await getTranslations('ownerSettings')
  const named = (name: string, kind: string | null) =>
    kind === 'staff' || kind === 'manager' || kind === 'owner' ? t(`sf_role_default.${kind}`) : name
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
