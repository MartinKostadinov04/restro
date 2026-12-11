// The read side of the DJ's screen (ticket #526; D164, D168, D169, D171): the night's requests as
// the booth reads them — the greetings waiting for his eyes, the awaiting-play set, the free-standing
// greetings and the queue behind the set — with the door and the night's arithmetic (waiting against
// played). Read-only on `withTenant`: nothing here writes, no POS and no payment provider is called
// (rule 7), and the actor's grants decide whether anything is read at all (`songs.queue`): a role
// without it is refused `permission_denied`, never shown an empty screen.
//
// Our own ids and public fields only (rule 3). A guest is a session hash and a chosen name at most
// (D165): the hash never leaves this file. The Log is not read here.
//
// **No order inside the set** (row 1.7): the set is returned sorted by title, which is a neutral
// order and not a priority; the order the set was filled in (`entered_no`) is never selected, so a
// screen cannot draw it by accident. The queue behind it *is* ordered, by place (`queueOrder`).

import {
  type DbPool,
  type ReadTx,
  songAwaiting,
  songNights,
  songRequests,
  songSettings,
  songSupports,
  songs,
  withTenant,
} from '@restro/db'
import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm'

import { type Opened, open, type Reader, type ReadInput } from '../night-read'
import type { Permission } from '../permissions'
import type { TonightRefusal } from '../read'
import { MARK_UNDO_MS, queueOrder } from './rows'

/** Why one of these reads was refused. */
export type SongReadRefusal = TonightRefusal

/** How many rows of the queue behind the set one read returns at most. */
export const MAX_QUEUE_ROWS = 100

/** What the DJ's screen needs of the actor, without reading a night. */
export interface SongAccess {
  readonly venue: Reader['venue']
  readonly permissions: readonly Permission[]
  /** A shared device's own account: a person's PIN names who writes (D122 §7). */
  readonly device: boolean
  /** The venue's current service day (D45). */
  readonly today: string
}

/** One request as the booth reads it. */
export interface SongQueueRequest {
  /**
   * What the DJ's taps name. The request's own `sq_` id on every list but one: on a greeting a
   * **backer** bought it is that backing's `sb_` id (D200, #1028), because that greeting is not the
   * request's and its own command takes no other id. `backingId` says which this is.
   */
  readonly id: string
  /**
   * The backing this item is a greeting of (`sb_`), or null where the greeting is the request's own
   * (the asker's). Two greetings may stand on one song — the asker's and a backer's — and the
   * states of the two are never read for each other (D200), so each item carries its own target.
   */
  readonly backingId: string | null
  /**
   * Whether the song is with the DJ now. The refusal the screen says depends on it, not on whether
   * the greeting is tied or free: a song in the DJ's set stays in it (every backer's greeting is
   * on one,
   * D200), while one still waiting stays in the queue.
   */
  readonly withDj: boolean
  /**
   * The words of the greetings backers bought on this song and the DJ has approved, oldest first
   * (D200): each is read out beside the asker's and so is listed beside it in the DJ's set. Empty
   * on
   * every other list and on every song nobody has backed with words.
   */
  readonly backingGreetings: readonly string[]
  readonly kind: 'song' | 'greeting'
  readonly title: string | null
  readonly artist: string | null
  /** How many distinct guests have asked for it (D166). */
  readonly supporters: number
  readonly isFree: boolean
  /** The name the guest chose to show, only while the venue shows names (D162); else null. */
  readonly guestName: string | null
  /** The greeting's words, which the DJ sees before they are read (D167's condition). */
  readonly greetingText: string | null
  readonly greetingState: 'waiting' | 'approved' | 'refused' | null
  readonly askedAt: Date
}

/** The DJ's screen for one night. */
export interface SongQueueRead {
  readonly access: SongAccess
  /** The venue runs song requests at all (`song_settings.requests_on`). */
  readonly requestsOn: boolean
  /** The DJ may open and close the door: the roles holding the ordering pause (D171). */
  readonly mayDoor: boolean
  /** Requests are being taken right now (D168). */
  readonly requestsOpen: boolean
  /** The automatic stop closed the door and nobody has opened it since. */
  readonly autoStopped: boolean
  /** How many requests sit with the DJ at once (D164). */
  readonly awaitingSetSize: number
  /**
   * The greetings waiting for the DJ's answer, oldest first. An asker's keeps its song out of the
   * set until they approve it (D167); a backer's gates nothing and stands on a song already in it
   * (D200), so the two are one list of greetings and not one list of requests.
   */
  readonly toAnswer: readonly SongQueueRequest[]
  /** The songs with the DJ now, with no order among them (row 1.7). */
  readonly set: readonly SongQueueRequest[]
  /** Free-standing greetings with the DJ, oldest first (D169). */
  readonly greetings: readonly SongQueueRequest[]
  /** The requests behind the set, in place order, at most `MAX_QUEUE_ROWS`. */
  readonly queue: readonly SongQueueRequest[]
  /** How many requests wait in all, however many of them `queue` lists: the door's meta line. */
  readonly waiting: number
  /** How many requests were marked played tonight. */
  readonly played: number
  /** How long a mark can be undone, so the screen's toast lasts as long (row 1.20). */
  readonly undoMs: number
}

/** Opens the DJ's screens: the actor must hold the song queue (D171). */
async function openSongs(
  tx: ReadTx,
  input: ReadInput,
): Promise<Opened | { readonly ok: false; readonly code: SongReadRefusal }> {
  const opened = await open(tx, input)
  if (!opened.ok) return opened
  if (!opened.reader.held.has('songs.queue')) return { ok: false, code: 'permission_denied' }
  return opened
}

const accessOf = (reader: Reader): SongAccess => ({
  venue: reader.venue,
  permissions: [...reader.held],
  device: reader.device,
  today: reader.today,
})

/** What the actor holds here, without reading a night: the page guard asks only this. */
export async function readSongAccess(
  pool: DbPool,
  input: ReadInput,
): Promise<
  | { readonly ok: true; readonly access: SongAccess }
  | { readonly ok: false; readonly code: SongReadRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await openSongs(tx, input)
    return opened.ok ? ({ ok: true, access: accessOf(opened.reader) } as const) : opened
  })
}

const REQUEST_COLUMNS = {
  id: songRequests.id,
  kind: songRequests.kind,
  title: songs.title,
  artist: songs.artist,
  supporters: songRequests.supporters,
  isFree: songRequests.isFree,
  guestName: songRequests.guestName,
  greetingText: songRequests.greetingText,
  greetingState: songRequests.greetingState,
  askedAt: songRequests.askedAt,
}

interface RequestRow {
  readonly id: string
  readonly kind: string
  readonly title: string | null
  readonly artist: string | null
  readonly supporters: number
  readonly isFree: boolean
  readonly guestName: string | null
  readonly greetingText: string | null
  readonly greetingState: string | null
  readonly askedAt: Date
}

/** One backing of a song whose own greeting the DJ has not answered yet (D200). */
interface BackingRow {
  readonly id: string
  readonly title: string | null
  readonly artist: string | null
  readonly supporters: number
  readonly isFree: boolean
  readonly guestName: string | null
  readonly greetingText: string | null
  readonly supportedAt: Date
}

/**
 * A backer's greeting as one item of the greetings to check: its own `sb_` id, the song's title so
 * it reads as a greeting with that song, its own words, and the name this guest chose where the
 * venue shows names (D171). `isFree` is this guest's own row's and not the request's, because every
 * money line reads the guest's own row (D199). The guest's session hash is not selected at all:
 * it is the whole of their identity (D165) and never leaves the backend (rule 3).
 */
function backingOf(row: BackingRow, showNames: boolean): SongQueueRequest {
  return {
    id: row.id,
    backingId: row.id,
    // Every backer's greeting stands on a song already in the DJ's set (D200), which is the whole
    // reason it gates nothing and the whole reason the DJ's refusal says the song stays in it.
    withDj: true,
    backingGreetings: [],
    kind: 'song',
    title: row.title,
    artist: row.artist,
    supporters: row.supporters,
    isFree: row.isFree,
    guestName: showNames ? row.guestName : null,
    greetingText: row.greetingText,
    greetingState: 'waiting',
    askedAt: row.supportedAt,
  }
}

function requestOf(
  row: RequestRow,
  showNames: boolean,
  over: { readonly withDj?: boolean; readonly backingGreetings?: readonly string[] } = {},
): SongQueueRequest {
  return {
    id: row.id,
    backingId: null,
    withDj: over.withDj ?? false,
    backingGreetings: over.backingGreetings ?? [],
    kind: row.kind === 'greeting' ? 'greeting' : 'song',
    title: row.title,
    artist: row.artist,
    supporters: row.supporters,
    isFree: row.isFree,
    guestName: showNames ? row.guestName : null,
    greetingText: row.greetingText,
    greetingState:
      row.greetingState === 'waiting' ||
      row.greetingState === 'approved' ||
      row.greetingState === 'refused'
        ? row.greetingState
        : null,
    askedAt: row.askedAt,
  }
}

/** The night's requests as the DJ's screen reads them. */
export async function readSongQueue(
  pool: DbPool,
  input: ReadInput,
): Promise<
  | { readonly ok: true; readonly queue: SongQueueRead }
  | { readonly ok: false; readonly code: SongReadRefusal }
> {
  return withTenant(pool, input.tenantId, async (tx) => {
    const opened = await openSongs(tx, input)
    if (!opened.ok) return opened
    const { reader } = opened
    const venueId = reader.venue.id
    const night = reader.today

    const [settings] = await tx
      .select({
        requestsOn: songSettings.requestsOn,
        awaitingSetSize: songSettings.awaitingSetSize,
        showGuestNames: songSettings.showGuestNames,
      })
      .from(songSettings)
      .where(eq(songSettings.venueId, venueId))
    const [door] = await tx
      .select({
        requestsOpen: songNights.requestsOpen,
        autoStoppedAt: songNights.autoStoppedAt,
      })
      .from(songNights)
      .where(and(eq(songNights.venueId, venueId), eq(songNights.serviceDate, night)))
    const showNames = settings?.showGuestNames ?? true

    const unsettled = and(
      eq(songRequests.venueId, venueId),
      eq(songRequests.serviceDate, night),
      isNull(songRequests.settledAt),
    )

    // A greeting nobody has answered stays out of the set (D167), so it is on its own list.
    const toAnswer = await tx
      .select(REQUEST_COLUMNS)
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          unsettled,
          eq(songRequests.status, 'waiting'),
          eq(songRequests.greetingState, 'waiting'),
        ),
      )
      .orderBy(asc(songRequests.askedAt))
      .limit(MAX_QUEUE_ROWS)

    const inSet = await tx
      .select(REQUEST_COLUMNS)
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
      // Neutral, never the order the set filled in: the DJ chooses (row 1.7).
      .orderBy(asc(songs.title), asc(songRequests.id))

    // The songs behind the set. A free-standing greeting is never one of them: it has its own list
    // (D169), and is no place in a queue.
    const behind = await tx
      .select(REQUEST_COLUMNS)
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          unsettled,
          eq(songRequests.status, 'waiting'),
          eq(songRequests.kind, 'song'),
          sql`${songRequests.greetingState} is distinct from 'waiting'`,
        ),
      )
      .orderBy(...queueOrder())
      .limit(MAX_QUEUE_ROWS)

    // The free-standing greetings he has approved and not yet read, oldest first (D169: one list,
    // a tray and not a ranked queue). They are not in the awaiting-play set and never enter it.
    const toRead = await tx
      .select(REQUEST_COLUMNS)
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          unsettled,
          eq(songRequests.status, 'waiting'),
          eq(songRequests.kind, 'greeting'),
          eq(songRequests.greetingState, 'approved'),
        ),
      )
      .orderBy(asc(songRequests.askedAt), asc(songRequests.id))
      .limit(MAX_QUEUE_ROWS)

    const [waitingRow] = await tx
      .select({ total: count() })
      .from(songRequests)
      .where(
        and(
          unsettled,
          eq(songRequests.kind, 'song'),
          inArray(songRequests.status, ['waiting', 'with_dj']),
        ),
      )
    const [playedRow] = await tx
      .select({ total: count() })
      .from(songRequests)
      .where(
        and(
          eq(songRequests.venueId, venueId),
          eq(songRequests.serviceDate, night),
          eq(songRequests.status, 'played'),
          eq(songRequests.kind, 'song'),
        ),
      )

    // The greetings backers bought (D200), on this night's songs that are not finished. Two reads
    // and not one with a limit over both: a greeting the DJ has yet to answer must never be crowded
    // off their screen by words they have already approved, so each kind gets its own
    // `MAX_QUEUE_ROWS`. The session hash is not selected at all: it never leaves the backend
    // (rule 3, D165).
    const backingsWhere = (state: 'waiting' | 'approved') =>
      and(
        eq(songSupports.venueId, venueId),
        eq(songRequests.serviceDate, night),
        isNull(songRequests.settledAt),
        isNull(songSupports.withdrawnAt),
        eq(songSupports.greetingState, state),
      )
    // Waiting for the DJ's eyes, and only while the song is still with them: a backer's words on
    // a song that has left their set were never read and never sold, so there is nothing left
    // to answer.
    const toAnswerBackings = await tx
      .select({
        id: songSupports.id,
        guestName: songSupports.guestName,
        isFree: songSupports.isFree,
        greetingText: songSupports.greetingText,
        supporters: songRequests.supporters,
        title: songs.title,
        artist: songs.artist,
        supportedAt: songSupports.supportedAt,
      })
      .from(songSupports)
      .innerJoin(songRequests, eq(songRequests.id, songSupports.songRequestId))
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(and(backingsWhere('waiting'), eq(songRequests.status, 'with_dj')))
      .orderBy(asc(songSupports.supportedAt), asc(songSupports.id))
      .limit(MAX_QUEUE_ROWS)

    // Approved words, by the song they are on: the set's cards list each beside the asker's own.
    const approved = await tx
      .select({
        songRequestId: songSupports.songRequestId,
        greetingText: songSupports.greetingText,
      })
      .from(songSupports)
      .innerJoin(songRequests, eq(songRequests.id, songSupports.songRequestId))
      .where(backingsWhere('approved'))
      .orderBy(asc(songSupports.supportedAt), asc(songSupports.id))
      .limit(MAX_QUEUE_ROWS)
    const approvedByRequest = new Map<string, string[]>()
    for (const row of approved) {
      if (row.greetingText === null) continue
      const words = approvedByRequest.get(row.songRequestId) ?? []
      words.push(row.greetingText)
      approvedByRequest.set(row.songRequestId, words)
    }

    const setRows = inSet.map((row) =>
      requestOf(row, showNames, {
        withDj: true,
        backingGreetings: approvedByRequest.get(row.id) ?? [],
      }),
    )
    // The two kinds of greeting to check, oldest first, each its own item with its own target: an
    // asker's named by the request, a backer's by their backing (D200).
    const toAnswerRows = [
      ...toAnswer.map((row) => requestOf(row, showNames)),
      ...toAnswerBackings.map((row) => backingOf(row, showNames)),
    ].sort((a, b) => a.askedAt.getTime() - b.askedAt.getTime() || a.id.localeCompare(b.id))
    return {
      ok: true,
      queue: {
        access: accessOf(reader),
        requestsOn: settings?.requestsOn ?? false,
        mayDoor: reader.held.has('ordering.pause'),
        requestsOpen: door?.requestsOpen ?? false,
        autoStopped: door?.requestsOpen !== true && door?.autoStoppedAt != null,
        awaitingSetSize: settings?.awaitingSetSize ?? 3,
        toAnswer: toAnswerRows,
        set: setRows,
        greetings: toRead.map((row) => requestOf(row, showNames)),
        queue: behind.map((row) => requestOf(row, showNames)),
        waiting: waitingRow?.total ?? 0,
        played: playedRow?.total ?? 0,
        undoMs: MARK_UNDO_MS,
      },
    } as const
  })
}
