// A venue's song queue on the CDN (#525): `q/<venue id>.json` holds tonight's requests with the DJ
// and the requests waiting behind them, with their places. Every phone in the room reads this file
// and never the database (rule 4) — the room's own list is the same list for all of them, so it is
// read as a file and not five hundred times as a query. What one guest may see of his own requests
// stays on his own endpoint (D121).
//
// Written by the `publish-song-queue` job, which every write that moves the queue queues in its own
// transaction (a guest's ask or withdrawal, the DJ's marks and his door, the night's releases and
// its sweep), as does a switch of the module (#1026: off, the file has no song in it), merged per
// venue (`SONG_QUEUE_MERGE_SECONDS`). Idempotent: the file is put only when its bytes differ, so a
// mark that changes nothing a guest can see writes nothing.
//
// The forbidden-values walk (rule 3): the tenant id must not be anywhere in it, nor any asking
// guest's session hash, nor the music service's own id of a song, nor the price row a request was
// taken at. No amount is in the file at all, so there is nothing to walk for: the file's shape
// (core/guest-files.ts) has no field that could hold one.
//
// A DELETED venue (D76, `venues.archived_at`) has its file removed (#1111), the way its `v/` and
// `t/` files are: it holds the names guests chose to show, and the night it describes is over for
// the venue. The delete action queues this job; a restore brings the file back with the next
// publish, which writes it again (jobs/publish.ts). A venue the job's tenant does not have is left
// alone: its file is not this tenant's to remove.
import {
  type PublishStore,
  publishPutOptions,
  songQueueFileBytes,
  songQueuePath,
} from '@restro/assets'
import type { VenueId } from '@restro/core'
import { forbiddenPaths, readSongQueueFile, songQueueBackendValues } from '@restro/core/service'
import { type DbPool, venues, withTenant } from '@restro/db'
import { eq } from 'drizzle-orm'

export interface SongQueueFileDeps {
  readonly pool: DbPool
  readonly store: PublishStore
  readonly now: () => Date
}

export type SongQueueFileResult =
  /** The tenant has no such venue: nothing was written or removed. */
  | { readonly status: 'unknown_venue' }
  /** The venue is deleted: its file was removed, or was not there (`removed: false`). */
  | { readonly status: 'withdrawn'; readonly removed: boolean }
  /** The file was written, or was already right. */
  | {
      readonly status: 'done'
      readonly written: boolean
      readonly waiting: number
      readonly withDj: number
    }

function sameBytes(a: Uint8Array | null, b: Uint8Array): boolean {
  return a !== null && a.length === b.length && a.every((byte, index) => byte === b[index])
}

/** Brings the venue's `q/<venue id>.json` in line with the database; see the header. */
export async function writeSongQueueFile(
  deps: SongQueueFileDeps,
  scope: { readonly tenantId: string; readonly venueId: string },
): Promise<SongQueueFileResult> {
  const file = await readSongQueueFile(deps.pool, scope.tenantId, scope.venueId, deps.now())
  if (file === null) return withdrawSongQueueOf(deps, scope)
  const leaks = forbiddenPaths(file, await songQueueBackendValues(deps.pool, file, scope))
  if (leaks.length > 0) {
    throw new Error(`the song queue file holds a backend value at ${leaks.join(', ')}`)
  }
  const path = songQueuePath(scope.venueId as VenueId)
  const bytes = songQueueFileBytes(file)
  const counts = { waiting: file.waiting_total, withDj: file.with_dj.length }
  if (sameBytes(await deps.store.get(path), bytes)) {
    return { status: 'done', written: false, ...counts }
  }
  await deps.store.put(path, bytes, publishPutOptions(path))
  return { status: 'done', written: true, ...counts }
}

/**
 * Removes `q/<venue id>.json` of a venue the tenant has deleted; see the header. Also run by the
 * hourly withdraw sweep (#819), for a deletion whose job the queue could not take.
 */
export async function withdrawSongQueueOf(
  deps: Pick<SongQueueFileDeps, 'pool' | 'store'>,
  scope: { readonly tenantId: string; readonly venueId: string },
): Promise<SongQueueFileResult> {
  const [venue] = await withTenant(deps.pool, scope.tenantId, (tx) =>
    tx.select({ archivedAt: venues.archivedAt }).from(venues).where(eq(venues.id, scope.venueId)),
  )
  if (venue?.archivedAt == null) return { status: 'unknown_venue' }
  const path = songQueuePath(scope.venueId as VenueId)
  if ((await deps.store.get(path)) === null) return { status: 'withdrawn', removed: false }
  await deps.store.delete(path)
  return { status: 'withdrawn', removed: true }
}
