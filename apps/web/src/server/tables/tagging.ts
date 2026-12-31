// What the Table manager's tag, link and Remove now buttons do (D194, D195; #961), without the
// request: each runs a service command as the signed-in person (`runSettingsCommand`) and queues
// the worker's `publish-table-tokens` job for the codes that came or went. The server actions
// (tag-actions.ts) say who is asking; the tests call these with a pool.
import { type Can, JOB_NAMES, MAX_RETIRED_TOKENS, type TenantId, type VenueId } from '@restro/core'
import {
  type Authority,
  archivedCodeFiles,
  type ChangeTrace,
  findVenueTable,
} from '@restro/core/apply'
import { MAX_GONE_TABLES, type ServiceOptions } from '@restro/core/service'

import { logError } from '../log'
import { runSettingsCommand, type SettingsScope } from '../settings/command'
import { hideTable, queueTokenFiles, type TablesServices } from './service'
import type { TableTagView, TagActionResult } from './view'

/**
 * The service option that queues the venue's booking file in the command's own transaction when
 * the command archived a zone (`zonesArchived`, D198); nothing otherwise, or without a queue.
 */
function bookingFileIfZonesWent(
  scope: SettingsScope,
  services: TablesServices,
): ServiceOptions['queueJobs'] {
  const enqueueIn = services.enqueueIn
  if (enqueueIn === undefined) return undefined
  return async (result, queue) => {
    if (Number(result.details.zonesArchived ?? 0) <= 0) return
    await enqueueIn(queue, JOB_NAMES.publishBooking, {
      tenantId: scope.tenantId as TenantId,
      venueId: scope.venueId as VenueId,
    })
  }
}

/** Who acts at which venue. */
export interface TagContext {
  readonly scope: SettingsScope
  /**
   * That the person may open Tables at this venue; null when they may not. The command is asked first
   * and gives the refusal: whoever it lets through may open Tables too.
   */
  readonly see: Can<'tables.see'> | null
  /** Who writes, at this venue: core asks what the change needs. */
  readonly authority: Authority<'edit'>
  /** The same person as an owner or admin of the organisation: may show a hidden table. */
  readonly canManage: boolean
  /** Records in the Log that a hidden table was shown, for Restro's team only (`personRecord`). */
  readonly trace: ChangeTrace | undefined
}

/** The code files a command retired, from its answer's comma list. */
function retiredOf(details: Record<string, unknown>): string[] {
  return String(details.retired ?? '')
    .split(',')
    .filter((name) => name !== '')
}

/**
 * Tags a POS venue's table Not assigned, Guest or Payment. Guest issues the table's first code and
 * shows the table if it was hidden, in the same step (the owner can hide it again). Leaving Guest
 * retires the code. The same tag again only clears the New badge. Nothing is queued unless a code
 * came or went.
 */
export async function tagTable(
  context: TagContext,
  services: TablesServices,
  input: { readonly tableId: string; readonly tag: TableTagView },
): Promise<TagActionResult> {
  const { scope } = context
  if (services.sealPublicKey === undefined) {
    logError('table_code_seal_key_missing', new Error('SEAL_PUBLIC_KEY is not set'))
    return { ok: false, error: 'failed' }
  }
  const result = await runSettingsCommand(
    scope,
    { type: 'table.set_tag', tableId: input.tableId, tag: input.tag },
    { service: { sealPublicKey: services.sealPublicKey } },
  )
  if (!result.ok) return { ok: false, error: result.error }
  const retired = retiredOf(result.details)
  let queued = true
  if (result.details.changed === true || retired.length > 0) {
    queued = await queueTokenFiles(scope, services, scope.venueId, retired)
  }
  // A Guest table is a real table in the room: a hidden one is shown in the same step.
  if (input.tag === 'guest' && context.canManage) {
    const { see } = context
    if (see === null) return { ok: false, error: 'forbidden' }
    const found = await findVenueTable(scope.pool, see, input.tableId)
    if (found?.hidden === true) {
      const tables = {
        pool: scope.pool,
        tenantId: scope.tenantId,
        see,
        authority: context.authority,
        venue: { id: scope.venueId, name: '' },
        canManage: context.canManage,
        actor: { userId: scope.userId, sessionId: scope.sessionId, operator: scope.operator },
        trace: context.trace,
      }
      const shown = await hideTable(tables, services, input.tableId, false)
      if (!shown.ok) return { ok: false, error: shown.error }
      queued = queued && shown.queued
    }
  }
  return { ok: true, queued }
}

/**
 * Links a Guest table to another POS table (D194 §9): the table keeps its code, the POS table it
 * stands for changes. The chosen table must be Not assigned and listed.
 */
export async function linkTable(
  context: TagContext,
  input: { readonly tableId: string; readonly toTableId: string },
): Promise<TagActionResult> {
  const result = await runSettingsCommand(context.scope, {
    type: 'table.link',
    tableId: input.tableId,
    toTableId: input.toTableId,
  })
  return result.ok ? { ok: true, queued: true } : { ok: false, error: result.error }
}

/**
 * Remove now (D195 §2): archives the gone tables the screen counted, at once. It sends exactly the
 * ids the screen holds, so the archive never reaches a table the owner was not shown. A table open
 * for phones, or a Payment table a payment holds, is left out and counted in `left`. The retired
 * codes' files are queued for removal. A zone that went with its last table (D198) queues the
 * venue's booking file in the command's own transaction (#592), since the file offers the zones.
 */
export async function removeGone(
  context: TagContext,
  services: TablesServices,
  tableIds: readonly string[],
): Promise<TagActionResult> {
  const { scope } = context
  const ids = [...new Set(tableIds)]
  let archived = 0
  let left = 0
  const queueJobs = bookingFileIfZonesWent(scope, services)
  for (let at = 0; at < ids.length; at += MAX_GONE_TABLES) {
    const result = await runSettingsCommand(
      scope,
      { type: 'tables.remove_gone', tableIds: ids.slice(at, at + MAX_GONE_TABLES) },
      { service: queueJobs === undefined ? {} : { queueJobs } },
    )
    if (!result.ok) return { ok: false, error: result.error }
    archived += Number(result.details.archived ?? 0)
    left += Number(result.details.left ?? 0)
  }
  const { see } = context
  // Archived, but the files can't be read for them: said as files still owed.
  let queued = archived === 0 || see !== null
  if (archived > 0 && see !== null) {
    // The rows keep their codes (D83); the files of the archived tables' codes go.
    const retired = await archivedCodeFiles(scope.pool, see, {
      venueId: scope.venueId,
      tableIds: ids,
    })
    for (let at = 0; at < retired.length; at += MAX_RETIRED_TOKENS) {
      try {
        await services.enqueue(JOB_NAMES.publishTableTokens, {
          tenantId: scope.tenantId as TenantId,
          venueId: scope.venueId as VenueId,
          retired: retired.slice(at, at + MAX_RETIRED_TOKENS),
        })
      } catch (error) {
        logError('table_token_job_not_queued', error)
        queued = false
      }
    }
  }
  return { ok: true, queued, archived, left }
}
