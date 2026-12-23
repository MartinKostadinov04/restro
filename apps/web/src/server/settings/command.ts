// One owner-settings command on the service write path, as the signed-in person (#87): the part of
// `scope.ts` that needs no request (no cookies, no headers), so a dev seed can run a settings
// command the way the screens do. `scope.ts` re-exports it.
import { newId } from '@restro/core'
import {
  applyService,
  type ServiceActor,
  type ServiceOptions,
  type ServiceResult,
} from '@restro/core/service'
import type { DbPool } from '@restro/db'

import { actorOfSignIn } from '../staff/acting'

/** The facts an accepted answer carries. */
export type ResultDetails = Extract<ServiceResult, { status: 'accepted' }>['details']

/** What an owner-settings action answers. */
export type SettingsResult<Extra extends object = object> =
  | ({ readonly ok: true; readonly details: ResultDetails } & Extra)
  | { readonly ok: false; readonly error: string; readonly details?: ResultDetails }

/** Who acts at which venue. */
export interface SettingsScope {
  readonly pool: DbPool
  readonly tenantId: string
  readonly venueId: string
  readonly userId: string
  readonly sessionId: string
  /** When the account last entered its password: its session's start. */
  readonly signedInAt: Date
  /** True when the sign-in acts as Restro's team (`isRestroTeam`). */
  readonly operator: boolean
}

/** The actor a command names: the account or Restro's team, with the session. */
export function actorOf(scope: SettingsScope): ServiceActor {
  return actorOfSignIn(scope, scope.operator)
}

/**
 * Applies one command as the signed-in account or Restro's team and answers in the shape the
 * screens use.
 */
export async function runSettingsCommand(
  scope: SettingsScope,
  command: unknown,
  options: { readonly service?: ServiceOptions } = {},
): Promise<SettingsResult> {
  const { result } = await applyService(
    scope.pool,
    command,
    {
      tenantId: scope.tenantId,
      venueId: scope.venueId,
      origin: 'staff',
      actor: actorOf(scope),
      jobId: newId('jb'),
      signedInAt: scope.signedInAt,
    },
    options.service,
  )
  return result.status === 'accepted'
    ? { ok: true, details: result.details }
    : { ok: false, error: result.code, details: result.details }
}
