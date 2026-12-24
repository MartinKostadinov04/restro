// Where a staff-only sign-in lands (plan §2, Q11): on Tonight of the venue they work at, so a bar
// tablet or a waiter's phone never shows the venues list. Staff-only means an account that is not
// an owner or admin of the organisation; it lands only when exactly one venue is theirs (a shared
// device's venue, or the one their roles are at), and a person's own sign-in only where
// they have a role at it (#1305).
import { readModules } from '@restro/core'
import { type ActorFacts, readNightAccess } from '@restro/core/service'

import { getPool } from '../db'
import { reservationsOffered } from '../reservations/load'
import { canManageIntegration } from '../roles'
import { signedInActor } from '../staff/acting'
import { factsOfSignIn } from '../staff/facts'
import { holdsRoleAt } from '../venue-viewer'
import { getVenue } from '../venues'

/** The one venue a staff-only sign-in works at, and whether this session is a shared device. */
async function staffLandingPlace(input: {
  readonly tenantId: string
  readonly role: string
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<{ venueId: string | null; device: boolean }> {
  if (canManageIntegration(input.role)) return { venueId: null, device: false }
  const { tablet, ended, roles } = await factsOfSignIn(input)
  if (tablet !== null) return { venueId: tablet.venueId, device: true }
  const atVenues = ended ? [] : roles.flatMap((role) => role.venueId ?? [])
  const unique = [...new Set(atVenues)]
  return { venueId: unique.length === 1 ? (unique[0] ?? null) : null, device: false }
}

/** The one venue a staff-only sign-in works at, or null (then the venues list shows). */
export async function staffLandingVenue(input: {
  readonly tenantId: string
  readonly role: string
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<string | null> {
  return (await staffLandingPlace(input)).venueId
}

/** Where a staff-only sign-in lands: the venue, and the screen their role starts a shift on. */
export interface StaffLanding {
  readonly venueId: string
  /**
   * The screen to open, or null for the venue's own address (`firstVenueScreen`: the Studio, a
   * shared device's first screen, or a staff-only sign-in's, D157).
   */
  readonly tab: 'reservations' | 'tonight' | null
}

/**
 * Where a staff-only sign-in lands (D141; Martin, 11-08): the first screen the person's
 * permissions allow — Reservations if they work tonight's reservations, else Tonight if they open
 * and close tables, else the venue's page. It follows the role, never a per-person choice; a venue
 * that ever wants another home screen puts it on the role.
 *
 * A shared device is the one exception, and not a per-person one: a tablet on a counter is
 * Tonight's (D122 §7, RR-83), so it opens there and reaches the night's list as a tab (#326). The
 * screens it may open at all are `venueScreenAnswer`'s to decide, and this never sends it elsewhere.
 *
 * Null for a person's own sign-in whose one venue gives them no role (a role holding no right, or
 * the venue deleted): that venue would answer the 404 of no venue, whose button leads to the venues
 * list and so back again. The list says it instead (#1305).
 */
export async function staffLanding(input: {
  readonly tenantId: string
  readonly role: string
  readonly userId: string
  readonly sessionId: string
  readonly facts?: ActorFacts | undefined
}): Promise<StaffLanding | null> {
  const { venueId, device } = await staffLandingPlace(input)
  if (venueId === null) return null
  // A module the venue switched off has no screen to land on (D155, #461).
  const venue = await getVenue(input.tenantId, venueId)
  const modules = readModules(venue?.settings)
  if (device) return { venueId, tab: modules.ordering ? 'tonight' : null }
  if (venue === null || !(await holdsRoleAt(input, venueId))) return null
  const actor = await signedInActor(input)
  if (
    modules.reservations &&
    (await reservationsOffered({
      tenantId: input.tenantId,
      venueId,
      userId: input.userId,
      sessionId: input.sessionId,
      facts: input.facts,
    }))
  ) {
    return { venueId, tab: 'reservations' }
  }
  if (!modules.ordering) return { venueId, tab: null }
  const night = await readNightAccess(getPool(), {
    tenantId: input.tenantId,
    venueId,
    actor,
    facts: input.facts,
  })
  const opens =
    night.ok && (night.access.permissions as readonly string[]).includes('tables.open_close')
  return { venueId, tab: opens ? 'tonight' : null }
}
