// /venues/<id>: the venue's own address. Each screen has its own path since #460
// (`/venues/<id>/studio`, `/tonight`, `/ordering/settings`…); this page draws none. It sends the
// person to their first screen there (the Studio; a shared device's Tonight; a staff-only sign-in's
// Reservations or Tonight, D157), and an old link
// (`?tab=…&section=…`, from a bookmark, an installed panel or an e-mail) to the screen it meant,
// through that screen's guard: the 404 of another organisation's venue and the device's Tonight come
// from there, before the redirect.
import { hoursConfigured, readModules, readOrderingSettings, venuePath } from '@restro/core'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { legacyVenueAddress } from '@/components/admin/workspace-tab-defs'
import { requireTenant } from '@/server/session'
import { venuePageGuard } from '@/server/venue-page-guard'
import { getVenue } from '@/server/venues'

export async function generateMetadata() {
  return { title: (await getTranslations('venues'))('title') }
}

export default async function VenuePage({ params, searchParams }: PageProps<'/venues/[venueId]'>) {
  // Where an old Hours link leads follows the venue's modules (D155, #461) and whether a day is
  // opened (#1137). Both reads are the
  // request's cached ones the guard makes again; a venue not found is the guard's 404 below.
  const tenant = await requireTenant()
  const found = await getVenue(tenant.organization.id, (await params).venueId)
  const target = legacyVenueAddress(
    await searchParams,
    found === null ? undefined : readModules(found.settings),
    found === null ? undefined : hoursConfigured(readOrderingSettings(found.settings).serviceHours),
  )
  const { venue } = await venuePageGuard((await params).venueId, target.screen)
  redirect(venuePath(venue.id, target.screen, target.query))
}
