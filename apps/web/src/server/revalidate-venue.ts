import { VENUE_SCREENS, venuePath } from '@restro/core'
import { revalidatePath } from 'next/cache'

// What a server action refreshes after a write to one venue (#460): every screen of that venue, each
// by its literal address. Next tags a page with its own pathname and with its route's layouts by
// pattern (`/(admin)/venues/[venueId]/layout`), so a literal venue path with a `type` reaches no
// page; the screens are named one by one instead, and no other venue's pages are touched.

/** The literal address of every screen of a venue, as a server action refreshes them. */
export function venueScreenPaths(venueId: string): string[] {
  return VENUE_SCREENS.map((screen) => venuePath(venueId, screen))
}

/** Refreshes every screen of one venue after a write to it. */
export function revalidateVenueScreens(venueId: string): void {
  for (const path of venueScreenPaths(venueId)) revalidatePath(path)
}

/** Refreshes every venue's admin screens, after a write that every venue of the organisation shows. */
export function revalidateAllVenueScreens(): void {
  revalidatePath('/(admin)/venues/[venueId]', 'layout')
}
