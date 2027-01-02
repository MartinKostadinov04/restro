// The organisation form of `applyService` (D212; the permissions plan, §2): the same steps for a
// change that belongs to the organisation and to no one venue. It checks the command, takes the
// locks in the fixed order, asks for the permission in the same transaction, runs the handler and
// rolls a refusal back whole. It has its own commands and its own context, so a venue's command is
// refused here by type and at run time, and an organisation's command is refused by `applyService`.

import type { DbPool } from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { sql } from 'drizzle-orm'

import { serviceDate } from '../../service-day'
import { provenanceOf, type Via } from '../context'
import { postgresCode, SERVICE_LOCK_TIMEOUT, SERVICE_STATEMENT_TIMEOUT } from '../engine'
import { appendLogEntry, appendOrganizationLogEntry } from '../log'
import { endOutgrownPhones } from '../own-phones'
import { lockWholeOrganization } from '../owners'
import { type RefusalCode, refused, type ServiceResult } from '../results'
import { ORGANIZATION_COMMANDS, type OrganizationCommand } from './commands'
import { type OrganizationContext, OrganizationContextSchema } from './context'
import type {
  OrganizationCommandDefinition,
  OrganizationSender,
  OrganizationTx,
} from './definition'
import { ownRefusalOf, refusalOf } from './sender'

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

  return allOrNothing(() =>
    withTenantWrite(pool, context.tenantId, async (tx) => {
      const otx = await lockedOrganization(tx, definition.sender, context)
      const result = undoIfRefused(await definition.handle(otx, parsed.data))
      if (definition.holds === 'changed') await endOutgrownPhones(otx)
      return result
    }),
  )
}

/** Passes an accepted answer on; a refusal takes back all the transaction wrote. */
export function undoIfRefused(result: ServiceResult): ServiceResult {
  if (result.status === 'refused') throw new Refusal(result)
  return result
}

/** The answer of a transaction: what it gave, or the refusal that rolled it back. */
export async function allOrNothing(run: () => Promise<ServiceResult>): Promise<ServiceResult> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof Refusal) return error.result
    const code = postgresCode(error)
    if (code !== null && BUSY_CODES.has(code)) return refused(null, 'busy')
    throw error
  }
}

/**
 * Locks the organisation the transaction is scoped to and asks whether the sender may: what its
 * change is written with. Throws the refusal otherwise (`allOrNothing`).
 */
export async function lockedOrganization(
  tx: WriteTx,
  sender: OrganizationSender,
  context: OrganizationContext,
): Promise<OrganizationTx> {
  const { tenantId } = context
  const now = context.now ?? new Date()
  const provenance = provenanceOf(context)
  const via: Via = context.origin === 'staff' ? 'studio' : 'worker'
  await tx.execute(sql.raw(`set local lock_timeout = '${SERVICE_LOCK_TIMEOUT}'`))
  await tx.execute(sql.raw(`set local statement_timeout = '${SERVICE_STATEMENT_TIMEOUT}'`))
  const live = await lockWholeOrganization(tx, tenantId, 'share')
  // Asked once the locks are held: somebody whose role ended while this waited is refused.
  const refusal = await senderRefusal(tx, sender, context, now)
  if (refusal !== null) throw new Refusal(refused(null, refusal))
  return {
    tx,
    tenantId,
    now,
    provenance,
    actor: context.actor,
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
}

/** The definition a command names. What arrives at run time may be anything, a venue's included. */
function definitionOf(command: unknown): OrganizationCommandDefinition | null {
  const type =
    typeof command === 'object' && command !== null && 'type' in command ? command.type : null
  if (typeof type !== 'string' || !Object.hasOwn(ORGANIZATION_COMMANDS, type)) return null
  return ORGANIZATION_COMMANDS[type as keyof typeof ORGANIZATION_COMMANDS]
}

/** Asked of a person; only the worker's own commands have no permission, and only it sends them. */
async function senderRefusal(
  tx: WriteTx,
  sender: OrganizationSender,
  context: OrganizationContext,
  now: Date,
): Promise<RefusalCode | null> {
  if (sender.origin === 'worker' || context.origin === 'worker') return null
  return 'own' in sender
    ? ownRefusalOf(tx, { ...context, now })
    : refusalOf(tx, { ...context, now }, sender.permission)
}
