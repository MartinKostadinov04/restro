// A venue's booking file on the CDN (#577): `b/<venue id>.json` holds what the venue's booking page
// shows: its name, whether the page takes requests, its clock, each weekday's hours and its closed
// dates from today on, and the venue's own privacy notice address once its legal details are in
// (#1136), which the song and booking pages and Restro's notice page link. The guest page reads it
// and never the database (rule 4). Written for every published venue, whatever its modules, by the
// `publish-booking` job, which the settings that change it queue in their own transaction, and
// after every publish. Idempotent: the file is put only when its bytes differ. A venue that is
// deleted or not published leaves the organisation's index, so its page cannot find the file; the
// file itself is left as it is.
//
// The forbidden-values walk (rule 3): the tenant id must not be anywhere in it, nor any Table's id
// or code, nor an Area's POS key (#580: the plans and Areas a guest picks from name the spot and the
// Area, never the Table a spot sends its orders to).
import { bookingFileBytes, bookingPath, type PublishStore, publishPutOptions } from '@restro/assets'
import { prepaymentsAllowed, type VenueId } from '@restro/core'
import { bookingBackendValues, forbiddenPaths, readBookingFile } from '@restro/core/service'
import type { DbPool } from '@restro/db'

export interface BookingFileDeps {
  readonly pool: DbPool
  readonly store: PublishStore
  readonly now: () => Date
  /** The platform's prepayment gate (#582); read from the environment when not given. */
  readonly prepaymentsAllowed?: boolean
}

export type BookingFileResult =
  /** The tenant has no such live venue: nothing was written. */
  | { readonly status: 'unknown_venue' }
  /** The file was written, or was already right. */
  | { readonly status: 'done'; readonly written: boolean; readonly on: boolean }

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  return a !== null && a.length === b.length && a.every((byte, index) => byte === b[index])
}

/** Brings the venue's `b/<venue id>.json` in line with the database; see the header. */
export async function writeBookingFile(
  deps: BookingFileDeps,
  scope: { readonly tenantId: string; readonly venueId: string },
): Promise<BookingFileResult> {
  const file = await readBookingFile(deps.pool, scope.tenantId, scope.venueId, deps.now(), {
    prepaymentsAllowed: deps.prepaymentsAllowed ?? prepaymentsAllowed(process.env),
  })
  if (file === null) return { status: 'unknown_venue' }
  const leaks = forbiddenPaths(file, await bookingBackendValues(deps.pool, file, scope))
  if (leaks.length > 0) {
    throw new Error(`the booking file holds a backend value at ${leaks.join(', ')}`)
  }
  const path = bookingPath(scope.venueId as VenueId)
  const bytes = bookingFileBytes(file)
  if (sameBytes(await deps.store.get(path), bytes)) {
    return { status: 'done', written: false, on: file.on }
  }
  await deps.store.put(path, bytes, publishPutOptions(path))
  return { status: 'done', written: true, on: file.on }
}
