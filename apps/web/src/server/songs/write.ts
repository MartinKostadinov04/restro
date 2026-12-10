// The writes of the DJ's screen (#526), server side: the play-marks and their undo, the one-tap
// refusals, a greeting's answer and the door to new requests. Every one is the service write path's
// (`applyService`, rule 1), which checks the permission inside its own transaction (`songs.queue`;
// `ordering.pause` for the door, D171) and appends the Log entry; this file only says who is asking
// and shapes the answer. No POS and no payment provider is called here (rule 7): a play-mark owes the
// worker a payment step, queued in the command's own transaction (the outbox, #592), and the worker
// takes it once the sixty seconds of the undo have run.
//
// Who acts: the signed-in account, or on a shared device (the booth's own) the person it remembers.
// The DJ's taps are `quickOnSharedDevice`, so no PIN is asked for any of them (D141's own test, read
// in `core/service/songs/commands.ts`); the Log names the booth's account.
import { newId } from '@restro/core'
import {
  applyService,
  type RefusalCode,
  type ServiceActor,
  type ServiceResult,
} from '@restro/core/service'

import { getPool } from '../db'
import { enqueuePaymentStepsIn } from '../jobs'
import { logError } from '../log'
import { requireTenant } from '../session'
import { ownActor, personAtSharedDevice } from '../staff/service'
import { getVenue } from '../venues'
import { queueSongQueueFileIn } from './queue-file'

/** Why a DJ may refuse a song: D167's short list (`SONG_DJ_REASONS`). */
export type DjReason = 'not_my_set' | 'played_recently' | 'not_for_tonight' | 'not_in_library'

/** A command the DJ's screen sends; the venue is the scope's. */
export type SongCommand =
  | { readonly type: 'songs.mark_played'; readonly songRequestId: string }
  | {
      readonly type: 'songs.mark_not_played'
      readonly songRequestId: string
      readonly reason: DjReason
    }
  | { readonly type: 'songs.undo_mark'; readonly songRequestId: string }
  | { readonly type: 'songs.approve_greeting'; readonly songRequestId: string }
  | { readonly type: 'songs.refuse_greeting'; readonly songRequestId: string }
  // A greeting a backer bought (D200, #1028): its own commands, named by the backing's `sb_` id.
  | { readonly type: 'songs.approve_backing_greeting'; readonly songBackingId: string }
  | { readonly type: 'songs.refuse_backing_greeting'; readonly songBackingId: string }
  | { readonly type: 'songs.open_door' }
  | { readonly type: 'songs.close_door' }

/** What a write of the DJ's screen answers. */
export type SongWriteResult =
  | {
      readonly ok: true
      readonly details: Extract<ServiceResult, { status: 'accepted' }>['details']
      /** The person a shared device remembers, for the toast ("· {who}"). */
      readonly who?: string
    }
  | {
      readonly ok: false
      /** The service path's refusal code, `invalid`, `venue_missing` or `failed`. */
      readonly error: RefusalCode | 'invalid' | 'failed' | (string & {})
    }

const INVALID: SongWriteResult = { ok: false, error: 'invalid' }
const NOT_FOUND: SongWriteResult = { ok: false, error: 'venue_missing' }

/** The invalid answer, so an action's Zod failure reads the same everywhere. */
export const invalidSongWrite = (): SongWriteResult => INVALID

/**
 * Runs one command of the DJ's screen for a venue of the signed-in person's organisation. The
 * tenant is the person's organisation, never the request's, and another tenant's venue comes back
 * as `venue_missing` (row-level security).
 */
export async function performSongWrite(
  venueId: string,
  command: SongCommand,
): Promise<SongWriteResult> {
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    const venue = await getVenue(organization.id, venueId)
    if (!venue) return NOT_FOUND
    let actor: ServiceActor = await ownActor(user, sessionId)
    let named: string | null = null
    const person = await personAtSharedDevice({
      tenantId: organization.id,
      venueId: venue.id,
      sessionId,
    })
    if (person !== null) {
      actor = { kind: 'staff', staffMemberId: person.staffMemberId, sessionId }
      named = person.name
    }
    const { result } = await applyService(
      getPool(),
      command,
      {
        tenantId: organization.id,
        venueId: venue.id,
        origin: 'staff',
        actor,
        jobId: newId('jb'),
        ...(signedInAt === undefined ? {} : { signedInAt }),
      },
      {
        // A play-mark, a refusal and a refused greeting owe the worker a payment step (capture
        // after the undo window, or release); it rides in the command's own transaction. So does
        // the room's song queue file, which every one of these commands moves (#525).
        queueJobs: async (_accepted, queue, owed) => {
          await enqueuePaymentStepsIn(queue, owed)
          await queueSongQueueFileIn(queue, { tenantId: organization.id, venueId: venue.id })
        },
      },
    )
    if (result.status === 'accepted') {
      return named === null
        ? { ok: true, details: result.details }
        : { ok: true, details: result.details, who: named }
    }
    return { ok: false, error: result.code }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('song_write_failed', error)
    return { ok: false, error: 'failed' }
  }
}
