// The keys a person holds at a venue, out of those a screen asks about, for the screen's `canOf`.
// Held, not usable this minute: a button that asks for the password again is still drawn, however
// old the sign-in, and its action asks for the password (D122 §7).
import type { VenueKey } from '@restro/core'
import type { Standing } from '@restro/core/service'

export function heldAt<K extends VenueKey>(
  standing: Standing,
  venueId: string,
  keys: readonly K[],
): K[] {
  return keys.filter((key) =>
    standing.whyNot(key as VenueKey, { venueId }).every((why) => why === 'sign_in_again'),
  )
}
