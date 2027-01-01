// The read of the DJ's screen (#526), as the signed-in actor, shaped for the screen. Reads only:
// the service read side refuses a role with no song permission, and no POS and no payment provider is
// called (rule 7). Our ids and public fields only (rule 3): a guest is never more than the name he
// chose to show.
import {
  type ActorFacts,
  readSongQueue,
  type ServiceActor,
  type SongQueueRead,
} from '@restro/core/service'

import { getPool } from '../db'
import { type LookView, looksView, type PayingFlagView, payingFlagOf } from '../paying-flag'
import { tillLabelOfVenue } from '../tables/service'

/** One request on the DJ's screen. */
export interface DjRequest {
  /** What a tap on this item names: the request's own `sq_` id, a greeting's as much as a song's. */
  readonly id: string
  /** Whether the song is with the DJ: which refusal the toast says turns on it, not on tied/free. */
  readonly withDj: boolean
  /** A song or a greeting, each its own order with its own two taps (D203). */
  readonly kind: 'song' | 'greeting'
  readonly title: string | null
  readonly artist: string | null
  readonly supporters: number
  readonly isFree: boolean
  readonly guestName: string | null
  /** The greeting's words: the DJ sees them before they are read (D167's condition). */
  readonly greetingText: string | null
  /**
   * The song this greeting asks to be read with (D203), where the guest named one. A request to
   * the DJ and nothing more: it holds no song back and carries no money rule of its own.
   */
  readonly attachedTo: {
    readonly songRequestId: string
    readonly title: string | null
    readonly artist: string | null
  } | null
  /** What its card payment needs a look for (#1290); empty for none. */
  readonly looks?: readonly LookView[]
}

/** The DJ's screen, as the client draws it. */
export interface DjView {
  /** The venue runs song requests at all; where it does not, the door cannot be opened. */
  readonly requestsOn: boolean
  /**
   * Whether this person may change that switch: they hold `songs.settings` and are on their own
   * sign-in (a shared device opens no settings). It only decides what is shown; the settings page
   * and its command check for themselves.
   */
  readonly mayChangeSetting: boolean
  /** `songs.door`: without it the door is only read. */
  readonly mayDoor: boolean
  /** `songs.play`: mark a song played. */
  readonly mayPlay: boolean
  /** `songs.refuse`: a song "didn't play". */
  readonly mayRefuse: boolean
  /** `songs.greeting`: both taps on a greeting. */
  readonly mayGreet: boolean
  readonly requestsOpen: boolean
  readonly autoStopped: boolean
  readonly awaitingSetSize: number
  /** The songs with them now, in no order (row 1.7). */
  readonly set: readonly DjRequest[]
  /** The greetings waiting for them, oldest first: a tray and not a ranked queue (D203). */
  readonly greetings: readonly DjRequest[]
  /** The requests behind the set, in place order. */
  readonly queue: readonly DjRequest[]
  readonly waiting: number
  readonly played: number
  /** How long a mark can be undone, in ms. */
  readonly undoMs: number
  /** Card payments are stopped (#1290): the flag at the top of the screen; absent for none. */
  readonly flag?: PayingFlagView
}

const requestOf = (request: SongQueueRead['set'][number]): DjRequest => ({
  id: request.id,
  withDj: request.withDj,
  kind: request.kind,
  title: request.title,
  artist: request.artist,
  supporters: request.supporters,
  isFree: request.isFree,
  guestName: request.guestName,
  greetingText: request.greetingText,
  attachedTo: request.attachedTo,
  ...(request.paymentLooks.length === 0 ? {} : { looks: looksView(request.paymentLooks) }),
})

/** The shape the screen draws, from the service read; `source` is the till's name for the flag. */
export function djViewOf(read: SongQueueRead, source: string | null = null): DjView {
  return {
    ...(read.cardsStopped === null
      ? {}
      : {
          flag: payingFlagOf(read.cardsStopped, {
            source,
            canReconnect:
              !read.access.device && read.access.permissions.includes('settings.connect_payments'),
          }),
        }),
    requestsOn: read.requestsOn,
    mayChangeSetting: !read.access.device && read.access.keys.includes('songs.settings'),
    mayDoor: read.mayDoor,
    mayPlay: read.access.keys.includes('songs.play'),
    mayRefuse: read.access.keys.includes('songs.refuse'),
    mayGreet: read.access.keys.includes('songs.greeting'),
    requestsOpen: read.requestsOpen,
    autoStopped: read.autoStopped,
    awaitingSetSize: read.awaitingSetSize,
    set: read.set.map(requestOf),
    greetings: read.greetings.map(requestOf),
    queue: read.queue.map(requestOf),
    waiting: read.waiting,
    played: read.played,
    undoMs: read.undoMs,
  }
}

/** Who is asking, for which venue. */
export interface SongScope {
  readonly tenantId: string
  readonly venueId: string
  readonly actor: ServiceActor
  /** What this request read of the sign-in, so the read need not ask again. */
  readonly facts?: ActorFacts | undefined
}

/** Tonight's requests for the DJ, or why they cannot be shown. */
export async function loadDjView(
  scope: SongScope,
): Promise<
  { readonly ok: true; readonly view: DjView } | { readonly ok: false; readonly code: string }
> {
  const read = await readSongQueue(getPool(), scope)
  if (!read.ok) return read
  // The till's name is one small read, made only while card payments are stopped.
  const source =
    read.queue.cardsStopped === null
      ? null
      : await tillLabelOfVenue(getPool(), scope.tenantId, scope.venueId)
  return { ok: true, view: djViewOf(read.queue, source) }
}
