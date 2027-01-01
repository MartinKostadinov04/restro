'use server'

// The actions of the DJ's screen that the browser calls (#526): the night read again, which keeps
// the screen current without moving anything under their thumb, and its writes. Each one is made by
// the wrapper (`server/action`): it checks the input with Zod, finds who is asking and that the
// venue is theirs and has song requests on (D155), and asks for the action's permission first. The
// service side checks the same permissions again (D212).
import { idSchema } from '@restro/core'
import { z } from 'zod'

import { action, type Refusal } from '../action'
import { venuePersonOf } from '../venue-viewer'
import { type DjView, loadDjView } from './load'
import { invalidSongWrite, performSongWrite, type SongWriteResult } from './write'

const venueId = idSchema('vn')
const requestId = idSchema('sq')

const OnRequest = z.strictObject({ venueId, songRequestId: requestId })
const NotPlayed = OnRequest.extend({
  reason: z.enum(['not_my_set', 'played_recently', 'not_for_tonight', 'not_in_library']),
})
const OnVenue = z.strictObject({ venueId })
const Door = OnVenue.extend({ open: z.boolean() })

/** What the read answers. */
export type DjAnswer = { readonly ok: true; readonly view: DjView } | { readonly ok: false }

/** Tonight's requests, read again. */
export const songQueueAction = action(
  {
    permission: 'songs.see',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: (): DjAnswer => ({ ok: false }),
    event: 'song_queue_failed',
  },
  async ({ input, person, actor }): Promise<DjAnswer> => {
    const read = await loadDjView({
      tenantId: person.organization.id,
      venueId: input.venueId,
      actor,
      facts: venuePersonOf(person).facts,
    })
    return read.ok ? read : { ok: false }
  },
)

/** The event a broken write is logged under. */
const WRITE_FAILED = 'song_write_failed'

/** What a mark answers when it may not run. */
function refused(why: readonly Refusal[]): SongWriteResult {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return invalidSongWrite()
  // A module that is off has no screen and takes no write (D155), whatever the saved link says.
  if (why.includes('venue_missing') || why.includes('module_off')) {
    return { ok: false, error: 'venue_missing' }
  }
  if (why.includes('actor_unknown')) return { ok: false, error: 'actor_unknown' }
  return { ok: false, error: 'permission_denied' }
}

/** Marks a request played: one tap, from the set or from anywhere in the queue. */
export const markPlayedAction = action(
  {
    permission: 'songs.play',
    // A greeting has its own permission; which one the row needs is asked by the command.
    alternative: 'songs.greeting',
    input: OnRequest,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  ({ input: { venueId: venue, songRequestId } }) =>
    performSongWrite(venue, { type: 'songs.mark_played', songRequestId }),
)

/** Marks a request not played, with one reason of the short list. */
export const markNotPlayedAction = action(
  {
    permission: 'songs.refuse',
    // A greeting has its own permission; which one the row needs is asked by the command.
    alternative: 'songs.greeting',
    input: NotPlayed,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  ({ input: { venueId: venue, songRequestId, reason } }) =>
    performSongWrite(venue, { type: 'songs.mark_not_played', songRequestId, reason }),
)

/** Undoes a play-mark inside its sixty seconds. */
export const undoMarkAction = action(
  {
    permission: 'songs.play',
    // A greeting has its own permission; which one the row needs is asked by the command.
    alternative: 'songs.greeting',
    input: OnRequest,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  ({ input: { venueId: venue, songRequestId } }) =>
    performSongWrite(venue, { type: 'songs.undo_mark', songRequestId }),
)

/** Opens or closes the door to new requests. */
export const setDoorAction = action(
  {
    permission: 'songs.door',
    input: Door,
    venue: (input) => input.venueId,
    pinPerson: true,
    refused,
    event: WRITE_FAILED,
  },
  ({ input: { venueId: venue, open } }) =>
    performSongWrite(venue, { type: open ? 'songs.open_door' : 'songs.close_door' }),
)
