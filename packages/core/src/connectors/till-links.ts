// The first connector's link tables under the integration layer's names (CF-03, D82). A file of its
// own, so that the mirror of a till venue and `till-venues.ts`, which calls that mirror, share them
// without importing each other.
export { barsyVenues as tillVenueLinks, places as tillPlaces } from '@restro/db'
