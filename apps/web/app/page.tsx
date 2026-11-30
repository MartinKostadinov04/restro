import { venuePath } from '@restro/core'
import { redirect } from 'next/navigation'

import { openingVenueFor } from '@/server/opening-venue'
import { requireTenant } from '@/server/session'
import { venuePersonOf } from '@/server/venue-viewer'

// The admin opens inside the venue (D158): the one venue the person can open, else the one they
// used last, else the venues list, which also keeps a staff-only sign-in's landing (D141) and a
// shared device's. Not signed in? The proxy has already sent the visitor to /login before this runs.
export default async function HomePage() {
  const venueId = await openingVenueFor(venuePersonOf(await requireTenant()))
  redirect(venueId === null ? '/venues' : venuePath(venueId))
}
