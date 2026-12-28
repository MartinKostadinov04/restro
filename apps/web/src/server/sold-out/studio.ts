// A sold-out mark made in the Studio (#516): the composer's bulk mark and the item sheet's "Mark
// sold out tonight" land here. It writes what Tonight's mark writes (`server/tonight/tables.ts`,
// `markItemSoldOut`), in the same order:
//  1. the service command `sold_out.mark`, `via: 'studio'`, through `applyService` (rule 1): the
//     night's one Log entry for the tap, naming the items and the person (rule 2's source, actor
//     and job). Whoever the Studio lets mark holds `sold_out` at the venue, so it passes for
//     them (an owner or admin at every venue); a shared device's own account is refused `pin_required` there too.
//  2. the menu change itself through apply() (`setItemsSoldOut`), which queues `publish-live`.
// The Log line comes first, as Tonight's does: nothing is written for somebody the command
// refuses. If the menu change then fails, the Log keeps a line saying the person marked the items,
// which is true of the tap, and the Studio says it was not saved.
import { newId, type PersonActor, type VenueId } from '@restro/core'
import { applyService, menuAuthority } from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { logError } from '../log'
import { signedInActor } from '../staff/acting'
import {
  type SoldOutFailure,
  type SoldOutResult,
  type SoldOutServices,
  setItemsSoldOut,
} from './service'

/** Who marks in the Studio: a signed-in person, never a PIN. */
export interface StudioSoldOutScope {
  readonly pool: DbPool
  readonly tenantId: string
  readonly venueId: VenueId
  /** The person's Better Auth user id, and the session they signed in with. */
  readonly userId: string
  readonly sessionId: string
  /** The person as the menu change's actor (`personRecord`). */
  readonly account: PersonActor
  /** Whether they mark in this venue's Studio (`marksSoldOutInStudio`). */
  readonly canMark: boolean
}

/** What the Studio says for each refusal of the service command. */
function failureOf(code: string): SoldOutFailure {
  switch (code) {
    case 'permission_denied':
    case 'pin_required':
    case 'own_sign_in_required':
    case 'actor_unknown':
    case 'origin_not_allowed':
      return 'not_allowed'
    case 'venue_missing':
    case 'venue_archived':
      return 'not_found'
    case 'invalid_command':
      return 'invalid'
    default:
      return 'failed'
  }
}

/** Marks items sold out tonight from the Studio, or takes the mark off, and logs the tap. */
export async function markSoldOutInStudio(
  scope: StudioSoldOutScope,
  services: SoldOutServices,
  input: { readonly itemIds: readonly string[]; readonly soldOut: boolean },
): Promise<SoldOutResult> {
  if (!scope.canMark) return { ok: false, error: 'not_allowed' }
  const { tenantId, venueId } = scope
  const actor = await signedInActor(scope)
  const { result } = await applyService(
    scope.pool,
    { type: 'sold_out.mark', itemIds: [...input.itemIds], soldOut: input.soldOut },
    {
      tenantId,
      venueId,
      origin: 'staff',
      via: 'studio',
      actor,
      jobId: newId('jb'),
    },
  )
  if (result.status !== 'accepted') return { ok: false, error: failureOf(result.code) }
  const saved = await setItemsSoldOut(
    {
      pool: scope.pool,
      tenantId,
      venueId,
      actor: scope.account,
      authority: menuAuthority({ tenantId, venueId, actor }),
      // Checked above, and the command agreed.
      canMark: true,
    },
    services,
    input,
  )
  // The Log already says the person marked: the failure is worth a line of its own, as Tonight's.
  if (!saved.ok) logError('studio_sold_out_not_saved', new Error(saved.error))
  return saved
}
