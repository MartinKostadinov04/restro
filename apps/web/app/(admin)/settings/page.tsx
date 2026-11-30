import { redirect } from 'next/navigation'

import { SETTINGS_SECTIONS, settingsSectionPath } from '@/components/admin/settings-sections'
import { organizationSettingsGuard } from '@/server/venue-page-guard'

// `/settings` has no content of its own: it opens the first section.
export default async function SettingsPage() {
  // A shared device: the Settings frame says what it takes instead (RR-85).
  if ((await organizationSettingsGuard()) === null) return null
  const [first] = SETTINGS_SECTIONS
  redirect(settingsSectionPath(first))
}
