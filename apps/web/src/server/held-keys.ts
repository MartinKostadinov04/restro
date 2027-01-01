// The keys a person holds at a venue, out of those a screen asks about, for the screen's `canOf`.
import type { Access, VenueKey } from '@restro/core'

export function heldAt<K extends VenueKey>(
  access: Access,
  venueId: string,
  keys: readonly K[],
): K[] {
  return keys.filter((key) => access.check(key as VenueKey, { venueId }) !== null)
}
