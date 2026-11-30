// The read of the DJ's screen (#526), as the signed-in actor, shaped for the screen. Reads only:
// the service read side refuses a role without `songs.queue`, and no POS and no payment provider is
// called (rule 7). Our ids and public fields only (rule 3): a guest is never more than the name he
// chose to show.
import { readSongQueue, type ServiceActor, type SongQueueRead } from '@restro/core/service'

import { getPool } from '../db'

/** One request on the DJ's screen. */
export interface DjRequest {
  readonly id: string
  readonly title: string | null
  readonly artist: string | null
  readonly supporters: number
  readonly isFree: boolean
  readonly guestName: string | null
  /** The greeting's words: the DJ sees them before they are read (D167's condition). */
  readonly greetingText: string | null
}

/** The DJ's screen, as the client draws it. */
export interface DjView {
  /** The venue runs song requests at all; where it does not, the door cannot be opened. */
  readonly requestsOn: boolean
  /** The roles holding the ordering pause may work the door (D171); others only read it. */
  readonly mayDoor: boolean
  readonly requestsOpen: boolean
  readonly autoStopped: boolean
  readonly awaitingSetSize: number
  /** Greetings waiting for his answer; their songs are not in the set until he approves. */
  readonly toAnswer: readonly DjRequest[]
  /** The songs with him now, in no order (row 1.7). */
  readonly set: readonly DjRequest[]
  /** Free-standing greetings with him, oldest first (D169). */
  readonly greetings: readonly DjRequest[]
  /** The requests behind the set, in place order. */
  readonly queue: readonly DjRequest[]
  readonly waiting: number
  readonly played: number
  /** How long a mark can be undone, in ms. */
  readonly undoMs: number
}

const requestOf = (request: SongQueueRead['set'][number]): DjRequest => ({
  id: request.id,
  title: request.title,
  artist: request.artist,
  supporters: request.supporters,
  isFree: request.isFree,
  guestName: request.guestName,
  greetingText: request.greetingText,
})

/** The shape the screen draws, from the service read. */
export function djViewOf(read: SongQueueRead): DjView {
  return {
    requestsOn: read.requestsOn,
    mayDoor: read.mayDoor,
    requestsOpen: read.requestsOpen,
    autoStopped: read.autoStopped,
    awaitingSetSize: read.awaitingSetSize,
    toAnswer: read.toAnswer.map(requestOf),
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
}

/** Tonight's requests for the DJ, or why they cannot be shown. */
export async function loadDjView(
  scope: SongScope,
): Promise<
  { readonly ok: true; readonly view: DjView } | { readonly ok: false; readonly code: string }
> {
  const read = await readSongQueue(getPool(), scope)
  return read.ok ? { ok: true, view: djViewOf(read.queue) } : read
}
