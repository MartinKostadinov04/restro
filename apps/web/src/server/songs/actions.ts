'use server'

// The actions of the DJ's screen that the browser calls (#526): the night read again, which keeps
// the screen current without moving anything under his thumb, and its writes. Each one checks its
// input with Zod, finds who is asking (`requireTenant`: the tenant is the person's organisation,
// never the request's) and that the venue is theirs and has song requests on (D155), then reads or
// writes as that signed-in account. The service side checks the right again: `songs.queue` to read
// and to mark, `ordering.pause` for the door (D171).
import { idSchema, readModules } from '@restro/core'
import { z } from 'zod'

import { logError } from '../log'
import { requireTenant } from '../session'
import { getVenue } from '../venues'
import { type DjView, loadDjView } from './load'
import { invalidSongWrite, performSongWrite, type SongCommand, type SongWriteResult } from './write'

const venueId = idSchema('vn')
const requestId = idSchema('sq')
const backingId = idSchema('sb')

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
    const { organization, user, sessionId } = await requireTenant()
    const venue = await getVenue(organization.id, parsed.data.venueId)
    if (!venue || !readModules(venue.settings).song_requests) return { ok: false }
    const read = await loadDjView({
      tenantId: organization.id,
      venueId: venue.id,
      actor: { kind: 'user', userId: user.id, sessionId },
    })
    return read.ok ? read : { ok: false }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('song_queue_failed', error)
    return { ok: false }
  }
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
    logError('song_write_failed', error)
    return { ok: false, error: 'failed' }
  }
  return performSongWrite(venue, command)
}

/** Marks a request played: one tap, from the set or from anywhere in the queue. */
export async function markPlayedAction(input: unknown): Promise<SongWriteResult> {
  const parsed = OnRequest.safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: 'songs.mark_played',
    songRequestId: parsed.data.songRequestId,
  })
}

/** Marks a request not played, with one reason of the short list. */
export async function markNotPlayedAction(input: unknown): Promise<SongWriteResult> {
  const parsed = NotPlayed.safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: 'songs.mark_not_played',
    songRequestId: parsed.data.songRequestId,
    reason: parsed.data.reason,
  })
}

/** Undoes a play-mark inside its sixty seconds. */
export async function undoMarkAction(input: unknown): Promise<SongWriteResult> {
  const parsed = OnRequest.safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: 'songs.undo_mark',
    songRequestId: parsed.data.songRequestId,
  })
}

/** Approves or refuses a greeting's words; a refusal keeps the song. */
export async function answerGreetingAction(input: unknown): Promise<SongWriteResult> {
  const parsed = OnRequest.extend({ approve: z.boolean() }).safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: parsed.data.approve ? 'songs.approve_greeting' : 'songs.refuse_greeting',
    songRequestId: parsed.data.songRequestId,
  })
}

/**
 * Approves or refuses a greeting a backer bought (D200, #1028). Its own action, taking the
 * backing's own `sb_` id and no other: the request's greeting and a backer's are never read for
 * each other (D200), and an action that took either id is how that would start.
 */
export async function answerBackingGreetingAction(input: unknown): Promise<SongWriteResult> {
  const parsed = z
    .strictObject({ venueId, songBackingId: backingId, approve: z.boolean() })
    .safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: parsed.data.approve ? 'songs.approve_backing_greeting' : 'songs.refuse_backing_greeting',
    songBackingId: parsed.data.songBackingId,
  })
}

/** Opens or closes the door to new requests. */
export async function setDoorAction(input: unknown): Promise<SongWriteResult> {
  const parsed = OnVenue.extend({ open: z.boolean() }).safeParse(input)
  if (!parsed.success) return invalidSongWrite()
  return write(parsed.data.venueId, {
    type: parsed.data.open ? 'songs.open_door' : 'songs.close_door',
  })
}
