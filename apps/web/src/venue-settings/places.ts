// Places as a sentence names them: core says which the reader may be told, and the rest are only
// "other venues".
import type { TeamRoleView } from '@/server/settings/team-view'

export type Places = TeamRoleView['usedAt']

export function placesText(
  t: (key: 'sf_place_org' | 'sf_place_other') => string,
  places: Places,
): string {
  return [
    ...places.venues.map(({ name }) => name),
    ...(places.organization ? [t('sf_place_org')] : []),
    ...(places.others ? [t('sf_place_other')] : []),
  ].join(', ')
}

/** Only the venue the page is open at. */
export function onlyHere(places: Places, venueId: string): boolean {
  return (
    !places.organization && !places.others && places.venues.every((venue) => venue.id === venueId)
  )
}
