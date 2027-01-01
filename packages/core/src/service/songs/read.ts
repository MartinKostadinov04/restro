// The read side of the DJ's screen (ticket #526; D164, D168, D169, D171): the night's requests as
// the booth reads them — the greetings ordered tonight, the awaiting-play set and the queue behind
// the set — with the door and the night's arithmetic (waiting against played). Read-only on `withTenant`: nothing here writes, no POS and no payment provider is called
// (rule 7), and the actor's grants decide whether anything is read at all (`songs.see`, which each of
// the night's other permissions needs): a role without it is refused `permission_denied`, never shown an empty screen.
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
  songs,
  venues,
  withTenant,
} from '@restro/db'
import { and, asc, count, eq, inArray, isNull, or } from 'drizzle-orm'
import type { VenueKey } from '../../access'
import { type Opened, open, type Reader, type ReadInput } from '../night-read'
import { type CardsStopped, hasPaymentAccount, readPayingNow } from '../paying-problem'
import { type PaymentLook, readSongLooks } from '../payment-look'
import type { Permission } from '../permissions'
import type { TonightRefusal } from '../read'
import { MARK_UNDO_MS, queueOrder, requestStands } from './rows'

/** Why one of these reads was refused. */
export type SongReadRefusal = TonightRefusal

/** How many rows of the queue behind the set one read returns at most. */
export const MAX_QUEUE_ROWS = 100

/** What the DJ's screen needs of the actor, without reading a night. */
export interface SongAccess {
  readonly venue: Reader['venue']
  readonly permissions: readonly Permission[]
  /** What they hold of the song requests' permissions (D212): what the screen offers. */
  readonly keys: readonly VenueKey[]
  /** A shared device's own account: a person's PIN names who writes (D122 §7). */
  readonly device: boolean
  /** The venue's current service day (D45). */
  readonly today: string
}

/** One request as the booth reads it. */
export interface SongQueueRequest {
  /** What the DJ's taps name: the request's own `sq_` id, a greeting's as much as a song's. */
  readonly id: string
  /** Whether the song is with the DJ now, which is what the screen's refusals turn on. */
  readonly withDj: boolean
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
  /**
   * The song this greeting asks to be read with (D203), where the guest named one this venue still
   * holds: what the DJ needs to see to read the words with it. Null on a greeting ordered on its
   * own and on every song. **A request and not a promise**: nothing holds the song back for it, so
   * the DJ may read the greeting whenever they like, and the song is marked on its own card.
   */
  readonly attachedTo: {
    readonly songRequestId: string
    readonly title: string | null
    readonly artist: string | null
  } | null
  readonly askedAt: Date
  /** What needs a look about its card payment (#1290); empty where nothing does. */
  readonly paymentLooks: readonly PaymentLook[]
}

/** The DJ's screen for one night. */
export interface SongQueueRead {
  readonly access: SongAccess
  /** The venue runs song requests at all (`song_settings.requests_on`). */
  readonly requestsOn: boolean
  /** The DJ may open and close the door: the ordering pause, beside the queue read here (D171). */
  readonly mayDoor: boolean
  /** Requests are being taken right now (D168). */
  readonly requestsOpen: boolean
  /** The automatic stop closed the door and nobody has opened it since. */
  readonly autoStopped: boolean
  /** How many requests sit with the DJ at once (D164). */
  readonly awaitingSetSize: number
  /** The songs with the DJ now, with no order among them (row 1.7). */
  readonly set: readonly SongQueueRequest[]
  /**
   * The greetings waiting for the DJ, oldest first (D203): a tray and not a ranked queue, and the
   * DJ's two taps on one are the same two as on a song — said, which takes its money, or won't
   * read, which lets the money go. They are not in the awaiting-play set and never enter it.
   */
  readonly greetings: readonly SongQueueRequest[]
  /** The requests behind the set, in place order, at most `MAX_QUEUE_ROWS`. */
  readonly queue: readonly SongQueueRequest[]
  /** How many requests wait in all, however many of them `queue` lists: the door's meta line. */
  readonly waiting: number
  /** How many requests were marked played tonight. */
  readonly played: number
  /** How long a mark can be undone, so the screen's toast lasts as long (row 1.20). */
  readonly undoMs: number
  /** Card payments are stopped at the venue now (#1290); null while they flow. */
  readonly cardsStopped: CardsStopped | null
}

/** What the DJ's screen does. Each needs `songs.see`, which opens it; the settings' permissions don't. */
const QUEUE_KEYS: readonly VenueKey[] = [
  'songs.see',
  'songs.play',
  'songs.refuse',
  'songs.greeting',
  'songs.door',
  'songs.waiting_size',
]
const SONG_KEYS: readonly VenueKey[] = [...QUEUE_KEYS, 'songs.settings', 'songs.prices']

/** Opens the DJ's screens: the actor must hold `songs.see` (D212). */
async function openSongs(
  tx: ReadTx,
  input: ReadInput,
): Promise<Opened | { readonly ok: false; readonly code: SongReadRefusal }> {
  const opened = await open(tx, input)
  if (!opened.ok) return opened
  // Each of the night's other permissions needs `songs.see`, and the screen reads again with it.
  if (!opened.reader.may('songs.see')) return { ok: false, code: 'permission_denied' }
  return opened
}

const accessOf = (reader: Reader): SongAccess => ({
  venue: reader.venue,
  permissions: [...reader.held],
  keys: SONG_KEYS.filter((key) => reader.may(key)),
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
  attachedToId: songRequests.attachedToId,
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
  readonly attachedToId: string | null
  readonly askedAt: Date
}

function requestOf(
  row: RequestRow,
  showNames: boolean,
  over: {
    readonly withDj?: boolean
    readonly attachedTo?: SongQueueRequest['attachedTo']
    readonly looks?: ReadonlyMap<string, readonly PaymentLook[]>
  } = {},
): SongQueueRequest {
  return {
    id: row.id,
    withDj: over.withDj ?? false,
    kind: row.kind === 'greeting' ? 'greeting' : 'song',
    title: row.title,
    artist: row.artist,
    supporters: row.supporters,
    isFree: row.isFree,
    guestName: showNames ? row.guestName : null,
    greetingText: row.greetingText,
    attachedTo: over.attachedTo ?? null,
    askedAt: row.askedAt,
    paymentLooks: over.looks?.get(row.id) ?? [],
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
        takesCards: hasPaymentAccount(venueId),
      })
      // From the venue: one whose song settings were never saved may still take cards.
      .from(venues)
      .leftJoin(songSettings, eq(songSettings.venueId, venues.id))
      .where(eq(venues.id, venueId))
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

    // The songs behind the set. A greeting is never one of them: it has its own list (D203), and
    // no place in a queue. Neither is a song nobody stands behind yet (D207): the DJ reads a paid
    // request from the moment a guest's card is confirmed.
    const behind = await tx
      .select(REQUEST_COLUMNS)
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          unsettled,
          eq(songRequests.status, 'waiting'),
          eq(songRequests.kind, 'song'),
          requestStands(),
        ),
      )
      .orderBy(...queueOrder())
      .limit(MAX_QUEUE_ROWS)

    // The greetings waiting for the DJ, oldest first (D203): their own tray. There is no answer
    // before the DJ's mark, the mark being the answer, so this is every unsettled greeting of the
    // night that stands: a free one from the moment it is ordered, a paid one from the moment the
    // guest's card is confirmed (D207).
    const toRead = await tx
      .select(REQUEST_COLUMNS)
      .from(songRequests)
      .leftJoin(songs, eq(songs.id, songRequests.songId))
      .where(
        and(
          unsettled,
          eq(songRequests.status, 'waiting'),
          eq(songRequests.kind, 'greeting'),
          requestStands(),
        ),
      )
      .orderBy(asc(songRequests.askedAt), asc(songRequests.id))
      .limit(MAX_QUEUE_ROWS)

    // The songs those greetings ask to be read with (D203), by the greeting's own attachment. A
    // second read and not a join, because the attachment points at another row of this same table.
    const attachedIds = [...new Set(toRead.flatMap((row) => row.attachedToId ?? []))]
    const attachedRows =
      attachedIds.length === 0
        ? []
        : await tx
            .select({
              songRequestId: songRequests.id,
              title: songs.title,
              artist: songs.artist,
            })
            .from(songRequests)
            .leftJoin(songs, eq(songs.id, songRequests.songId))
            .where(and(eq(songRequests.venueId, venueId), inArray(songRequests.id, attachedIds)))
    const attachedById = new Map(attachedRows.map((row) => [row.songRequestId, row]))

    // Every song the DJ is shown, and no other: a waiting one that stands, and each one they already
    // have, whatever its money has done since (D166, D207).
    const [waitingRow] = await tx
      .select({ total: count() })
      .from(songRequests)
      .where(
        and(
          unsettled,
          eq(songRequests.kind, 'song'),
          or(
            eq(songRequests.status, 'with_dj'),
            and(eq(songRequests.status, 'waiting'), requestStands()),
          ),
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

    // Read only where the venue has a payment account: one statement for the flag, and one for all the
    // requests listed.
    const cards = settings?.takesCards === true ? await readPayingNow(tx, venueId) : null
    const looks =
      cards === null
        ? new Map<string, readonly PaymentLook[]>()
        : await readSongLooks(
            tx,
            venueId,
            [...inSet, ...toRead, ...behind].map((row) => row.id),
          )

    return {
      ok: true,
      queue: {
        access: accessOf(reader),
        requestsOn: settings?.requestsOn ?? false,
        mayDoor: reader.may('songs.door'),
        requestsOpen: door?.requestsOpen ?? false,
        autoStopped: door?.requestsOpen !== true && door?.autoStoppedAt != null,
        awaitingSetSize: settings?.awaitingSetSize ?? 3,
        set: inSet.map((row) => requestOf(row, showNames, { withDj: true, looks })),
        greetings: toRead.map((row) =>
          requestOf(row, showNames, {
            attachedTo: attachedById.get(row.attachedToId ?? '') ?? null,
            looks,
          }),
        ),
        queue: behind.map((row) => requestOf(row, showNames, { looks })),
        waiting: waitingRow?.total ?? 0,
        played: playedRow?.total ?? 0,
        undoMs: MARK_UNDO_MS,
        cardsStopped: cards?.cardsStopped ?? null,
      },
    } as const
  })
}
