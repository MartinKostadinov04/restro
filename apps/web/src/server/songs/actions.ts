'use server'

// The actions of the DJ's screen that the browser calls (#526): the night read again, which keeps
// the screen current without moving anything under his thumb, and its writes. Each one checks its
// input with Zod, finds who is asking (`requireTenant`: the tenant is the person's organisation,
// never the request's) and that the venue is theirs and has song requests on (D155), then reads or
// writes as that signed-in account. The marks are made by the wrapper (`server/action`), which does
// all of that and checks their permission first. The service side checks the right again:
// `songs.queue` to read and to mark, both `ordering.pause` and that for the door (D171).
import { idSchema, readModules } from '@restro/core'
import { z } from 'zod'

import { action, type Refusal } from '../action'
import { logError } from '../log'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { venuePersonOf } from '../venue-viewer'
import { getVenue } from '../venues'
import { type DjView, loadDjView } from './load'
import { invalidSongWrite, performSongWrite, type SongCommand, type SongWriteResult } from './write'

const venueId = idSchema('vn')
const requestId = idSchema('sq')

const OnRequest = z.strictObject({ venueId, songRequestId: requestId })
const NotPlayed = OnRequest.extend({
  reason: z.enum(['not_my_set', 'played_recently', 'not_for_tonight', 'not_in_library']),
})
const OnVenue = z.strictObject({ venueId })

/** What the read answers. */
export type DjAnswer = { readonly ok: true; readonly view: DjView } | { readonly ok: false }

/** Tonight's requests, read again. */
export async function songQueueAction(input: unknown): Promise<DjAnswer> {
  const parsed = OnVenue.safeParse(input)
  if (!parsed.success) return { ok: false }
  try {
    const tenant = await requireTenant()
    const { organization } = tenant
    const person = venuePersonOf(tenant)
    const venue = await getVenue(organization.id, parsed.data.venueId)
    if (!venue || !readModules(venue.settings).song_requests) return { ok: false }
    const read = await loadDjView({
      tenantId: organization.id,
      venueId: venue.id,
      actor: await signedInActor(person),
      facts: person.facts,
    })
    return read.ok ? read : { ok: false }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('song_queue_failed', error)
    return { ok: false }
  }
}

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

/** Runs one write, for a venue that has song requests on. */
async function write(venue: string, command: SongCommand): Promise<SongWriteResult> {
  try {
    const { organization } = await requireTenant()
    const found = await getVenue(organization.id, venue)
    // A module that is off has no screen and takes no write (D155), whatever the saved link says.
    if (!found || !readModules(found.settings).song_requests) {
      return { ok: false, error: 'venue_missing' }
    }
  } catch (error) {
    if (error instanceof Error && 'digest' in error) throw error
    logError(WRITE_FAILED, error)
    return { ok: false, error: 'failed' }
  }
  return performSongWrite(venue, command)
}

/** Marks a request played: one tap, from the set or from anywhere in the queue. */
export const markPlayedAction = action(
  {
    permission: 'songs.play',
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
export async function setDoorAction(input: unknown): Promise<SongWriteResult> {
  const parsed = OnVenue.extend({ open: z.boolean() }).safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: parsed.data.open ? 'songs.open_door' : 'songs.close_door',
  })
}
