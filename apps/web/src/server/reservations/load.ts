// The reads of Venue › Reservations (#326), as the signed-in actor, shaped for the screens by
// `view.ts`. Reads only: nothing here writes, and no POS is called (a reservation is Restro's own
// data, D135). The service read side refuses what the actor does not hold, so a night a role may
// not work never gets its data.
import {
  type ActorFacts,
  type ArrivalChecksInput,
  type BookingChecksInput,
  type ReservationAccess,
  readArrivalChecks,
  readBookingChecks,
  readFloorPlan,
  readGuestCard,
  readGuestList,
  readGuestSuggestions,
  readReservationAccess,
  readReservationDetail,
  readReservationNight,
  readReservationsOfferedAt,
  readSpotHistory,
  type ServiceActor,
} from '@restro/core/service'
import type { Venue } from '@restro/db'

import { getPool } from '../db'
import { prepaymentTermsOf } from '../prepayment-terms'
import { signedInActor } from '../staff/acting'
import { tillLabelOfVenue } from '../tables/service'
import {
  type RvArrivalChecksView,
  type RvChecksView,
  type RvDetailView,
  type RvFrame,
  type RvGuestCardView,
  type RvGuestListView,
  type RvNightView,
  type RvPlanView,
  type RvSpotHistoryList,
  rvArrivalChecksView,
  rvChecksView,
  rvDetailView,
  rvFrameOf,
  rvGuestCardView,
  rvGuestListView,
  rvNightView,
  rvPlanView,
  rvSpotHistoryView,
} from './view'

/** Who is asking, for which venue. */
export interface RvScope {
  readonly tenantId: string
  readonly venue: Pick<Venue, 'id' | 'timezone'>
  readonly actor: ServiceActor
  /** What this request read of the sign-in, so the reads need not ask again. */
  readonly facts?: ActorFacts | undefined
  readonly now?: Date
}

/** Why a read was refused, or that it failed: the screen shows its own block. */
export type RvResult<T> =
  | ({ readonly ok: true; readonly frame: RvFrame } & T)
  | { readonly ok: false; readonly code: string }

/** The till's name for the flag (#1290): one small read, only while card payments are stopped. */
async function flaggedFrameOf(scope: RvScope, access: ReservationAccess): Promise<RvFrame> {
  const source =
    access.cardsStopped == null
      ? null
      : await tillLabelOfVenue(getPool(), scope.tenantId, scope.venue.id)
  return rvFrameOf(access, scope.venue.id, source)
}

const inputOf = (scope: RvScope) => ({
  tenantId: scope.tenantId,
  venueId: scope.venue.id,
  actor: scope.actor,
  facts: scope.facts,
  ...(scope.now === undefined ? {} : { now: scope.now }),
})

/** What the actor holds here, without reading a night: the tab bar asks only this. */
export async function loadReservationAccess(
  scope: RvScope,
): Promise<RvResult<{ access: ReservationAccess }>> {
  const read = await readReservationAccess(getPool(), inputOf(scope))
  if (!read.ok) return read
  return { ok: true, access: read.access, frame: rvFrameOf(read.access, scope.venue.id) }
}

/**
 * Whether the venue page offers the Reservations tab at all: the person works tonight's
 * reservations (D141). A role without the key is not shown a tab it cannot open.
 */
export async function reservationsOffered(input: {
  readonly tenantId: string
  readonly venueId: string
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<boolean> {
  const read = await readReservationAccess(getPool(), {
    tenantId: input.tenantId,
    venueId: input.venueId,
    actor: await signedInActor(input),
    facts: input.facts,
  })
  return read.ok
}

/** The venues, of those asked, whose Reservations this person is offered: one read for all. */
export async function reservationsOfferedAt(input: {
  readonly tenantId: string
  readonly venueIds: readonly string[]
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<ReadonlySet<string>> {
  return readReservationsOfferedAt(getPool(), {
    tenantId: input.tenantId,
    venueIds: input.venueIds,
    actor: await signedInActor(input),
    facts: input.facts,
  })
}

/** One night's list, in arrival order (D135), with the nights that hold something. */
export async function loadReservationNight(
  scope: RvScope,
  query: { readonly day?: string },
): Promise<RvResult<{ night: RvNightView }>> {
  const read = await readReservationNight(getPool(), { ...inputOf(scope), ...query })
  if (!read.ok) return read
  return {
    ok: true,
    frame: await flaggedFrameOf(scope, read.access),
    night: rvNightView(read.night, read.access.venue.timezone),
  }
}

/** One reservation for its sheet; null `detail` when the venue has no such line. */
export async function loadReservationDetail(
  scope: RvScope & { readonly venue: Pick<Venue, 'id' | 'timezone' | 'currency'> },
  reservationId: string,
  /** The person a shared device remembers, whose lines are this reader's own (S18). */
  deviceStaffMemberId: string | null = null,
): Promise<RvResult<{ detail: RvDetailView | null }>> {
  const read = await readReservationDetail(getPool(), {
    ...inputOf(scope),
    reservationId,
    deviceStaffMemberId,
  })
  if (!read.ok) return read
  // Send payment link wants a venue that can take a card now (#583): the platform's gate and its
  // own payment account. Read only for a sheet that may offer it.
  const offers = read.detail?.prepaymentOffers
  const terms =
    offers?.link === true || offers?.confirmLink === true
      ? await prepaymentTermsOf(scope.tenantId, scope.venue)
      : null
  const paying = {
    on: terms !== null && terms.allowed && terms.payingOn,
    currency: terms?.currency ?? scope.venue.currency,
  }
  return {
    ok: true,
    frame: rvFrameOf(read.access, scope.venue.id),
    detail:
      read.detail === null ? null : rvDetailView(read.detail, read.access.venue.timezone, paying),
  }
}

/**
 * One plan of one night (#327): its spots with the state each reads as, the venue's own kinds for
 * the legend and the filter, and what holds every spot. A night that has passed is readable a month
 * back (D141, 9.21); an older one comes back as `tooOld` with nothing in it.
 */
export async function loadFloorPlan(
  scope: RvScope,
  query: { readonly day?: string; readonly planId?: string },
): Promise<RvResult<{ plan: RvPlanView }>> {
  const read = await readFloorPlan(getPool(), { ...inputOf(scope), ...query })
  if (!read.ok) return read
  return {
    ok: true,
    frame: await flaggedFrameOf(scope, read.access),
    plan: rvPlanView(read.plan, read.access.venue.timezone),
  }
}

/** One spot's history from the one Log (D141); `spot` is null when the venue has no such spot. */
export async function loadSpotHistory(
  scope: RvScope,
  spotId: string,
): Promise<RvResult<{ history: RvSpotHistoryList }>> {
  const read = await readSpotHistory(getPool(), { ...inputOf(scope), spotId })
  if (!read.ok) return read
  return {
    ok: true,
    frame: rvFrameOf(read.access, scope.venue.id),
    history: rvSpotHistoryView(read.spot, read.history, read.access.venue.timezone),
  }
}

/** What the booking form is told about the booking as it stands (#328): warnings, and what would be refused. */
export async function loadBookingChecks(
  scope: RvScope,
  query: Omit<BookingChecksInput, 'tenantId' | 'venueId' | 'actor' | 'now'>,
): Promise<
  | { readonly ok: true; readonly checks: RvChecksView }
  | { readonly ok: false; readonly code: string }
> {
  const read = await readBookingChecks(getPool(), { ...inputOf(scope), ...query })
  if (!read.ok) return read
  return { ok: true, checks: rvChecksView(read.checks, scope.venue.timezone) }
}

/**
 * What the door is told before it seats a party (#329): the Tables the spots belong to with their
 * codes and their bills, whoever is on a spot right now, the party holding one later tonight, and
 * the hour to offer as "Seat until {time}". A read: nothing here decides, and the write asks again.
 */
export async function loadArrivalChecks(
  scope: RvScope,
  query: Omit<ArrivalChecksInput, 'tenantId' | 'venueId' | 'actor' | 'now'>,
): Promise<
  | { readonly ok: true; readonly checks: RvArrivalChecksView }
  | { readonly ok: false; readonly code: string }
> {
  const read = await readArrivalChecks(getPool(), { ...inputOf(scope), ...query })
  if (!read.ok) return read
  return { ok: true, checks: rvArrivalChecksView(read.checks, scope.venue.timezone) }
}

// ───────────────────────────────── guests and regulars (#333) ─────────────────────────────────

/** The venue's list of guests, as the actor reads it (their own private list marked, nobody else's). */
export async function loadGuestList(
  scope: RvScope,
): Promise<RvResult<{ guests: RvGuestListView }>> {
  const read = await readGuestList(getPool(), inputOf(scope))
  if (!read.ok) return read
  return {
    ok: true,
    frame: await flaggedFrameOf(scope, read.access),
    guests: rvGuestListView(read.list),
  }
}

/** One guest's card; null `card` when the venue has no such guest, or he was erased. */
export async function loadGuestCard(
  scope: RvScope,
  guestId: string,
): Promise<RvResult<{ card: RvGuestCardView | null }>> {
  const read = await readGuestCard(getPool(), { ...inputOf(scope), guestId })
  if (!read.ok) return read
  return {
    ok: true,
    frame: rvFrameOf(read.access, scope.venue.id),
    card: read.card === null ? null : rvGuestCardView(read.card, read.access.venue.timezone),
  }
}

/** The regulars a typed name suggests in the booking form (D140: three letters). */
export async function loadGuestSuggestions(
  scope: RvScope,
  query: string,
): Promise<
  | {
      readonly ok: true
      readonly suggestions: readonly {
        readonly id: string
        readonly name: string | null
        readonly phone: string | null
      }[]
    }
  | { readonly ok: false; readonly code: string }
> {
  return readGuestSuggestions(getPool(), { ...inputOf(scope), query })
}
