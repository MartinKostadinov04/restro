// The authority of Restro's own jobs: there is no person to ask, so the reason says why they may
// write, and which source and author they may write under. For the worker alone: dependency-cruiser
// keeps it out of the web app, where a person always acts (`system-authority-only-from-worker`).

import { type Authority, makeAuthority, type SystemReason } from './closed'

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
}

export function systemAuthority(input: {
  readonly tenantId: string
  readonly reason: JobReason
}): Authority<'edit'> {
  const { tenantId, reason } = input
  return makeAuthority({
    purpose: 'edit',
    tenantId,
    venueId: null,
    signs: SIGNS[reason],
    asks: { reason },
  })
}
