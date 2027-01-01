// The authority of Restro's own jobs: there is no person to ask, so the reason says why they may
// write, and which source and author they may write under. For the worker alone: dependency-cruiser
// keeps it out of the web app, where a person always acts (`system-authority-only-from-worker`).

import { type Authority, type JobPurpose, makeAuthority, type SystemReason } from './closed'

/** A job's reason. `seed` isn't one: no app or worker code can use it (`seed-authority.ts`). */
export type JobReason = Exclude<SystemReason, 'seed'>

const TILL = /^till:(.+)$/

/** The till's own values, written as the till's integration. */
function asTill(source: string, actor: string): boolean {
  const integration = TILL.exec(source)?.[1]
  return integration !== undefined && actor === `integration:${integration}`
}

/** What Restro itself does because of what the till sent: hiding a new item, unlinking a menu. */
function asRestro(source: string, actor: string): boolean {
  return source === 'manual' && actor === 'system'
}

const SIGNS: Record<JobReason, (source: string, actor: string) => boolean> = {
  sync: (source, actor) => asTill(source, actor) || asRestro(source, actor),
  catalogue_upload: (source, actor) => asTill(source, actor) || asRestro(source, actor),
  stock: asTill,
  // None of these writes a menu change: their own writers ask `isJob`.
  floor: () => false,
  upkeep: () => false,
  purge: () => false,
  publish: () => false,
  telegram: () => false,
}

/** What a job may use its authority for: its own writers, or the menu writes of its reason. */
type PurposeOf<R extends JobReason> = R extends JobPurpose ? R : 'edit'

const isOwnPurpose = (reason: JobReason): reason is JobPurpose =>
  reason === 'floor' ||
  reason === 'upkeep' ||
  reason === 'purge' ||
  reason === 'publish' ||
  reason === 'telegram'

export function systemAuthority<R extends JobReason>(input: {
  readonly tenantId: string
  readonly reason: R
}): Authority<PurposeOf<R>> {
  const { tenantId, reason } = input
  return makeAuthority({
    purpose: (isOwnPurpose(reason) ? reason : 'edit') as PurposeOf<R>,
    tenantId,
    venueId: null,
    signs: SIGNS[reason],
    asks: { reason },
  })
}
