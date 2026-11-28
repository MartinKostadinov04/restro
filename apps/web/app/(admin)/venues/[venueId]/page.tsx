// /venues/<id>: the venue's own address. Each screen has its own path since #460
// (`/venues/<id>/studio`, `/tonight`, `/ordering/settings`…); this page draws none. It sends the
// person to their first screen there (the Studio; a shared device's Tonight), and an old link
// (`?tab=…&section=…`, from a bookmark, an installed panel or an e-mail) to the screen it meant,
// through that screen's guard: the 404 of another organisation's venue and the device's Tonight come
// from there, before the redirect.
import { venuePath } from '@restro/core'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { legacyVenueAddress } from '@/components/admin/workspace-tab-defs'
import { venuePageGuard } from '@/server/venue-page-guard'

export async function generateMetadata() {
  return { title: (await getTranslations('venues'))('title') }
}

export default async function VenuePage({ params, searchParams }: PageProps<'/venues/[venueId]'>) {
  const target = legacyVenueAddress(await searchParams)
  const { venue } = await venuePageGuard((await params).venueId, target.screen)
  redirect(venuePath(venue.id, target.screen, target.query))
}
