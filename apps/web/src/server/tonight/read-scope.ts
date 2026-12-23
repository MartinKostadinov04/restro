// What Tonight's read-only server actions share (night-actions.ts, payment-actions.ts): the scope
// of the signed-in account for one of its venues, and the try that turns a refusal, and a read that
// broke, each into its one answer. One copy, so a fix to who reads (the person a shared device
// remembers, the tenant) reaches every read (screen review 11-18, C6). Not a 'use server' file:
// nothing here is an action.
import { getTranslations } from 'next-intl/server'

import { READ_FAILED } from '@/service/read-attempt'

import { logError } from '../log'
import { requireTenant } from '../session'
import { signedInActor } from '../staff/acting'
import { rememberedAtSharedDevice } from '../staff/service'
import { opensScreenAt, venuePersonOf } from '../venue-viewer'
import { getVenue } from '../venues'
import type { NightScope } from './night-load'
import type { Frame } from './night-view'

/**
 * What a read answers: the data and the frame, that it was refused (which never says why), or that
 * it broke. The last two are told apart so that a screen never says "it is not here, or not for
 * you" of a read that broke (D72, #1254); `readFailed` asks which it is.
 */
export type ReadAnswer<T> =
  | ({ readonly ok: true; readonly frame: Frame } & T)
  | { readonly ok: false }
  | typeof READ_FAILED

/** A refusal: the input, the venue, the screen or the read's own rights said no. */
export const REFUSED = { ok: false } as const

/**
 * The scope of the signed-in account for one of its venues, or null. The tenant is the person's
 * organisation, never the request's; another tenant's venue comes back as null (row-level security).
 * So does a venue where the Tonight screen does not open for this person, by the page guard's own
 * rule (`opensScreenAt`; D157, D171, #1243): no role there, a DJ-only sign-in, another venue's
 * shared device, or Ordering off (D155, #461). Each read then checks the rights of its own part.
 */
export async function scopeOf(id: string): Promise<NightScope | null> {
  const tenant = await requireTenant()
  const { organization, user, sessionId } = tenant
  const venue = await getVenue(organization.id, id)
  if (!venue) return null
  const [opens, remembered, t] = await Promise.all([
    opensScreenAt(venuePersonOf(tenant), venue, 'tonight'),
    rememberedAtSharedDevice({ tenantId: organization.id, venueId: venue.id, sessionId }),
    getTranslations('tonight'),
  ])
  if (!opens) return null
  return {
    tenantId: organization.id,
    venue,
    actor: await signedInActor({ tenantId: organization.id, userId: user.id, sessionId }),
    remembered,
    sourceNone: t('source_none'),
  }
}

/**
 * Runs one read: a refusal is REFUSED, a throw is READ_FAILED (logged as `event`, and nothing of
 * the error goes to the browser); control flow is rethrown.
 */
export async function answer<T>(
  event: string,
  read: () => Promise<ReadAnswer<T> | { readonly ok: false; readonly code?: string }>,
): Promise<ReadAnswer<T>> {
  try {
    const result = await read()
    return result.ok ? result : REFUSED
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError(event, error)
    return READ_FAILED
  }
}
