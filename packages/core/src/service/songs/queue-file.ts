// The venue's song queue as the whole room reads it (ticket #525; spec #520 feature set 5; rules 3
// and 4, D165, D166, decision log rows 1.11 and 1.14).
//
// Five hundred phones in one club all want the same list, so they read a **published file** —
// `q/<venue id>.json`, written by the worker beside the menu's own published files — and never the
// database (rule 4), exactly as the guest page already reads its menu. What one phone may see of
// its *own* requests and its own money stays on D121's endpoint at its own slow cadence; nothing of
// one guest's money, and no name he did not give, is in this file.
//
// - `readSongQueueFile` — the content of `q/<venue id>.json` at `now`: tonight's requests with the
//   DJ and the requests waiting behind them, with their places. Public fields only; the publisher
//   walks it for forbidden values before writing it (`songQueueBackendValues`, rule 3).
// - `songQueueFileOf` — the same read's pure half: rows in, file out. The property test beside it
//   drives this one, so the rule "nothing rule 3 forbids is ever in the file" is proved over
//   generated rows and generated field names rather than over one hand-written example.
//
// **A place is a fact and a time never is** (D165, row 1.11). The file carries places and nothing
// that implies a clock: no estimate, no "asked at", no countdown, not even the file's own age. A
// request with the DJ has no place (that set has no order inside it, D164) and a free request has
// none (it queues behind every paid one, so a number would promise what cannot move, D162).
//
// **One definition of the queue.** The places here are counted over the same order the DJ's screen
// and the guest's own slice are read in (`queueOrder`), over every waiting *song* of the night that
// stands (`requestStands`, D207): one nobody has paid for yet is in none of the three. A
// greeting is not one: it is its own order with its own tray beside the songs (D203), it is read
// out rather than played and it has no title to publish, so it is neither counted nor published. So
// the number this file gives a guest is the same number their own endpoint gives them, and the two
// surfaces can never disagree.

import {
  type DbPool,
  songAwaiting,
  songNights,
  songRequests,
  songSettings,
  songs,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, count, eq, isNull } from 'drizzle-orm'

import {
  SONG_QUEUE_FILE_WAITING_MAX,
  SONG_QUEUE_FILE_WITH_DJ_MAX,
  type SongQueueEntry,
  type SongQueueFile,
} from '../../guest-files'
import type { VenueId } from '../../ids'
import { readModules } from '../../modules'
import { serviceDate } from '../../service-day'
import { queueOrder, requestStands } from './rows'

/**
 * One request as the read hands it to the builder: the stored row's own words, backend values and
 * all. What may be published of it is the builder's decision and nowhere else.
 */
export interface SongQueueFileRow {
  readonly id: string
  readonly kind: string
  /** Our own record of the song (D173); null on a greeting, which names none. */
  readonly title: string | null
  readonly artist: string | null
  readonly supporters: number
  readonly isFree: boolean
  /** The name this guest chose to show, or null for none (D162). */
  readonly guestName: string | null
}

/** What the file is built from. */
export interface SongQueueFileInput {
  readonly venueId: string
  readonly serviceDate: string
  /** The requests with the DJ, in a neutral order (the set has none of its own, D164). */
  readonly withDj: readonly SongQueueFileRow[]
  /** Every waiting request of the night in queue order: the places are counted over all of them. */
  readonly waiting: readonly SongQueueFileRow[]
  /** How many requests wait in all, however many of them `waiting` holds. */
  readonly waitingTotal: number
  /** The venue shows guests' names at all (D171); off, no name is published for anyone. */
  readonly showNames: boolean
}

/** A row we hold a song for: a greeting order is not one, and neither is a row with no title. */
type PublishableRow = SongQueueFileRow & { readonly title: string; readonly artist: string }

/** A row is publishable when it is a song we hold a title and an artist for (D173). */
function isPublishable(row: SongQueueFileRow): row is PublishableRow {
  return (
    row.kind === 'song' &&
    row.title !== null &&
    row.title !== '' &&
    row.artist !== null &&
    row.artist !== ''
  )
}

/**
 * One entry of the file. Everything else of the row stays in the backend: its session hash, its
 * amount, its currency, its price row, its payment, its greeting's words, its times (rule 3).
 */
function entryOf(row: PublishableRow, place: number | null, showNames: boolean): SongQueueEntry {
  return {
    id: row.id as SongQueueEntry['id'],
    title: row.title,
    artist: row.artist,
    supporters: row.supporters,
    place,
    // Both halves of the opt-in: the venue shows names (D171) and this guest gave one (D162).
    name: showNames && row.guestName !== null && row.guestName !== '' ? row.guestName : null,
  }
}

/**
 * The file from the rows: pure, and the only place that decides what the room may read. The places
 * are the positions among the waiting *songs*, counted over every one of them and not only the
 * published ones (a song we hold no title for still has its place), so this file and D121's
 * endpoint always say the same number (see this file's head). A greeting is no song and costs no
 * place, whatever this is handed: the rule does not rest on the read having filtered.
 */
export function songQueueFileOf(input: SongQueueFileInput): SongQueueFile {
  const waiting: SongQueueEntry[] = []
  const songsWaiting = input.waiting.filter((row) => row.kind === 'song')
  for (const [index, row] of songsWaiting.entries()) {
    // The file lists the front of the queue; a place further back than that is published for
    // nobody, rather than published without its number.
    if (index >= SONG_QUEUE_FILE_WAITING_MAX) break
    if (!isPublishable(row)) continue
    // A free request shows no place at all (D165), whatever its position happens to be.
    waiting.push(entryOf(row, row.isFree ? null : index + 1, input.showNames))
  }
  return {
    venue_id: input.venueId as VenueId,
    service_date: input.serviceDate,
    with_dj: input.withDj
      .filter(isPublishable)
      .slice(0, SONG_QUEUE_FILE_WITH_DJ_MAX)
      // With the DJ there is no order and so no place (D164): never a number here.
      .map((row) => entryOf(row, null, input.showNames)),
    waiting,
    waiting_total: input.waitingTotal,
  }
}

const QUEUE_COLUMNS = {
  id: songRequests.id,
  kind: songRequests.kind,
  title: songs.title,
  artist: songs.artist,
  supporters: songRequests.supporters,
  isFree: songRequests.isFree,
  guestName: songRequests.guestName,
}

/** An empty queue for a venue that runs no song requests: the file says so rather than going stale. */
const emptyQueue = (venueId: string, night: string): SongQueueFile => ({
  venue_id: venueId as VenueId,
  service_date: night,
  with_dj: [],
  waiting: [],
  waiting_total: 0,
})

/**
 * The content of `q/<venue id>.json` at `now`, or null when the tenant has no such live venue. A
 * venue whose song requests are off (the module, D155, or the venue's own switch, D171) publishes
 * an empty queue: the room reads "nothing is waiting" and never last night's list.
 */
export async function readSongQueueFile(
  pool: DbPool,
  tenantId: string,
  venueId: string,
  now: Date,
): Promise<SongQueueFile | null> {
  return withTenant(pool, tenantId, async (tx) => {
    const [venue] = await tx
      .select({
        timezone: venues.timezone,
        serviceDayEndsAt: venues.serviceDayEndsAt,
        settings: venues.settings,
      })
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt)))
    if (venue === undefined) return null
    const night = serviceDate(now, venue.timezone, venue.serviceDayEndsAt)

    const [settings] = await tx
      .select({ requestsOn: songSettings.requestsOn, showNames: songSettings.showGuestNames })
      .from(songSettings)
      .where(eq(songSettings.venueId, venueId))
    if (!readModules(venue.settings).song_requests || settings?.requestsOn !== true) {
      return emptyQueue(venueId, night)
    }
    // The night's row is read for nothing else: a night nobody opened has no queue to publish.
    const [opened] = await tx
      .select({ serviceDate: songNights.serviceDate })
      .from(songNights)
      .where(and(eq(songNights.venueId, venueId), eq(songNights.serviceDate, night)))
    if (opened === undefined) return emptyQueue(venueId, night)

    const waiting = and(
      eq(songRequests.venueId, venueId),
      eq(songRequests.serviceDate, night),
      isNull(songRequests.settledAt),
      eq(songRequests.status, 'waiting'),
      // A greeting is no place in the song queue (D203): it is its own order in its own tray, so
      // it is neither counted here nor in the guest's own endpoint, and the two still agree.
      eq(songRequests.kind, 'song'),
      // Nor is a song nobody has paid for yet (D207): the room reads what stands, and the guest's
      // own endpoint leaves out the same rows, so the places still agree.
      requestStands(),
    )
    const rows = await tx
      .select(QUEUE_COLUMNS)
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(waiting)
      // The one queue order (`queueOrder`), with the id breaking a tie exactly as the guest's own
      // read breaks it, so both surfaces count the same places.
      .orderBy(...queueOrder(), asc(songRequests.id))
      .limit(SONG_QUEUE_FILE_WAITING_MAX)
    const [total] = await tx.select({ rows: count() }).from(songRequests).where(waiting)

    const withDj = await tx
      .select(QUEUE_COLUMNS)
      .from(songAwaiting)
      .innerJoin(songRequests, eq(songRequests.id, songAwaiting.songRequestId))
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          eq(songAwaiting.venueId, venueId),
          eq(songAwaiting.serviceDate, night),
          isNull(songAwaiting.leftAt),
          eq(songRequests.status, 'with_dj'),
        ),
      )
      // Neutral, never the order the set filled in (row 1.7): the DJ picks what mixes.
      .orderBy(asc(songs.title), asc(songRequests.id))
      .limit(SONG_QUEUE_FILE_WITH_DJ_MAX)

    return songQueueFileOf({
      venueId,
      serviceDate: night,
      withDj,
      waiting: rows,
      waitingTotal: total?.rows ?? 0,
      showNames: settings.showNames !== false,
    })
  })
}

/**
 * The backend values of a venue the queue file must never hold (rule 3): the tenant id, every
 * asking guest's session hash (D165: the hash never leaves the backend), the music service's own
 * id of each song in the night (`songs.provider_ref`, a backend column) and every price row the
 * night's requests were taken at. A value the file also publishes as one of its own names (a song
 * titled like a price id would be) is dropped: it says nothing.
 */
export async function songQueueBackendValues(
  pool: DbPool,
  file: SongQueueFile,
  scope: { readonly tenantId: string; readonly venueId: string },
): Promise<Set<string>> {
  const backend = new Set<string>([scope.tenantId])
  const rows = await withTenant(pool, scope.tenantId, (tx) =>
    tx
      .select({
        sessionHash: songRequests.guestSessionHash,
        priceId: songRequests.priceId,
        providerRef: songs.providerRef,
        providerKind: songs.providerKind,
      })
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          eq(songRequests.venueId, scope.venueId),
          eq(songRequests.serviceDate, file.service_date),
        ),
      ),
  )
  for (const row of rows) {
    backend.add(row.sessionHash)
    if (row.priceId !== null) backend.add(row.priceId)
    if (row.providerRef !== null) backend.add(row.providerRef)
    if (row.providerKind !== null) backend.add(row.providerKind)
  }
  const shown = new Set<string>(
    [...file.with_dj, ...file.waiting].flatMap((entry) => [
      entry.title,
      entry.artist,
      ...(entry.name === null ? [] : [entry.name]),
    ]),
  )
  return new Set([...backend].filter((value) => !shown.has(value)))
}
