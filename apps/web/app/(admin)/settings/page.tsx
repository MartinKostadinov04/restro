import { redirect } from 'next/navigation'

import { SETTINGS_SECTIONS, settingsSectionPath } from '@/components/admin/settings-sections'
import { organizationSettingsGuard } from '@/server/venue-page-guard'

// `/settings` has no content of its own: it opens the first section.
export default async function SettingsPage() {
  await organizationSettingsGuard()
  const [first] = SETTINGS_SECTIONS
  redirect(settingsSectionPath(first))
}
