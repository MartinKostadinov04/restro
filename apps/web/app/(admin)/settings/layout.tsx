import { venuePath } from '@restro/core'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import type { ReactNode } from 'react'

import { SettingsHeader } from '@/components/admin/settings-header'
import { SettingsNav } from '@/components/admin/settings-nav'
import { requireTenant } from '@/server/session'
import { organizationKeysShown } from '@/server/settings/rights'
import { tabletOfSignIn } from '@/server/staff/facts'
import { venuePersonOf } from '@/server/venue-viewer'

// No title of its own: a plain title here would drop the root's "%s · Restro" template for the
// sections below it, whose browser tabs would then read only "General" (screen review 2026-11-18,
// S21). `/settings` itself only redirects.

// The frame of the organisation's Settings (D73, D74): a title, the sections to move between, and
// a slot for the open section. Not a staff-only or a DJ-only sign-in's (D157, D171): each page asks
// `organizationSettingsGuard`; who may change what is decided per section, inside the section's
// own page. As in every admin layout, the pages check the session themselves. The layout only reads
// what the sections with a permission of their own ask (Deleted venues, D76); their pages ask it
// again.
export default async function SettingsLayout({ children }: { children: ReactNode }) {
  const t = await getTranslations('settings')
  const tNav = await getTranslations('nav')
  const tenant = await requireTenant()
  // A shared device has no link here; an old link sends it to its venue (#467), as every page below
  // does through `organizationSettingsGuard`.
  const device = await tabletOfSignIn(venuePersonOf(tenant))
  if (device !== null) redirect(venuePath(device.venueId))

  return (
    <>
      <SettingsHeader />
      <div className="mx-auto w-full max-w-7xl flex-1 space-y-6 px-4 py-6 sm:px-6 lg:px-8">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {tNav('settingsOf.organization')}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('description')}</p>
        </div>
        <SettingsNav held={await organizationKeysShown(['owner.venue_delete'])} />
        <div data-testid="settings-content">{children}</div>
      </div>
    </>
  )
}
