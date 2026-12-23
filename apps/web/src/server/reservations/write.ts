// The writes of Venue › Reservations (#327: blocking a spot and lifting a block; #328: taking,
// changing, calling off, taking out, bringing back and copying a booking, and a no-show; #329: the
// door — an arrival, a walk-in, the guest count, undoing an arrival and freeing a table), server
// side.
// Every write is the service write path's (`applyService`, rule 1), which checks the permission
// inside its own transaction (`reservations.block`) and appends the Log entry; this file only says
// who is asking and shapes the answer. No POS is called: a reservation is Restro's own data (D134).
//
// Who acts (D141, ticket #324): the signed-in account, or — on a shared device — the person whose
// PIN came with the action, or with no PIN the person whose own short session is still on the
// device. Blocking is not quick work on a shared device, so the PIN falls on it: a screen that
// cannot name a person is answered `pin_required` and asks for one, rather than telling a hostess
// at the tablet that she may not.
//
// `via` is left to the engine's own default for a staff command, because the Log's `via` list has
// no value for the reservations screens yet (the report's open question).
import { JOB_NAMES, newId } from '@restro/core'
import {
  applyService,
  guestEmailJobOf,
  type QueueExecutor,
  type RefusalCode,
  type ServiceActor,
  type ServiceResult,
} from '@restro/core/service'
import type { Venue } from '@restro/db'

import { getPool } from '../db'
import { enqueueJobIn, enqueuePaymentStepsIn } from '../jobs'
import { logError } from '../log'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { identifyAtSharedDevice, personAtSharedDevice } from '../staff/service'
import { getVenue } from '../venues'

/** A command the reservations screens send; the venue is the scope's. */
export type RvCommand =
  | {
      readonly type: 'block.save'
      readonly reservationId?: string
      readonly serviceDate: string
      readonly startsAt: string
      readonly endsAt?: string | null
      readonly spotIds: readonly string[]
      readonly reason?: string | null
    }
  | { readonly type: 'block.remove'; readonly reservationId: string; readonly reason?: string }
  | {
      readonly type: 'reservation.create'
      readonly serviceDate: string
      readonly startsAt: string
      readonly endsAt?: string | null
      readonly kind: 'booking'
      readonly status: 'reserved'
      readonly partySize: number
      readonly note?: string | null
      readonly reason?: string | null
      readonly spotIds: readonly string[]
      /** With a number the name is the guest's (the record holds it); without, the booking's. */
      readonly phone?: string
      readonly guestName?: string
      readonly partyLabel?: string
      /** The form's "Save to the regulars" tick (#333). */
      readonly saveAsRegular?: true
    }
  | {
      readonly type: 'reservation.edit'
      readonly reservationId: string
      /** The version the form was opened on: another one is refused `reservation_stale`. */
      readonly expectedVersion?: string
      readonly startsAt?: string
      readonly endsAt?: string | null
      readonly partySize?: number
      readonly note?: string | null
      readonly reason?: string | null
      readonly name?: string
      readonly phone?: string | null
      readonly spotIds?: readonly string[]
    }
  /** The money answer (#584): what happens to the money on it, where there is any. */
  | {
      readonly type: 'reservation.cancel'
      readonly reservationId: string
      readonly money?: 'kept' | 'to_give_back' | 'given_back'
    }
  /** Answering an online request (#578): Confirm with its spots, or Decline. */
  | {
      readonly type: 'reservation.confirm'
      readonly reservationId: string
      readonly spotIds?: readonly string[]
    }
  | { readonly type: 'reservation.decline'; readonly reservationId: string }
  | {
      readonly type: 'reservation.delete'
      readonly reservationId: string
      readonly money?: 'kept' | 'to_give_back' | 'given_back'
    }
  | { readonly type: 'reservation.restore'; readonly reservationId: string }
  | {
      readonly type: 'reservation.copy'
      readonly reservationId: string
      readonly serviceDate: string
      readonly startsAt: string
      readonly endsAt?: string | null
      readonly spotIds?: readonly string[]
    }
  | {
      readonly type: 'reservation.set_status'
      readonly reservationId: string
      readonly status: 'no_show'
    }
  | { readonly type: 'reservation.put_back'; readonly reservationId: string }
  /** The Undo of putting back a party the night's end closed (#332): back to that status. */
  | { readonly type: 'reservation.undo_put_back'; readonly reservationId: string }
  | {
      /**
       * A party onto the night's waiting list (#330, D137): the one path that writes a waiting
       * line and its queue key, reached only from the Waiting view's own "Add a party". It keeps
       * no hour — a party on the list waits from the moment it is written down. A booking with no
       * spot yet is a booking (#328) and never comes here.
       */
      readonly type: 'waiting.add'
      readonly serviceDate: string
      readonly partySize: number
      readonly note?: string | null
      readonly reason?: string | null
      readonly phone?: string
      readonly guestName?: string
      readonly partyLabel?: string
    }
  | {
      readonly type: 'reservation.arrive'
      readonly reservationId: string
      readonly spotIds?: readonly string[]
      readonly endsAt?: string | null
      readonly partySize?: number
      /**
       * The hostess's answer where a table of theirs has an order on it, sent or in the guests' bag (#329,
       * #419): true keeps the order on it, false starts the table over. Left out only where no
       * such table is open — a table open for phones with no sent order is started fresh, unasked; the
       * write refuses `same_guests_unanswered` rather than choosing for her.
       */
      readonly sameGuests?: boolean
    }
  | {
      readonly type: 'reservation.seat_walk_in'
      readonly serviceDate: string
      readonly spotIds: readonly string[]
      readonly partySize: number
      readonly endsAt?: string | null
      readonly note?: string | null
      readonly sameGuests?: boolean
      readonly phone?: string
      readonly guestName?: string
      readonly partyLabel?: string
    }
  | {
      readonly type: 'reservation.set_guests'
      readonly reservationId: string
      readonly partySize: number
    }
  | { readonly type: 'reservation.undo_arrival'; readonly reservationId: string }
  | {
      /**
       * "Free": the spots go back to the plan and the codes of their Tables close. It never ends
       * the party (D136), so the toast's Undo is `reservation.hold_spots` with the same spots.
       */
      readonly type: 'reservation.release_spots'
      readonly reservationId: string
      /** The spots to free; left out frees every one the party holds. */
      readonly spotIds?: readonly string[]
    }
  | {
      /**
       * "Change tables" (#331): the party's spots become `spotIds`, and in a swap the other
       * party's become its own `spotIds`, in one write; `from` is what the screen saw.
       */
      readonly type: 'reservation.change_tables'
      readonly reservationId: string
      readonly from: readonly string[]
      readonly spotIds: readonly string[]
      readonly swap?: {
        readonly reservationId: string
        readonly from: readonly string[]
        readonly spotIds: readonly string[]
      }
      readonly sameGuests?: boolean
    }
  | {
      /** The Undo of "Free", and a party moved to other spots: both claim and open again (#329). */
      readonly type: 'reservation.hold_spots'
      readonly reservationId: string
      readonly spotIds: readonly string[]
      readonly sameGuests?: boolean
    }
  | {
      /**
       * The pay rule this party carries, for this sitting (#334, D135): on the bill, pay first, or
       * null — the club's own rule, which is the absence of a rule. Its own permission
       * (`reservations.pay_rule`), checked inside the transaction like every other.
       */
      readonly type: 'reservation.set_pay_rule'
      readonly reservationId: string
      readonly rule: 'on_bill' | 'pay_first' | null
      /** The version the sheet was read on: a save over another one is refused. */
      readonly expectedVersion?: string
    }
  | {
      /** The amount a booking's prepayment takes at Confirm (#582): at most what the card holds. */
      readonly type: 'reservation.prepayment_amount'
      readonly reservationId: string
      readonly amountMinor: number
      readonly providerMinimumMinor: number
    }
  /** "Record money…" on the sheet (#584): an amount and how it came, or what became of it. */
  | {
      readonly type: 'reservation.record_money'
      readonly reservationId: string
      readonly amountMinor?: number
      readonly method?: 'cash' | 'card' | 'bank_transfer'
      readonly returned?: 'none' | 'kept' | 'to_give_back' | 'given_back'
    }
  /** "Deducted in the POS" on Tonight (D180): only a Log entry; the reserve is not lifted. */
  | {
      readonly type: 'reservation.deducted_at_pos'
      readonly reservationId: string
    }
  | {
      /** Emails the guest the link to pay the prepayment (#583); an email typed is saved first. */
      readonly type: 'reservation.send_payment_link'
      readonly reservationId: string
      readonly tokenHash: string
      readonly email: string | null
    }
  | {
      /** Records the prepayment as paid in cash at the venue (#583). */
      readonly type: 'reservation.paid_in_cash'
      readonly reservationId: string
      readonly amountMinor: number
    }
  | {
      /** Closes a prepayment that never settled as unresolved, in Restro only (#661). */
      readonly type: 'reservation.prepayment_close_unresolved'
      readonly reservationId: string
    }
  | {
      readonly type: 'guest.save'
      readonly guestId?: string
      readonly name?: string
      readonly phone?: string
      readonly email?: string | null
      readonly note?: string | null
      readonly isRegular?: boolean
      readonly archived?: boolean
    }
  | { readonly type: 'guest.private_note'; readonly guestId: string; readonly note: string | null }
  | { readonly type: 'guest.erase'; readonly guestId: string }

/** Why a PIN did not name a person (`identifyStaffByPin`'s codes). */
export type RvPinRefusal = 'not_shared_device' | 'pin_wrong' | 'device_waiting'

/** What a reservations write answers. */
export type RvWriteResult =
  | {
      readonly ok: true
      /** The service path's details: the reservation the write made or changed. */
      readonly details: Extract<ServiceResult, { status: 'accepted' }>['details']
      /** Whom the PIN named, for the toast ("· {who}"). */
      readonly who?: string
    }
  | {
      readonly ok: false
      /** The service path's refusal code, a PIN's, `invalid`, `venue_missing` or `failed`. */
      readonly error:
        | RefusalCode
        | RvPinRefusal
        | 'pin_required'
        | 'invalid'
        | 'failed'
        | (string & {})
      /** For `device_waiting`: how long the device waits before the next PIN. */
      readonly retryAfterSeconds?: number
      /** What the refusal says beside its code: the party in the way, and the spot. */
      readonly details?: Extract<ServiceResult, { status: 'refused' }>['details']
    }

/** The venue a command is built against: its clock decides the night a block falls on (D45). */
export type RvWriteVenue = Pick<Venue, 'id' | 'timezone' | 'serviceDayEndsAt'>

/** What a write needs of the request: the venue, and a PIN where a shared device asks for one. */
export interface RvWriteInput {
  readonly venueId: string
  readonly pin?: string | undefined
}

const INVALID: RvWriteResult = { ok: false, error: 'invalid' }
const NOT_FOUND: RvWriteResult = { ok: false, error: 'venue_missing' }

/** The invalid answer, so an action's Zod failure reads the same everywhere. */
export const invalidWrite = (): RvWriteResult => INVALID

function answer(result: ServiceResult, who: string | null): RvWriteResult {
  if (result.status === 'accepted') {
    return who === null
      ? { ok: true, details: result.details }
      : { ok: true, details: result.details, who }
  }
  return {
    ok: false,
    error: result.code,
    ...(Object.keys(result.details).length === 0 ? {} : { details: result.details }),
  }
}

/**
 * Queues the guest email a command's answer owes (#576): a cancelled booking whose guest has an
 * email address. Only the worker sends it. The job rides in the command's own transaction (#592,
 * the outbox pattern): a queue that cannot take it fails the write, so a cancel is never saved
 * without its email.
 */
async function queueGuestEmail(
  result: ServiceResult,
  scope: { readonly tenantId: string; readonly venueId: string },
  queue: QueueExecutor,
): Promise<void> {
  const job = guestEmailJobOf(result, scope)
  if (job === null) return
  await enqueueJobIn(queue, JOB_NAMES.guestEmail, job)
}

/**
 * Runs one reservations command for a venue of the signed-in person's organisation, as the account
 * or as the person a PIN names. The tenant is the person's organisation, never the request's, and
 * another tenant's venue comes back as `venue_missing` (row-level security).
 */
export async function performReservationWrite(
  input: RvWriteInput,
  command: RvCommand | ((venue: RvWriteVenue) => RvCommand),
): Promise<RvWriteResult> {
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    const venue = await getVenue(organization.id, input.venueId)
    if (!venue) return NOT_FOUND
    let actor: ServiceActor = await signedInActor({
      tenantId: organization.id,
      userId: user.id,
      sessionId,
    })
    let named: string | null = null
    /** True when the person acting is the one the device remembers, not a PIN typed just now. */
    let fromSession = false
    if (input.pin !== undefined) {
      const identity = await identifyAtSharedDevice({
        tenantId: organization.id,
        venueId: venue.id,
        userId: user.id,
        sessionId,
        pin: input.pin,
      })
      if (!identity.ok) {
        return identity.code === 'device_waiting'
          ? { ok: false, error: identity.code, retryAfterSeconds: identity.retryAfterSeconds }
          : { ok: false, error: identity.code }
      }
      actor = { kind: 'staff', staffMemberId: identity.staffMemberId, sessionId }
      named = identity.name
    } else {
      const person = await personAtSharedDevice({
        tenantId: organization.id,
        venueId: venue.id,
        sessionId,
      })
      if (person !== null) {
        actor = { kind: 'staff', staffMemberId: person.staffMemberId, sessionId }
        named = person.name
        fromSession = true
      }
    }
    const scope = { tenantId: organization.id, venueId: venue.id }
    const { result } = await applyService(
      getPool(),
      typeof command === 'function' ? command(venue) : command,
      {
        ...scope,
        origin: 'staff',
        actor,
        jobId: newId('jb'),
        ...(signedInAt === undefined ? {} : { signedInAt }),
      },
      {
        // The answer's guest email, and its prepayment's next step (#582: Confirm takes it, Decline,
        // a cancel or a delete lets it go).
        queueJobs: async (accepted, queue, owed) => {
          await queueGuestEmail(accepted, scope, queue)
          await enqueuePaymentStepsIn(queue, owed)
        },
      },
    )
    // The person the device remembers may not block: the screen asks for a PIN, so whoever may can
    // type theirs, instead of the tablet saying no to somebody who never asked (D141, #324). A PIN
    // typed for this very action keeps its own refusal.
    if (result.status === 'refused' && fromSession && result.code === 'permission_denied') {
      return { ok: false, error: 'pin_required' }
    }
    return answer(result, named)
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('reservation_write_failed', error)
    return { ok: false, error: 'failed' }
  }
}
