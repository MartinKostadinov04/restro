// The organisation form of `applyService` (D212; the permissions plan, §2): the same steps for a
// change that belongs to the organisation and to no one venue. It checks the command, takes the
// locks in the fixed order, asks for the permission in the same transaction, runs the handler and
// rolls a refusal back whole. It has its own commands and its own context, so a venue's command is
// refused here by type and at run time, and an organisation's command is refused by `applyService`.

import { type DbPool, venues } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { asc, isNull, sql } from 'drizzle-orm'

import { serviceDate } from '../../service-day'
import { standingIn, type WhyNot } from '../access'
import { provenanceOf, type Via } from '../context'
import { postgresCode, SERVICE_LOCK_TIMEOUT, SERVICE_STATEMENT_TIMEOUT } from '../engine'
import { appendLogEntry, appendOrganizationLogEntry } from '../log'
import { lockOrganizationRow } from '../owners'
import { type RefusalCode, refused, type ServiceResult } from '../results'
import { ORGANIZATION_COMMANDS, type OrganizationCommand } from './commands'
import { type OrganizationContext, OrganizationContextSchema } from './context'
import type {
  OrganizationCommandDefinition,
  OrganizationSender,
  OrganizationTx,
  OrganizationVenue,
} from './definition'

/** A lock held too long, a statement cut off, and two writers that waited for each other. */
const BUSY_CODES = new Set(['55P03', '57014', '40P01'])

/** A refusal thrown to roll the whole transaction back: nothing it wrote stays. */
class Refusal extends Error {
  constructor(readonly result: ServiceResult) {
    super(result.status === 'refused' ? result.code : 'refused')
  }
}

/** Applies one organisation command: accepted, or refused with a code and nothing written. */
export async function applyOrganization(
  pool: DbPool,
  command: OrganizationCommand,
  contextInput: OrganizationContext,
): Promise<ServiceResult> {
  const context = OrganizationContextSchema.parse(contextInput)
  const definition = definitionOf(command)
  if (definition === null) return refused(null, 'invalid_command', { reason: 'unknown_type' })
  const parsed = definition.schema.safeParse(command)
  if (!parsed.success) return refused(null, 'invalid_command')
  if (definition.sender.origin !== context.origin) return refused(null, 'origin_not_allowed')

  const { tenantId } = context
  const now = context.now ?? new Date()
  const provenance = provenanceOf(context)
  const via: Via = context.origin === 'staff' ? 'studio' : 'worker'
  try {
    return await withTenantWrite(pool, tenantId, async (tx) => {
      await tx.execute(sql.raw(`set local lock_timeout = '${SERVICE_LOCK_TIMEOUT}'`))
      await tx.execute(sql.raw(`set local statement_timeout = '${SERVICE_STATEMENT_TIMEOUT}'`))
      const live = await lockOrganization(tx, tenantId)
      // Asked once the locks are held: somebody whose role ended while this waited is refused.
      const refusal = await refusalOf(tx, definition.sender, context, now)
      if (refusal !== null) return refused(null, refusal)

      const otx: OrganizationTx = {
        tx,
        tenantId,
        now,
        provenance,
        venues: live,
        log: async (entry) => {
          await appendOrganizationLogEntry(tx, { tenantId, provenance, via }, entry)
        },
        logAt: async (venue, entry) => {
          await appendLogEntry(
            tx,
            {
              tenantId,
              venueId: venue.id,
              serviceDate: serviceDate(now, venue.timezone, venue.serviceDayEndsAt),
              provenance,
              via,
            },
            entry,
          )
        },
      }
      const result = await definition.handle(otx, parsed.data)
      if (result.status === 'refused') throw new Refusal(result)
      return result
    })
  } catch (error) {
    if (error instanceof Refusal) return error.result
    const code = postgresCode(error)
    if (code !== null && BUSY_CODES.has(code)) return refused(null, 'busy')
    throw error
  }
}

/** The definition a command names. What arrives at run time may be anything, a venue's included. */
function definitionOf(command: unknown): OrganizationCommandDefinition | null {
  const type =
    typeof command === 'object' && command !== null && 'type' in command ? command.type : null
  if (typeof type !== 'string' || !Object.hasOwn(ORGANIZATION_COMMANDS, type)) return null
  return ORGANIZATION_COMMANDS[type as keyof typeof ORGANIZATION_COMMANDS]
}

/**
 * Every live venue in id order, then the organisation: the fixed order (`LOCK_RANKS`). The venues
 * are locked although no venue is asked for, because a change of who holds what is written in
 * their Logs, and that write needs the venue's row while a venue's command may hold it and wait
 * for the organisation.
 */
async function lockOrganization(tx: WriteTx, tenantId: string): Promise<OrganizationVenue[]> {
  const live = await tx
    .select({
      id: venues.id,
      timezone: venues.timezone,
      serviceDayEndsAt: venues.serviceDayEndsAt,
    })
    .from(venues)
    .where(isNull(venues.archivedAt))
    .orderBy(asc(venues.id))
    .for('share')
  if (!(await lockOrganizationRow(tx, tenantId))) {
    throw new Error('an organisation command names an organisation that is not there')
  }
  return live
}

const REFUSED_AS: Record<WhyNot, RefusalCode> = {
  venue_missing: 'venue_missing',
  module_off: 'module_off',
  actor_unknown: 'actor_unknown',
  pin_required: 'pin_required',
  own_sign_in_required: 'own_sign_in_required',
  sign_in_again: 'sign_in_again',
  not_allowed: 'permission_denied',
}

async function refusalOf(
  tx: WriteTx,
  sender: OrganizationSender,
  context: OrganizationContext,
  now: Date,
): Promise<RefusalCode | null> {
  // Only the worker's own commands have no permission, and only the worker sends them.
  if (sender.origin === 'worker' || context.origin === 'worker') return null
  const { tenantId, actor, signedInAt } = context
  const standing = await standingIn(tx, {
    tenantId,
    actor,
    now,
    ...(signedInAt === undefined ? {} : { signedInAt }),
  })
  const reasons = standing.whyNot(sender.permission, { venueId: null })
  // No role of theirs has it: said before "sign in again", which would not help them.
  const [reason] = reasons.includes('not_allowed') ? (['not_allowed'] as const) : reasons
  return reason === undefined ? null : REFUSED_AS[reason]
}
