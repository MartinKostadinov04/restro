'use server'

// The Table manager's tag, link and Remove now actions (D194, D195; #961): thin wrappers over
// `tagging.ts`, which runs the service write path's `table.set_tag`, `table.link` and
// `tables.remove_gone`. Each is a settings change: it asks for `settings.payment_tables` on the
// person's own sign-in of the last 15 minutes, and the service path answers `sign_in_again`
// otherwise, which the screen turns into the password dialog. The wrappers check the input with
// Zod, that the venue is the person's organisation's and that the device is not a shared one.
// The words of a refusal are the screen's (D72).
import { idSchema } from '@restro/core'
import { z } from 'zod'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { getPool } from '../db'
import { serverEnv } from '../env'
import { enqueueJob, enqueueJobIn } from '../jobs'
import { logError } from '../log'
import { placeAuthorityOf, refusedPermission } from '../menu-authority'
import { personRecord } from '../restro-record'
import { canManageIntegration } from '../roles'
import { requireTenant } from '../session'
import { onSharedDevice } from '../staff/shared-device'
import { getVenue } from '../venues'
import { tablesReadsOf } from './access'
import type { TablesServices } from './service'
import { linkTable, removeGone, type TagContext, tagTable } from './tagging'
import type { TagActionResult } from './view'

const tableId = idSchema('tb')
const venueId = idSchema('vn')

const SetTag = z.strictObject({
  venueId,
  tableId,
  tag: z.enum(['not_assigned', 'guest', 'payment']),
})
const Link = z.strictObject({ venueId, tableId, toTableId: tableId })
/** The gone tables the screen counted; a venue has far fewer than this. */
const RemoveGone = z.strictObject({ venueId, tableIds: z.array(tableId).min(1).max(5_000) })

const INVALID: TagActionResult = { ok: false, error: 'invalid' }
const FORBIDDEN: TagActionResult = { ok: false, error: 'forbidden' }
const NOT_FOUND: TagActionResult = { ok: false, error: 'not_found' }

// Read when an action runs (the settings are read lazily, so `next build` needs none of them).
const services = (): TablesServices => ({
  enqueue: (name, data) => enqueueJob(name, data),
  enqueueIn: (queue, name, data) => enqueueJobIn(queue, name, data),
  sealPublicKey: serverEnv().SEAL_PUBLIC_KEY,
})

/** Runs one action for a venue of the signed-in person's organisation, then refreshes its pages. */
async function perform(
  venue: string,
  work: (context: TagContext) => Promise<TagActionResult>,
): Promise<TagActionResult> {
  try {
    const { organization, user, sessionId, signedInAt } = await requireTenant()
    // A shared tablet works Tonight; tables and tags need the person's own sign-in (RR-84).
    if (await onSharedDevice({ tenantId: organization.id, sessionId })) return FORBIDDEN
    // Another tenant's venue and a made-up id both come back as null (row-level security).
    const found = await getVenue(organization.id, venue)
    if (!found) return NOT_FOUND
    const signIn = { tenantId: organization.id, venueId: found.id, userId: user.id, sessionId }
    const { see } = await tablesReadsOf(signIn)
    if (see === null) return FORBIDDEN
    const { trace } = await personRecord({ tenantId: organization.id, userId: user.id, sessionId })
    const result = await work({
      see,
      authority: await placeAuthorityOf({ ...signIn, signedInAt }),
      scope: {
        pool: getPool(),
        tenantId: organization.id,
        venueId: found.id,
        userId: user.id,
        sessionId,
        signedInAt,
        operator: trace !== undefined,
      },
      canManage: canManageIntegration(organization.role),
      trace,
    })
    if (result.ok) revalidateVenueScreens(found.id)
    return result
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return FORBIDDEN
    logError('table_tag_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/** Tags a POS venue's table Not assigned, Guest or Payment (see `tagTable`). */
export async function setTableTagAction(input: unknown): Promise<TagActionResult> {
  const parsed = SetTag.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data.venueId, (context) =>
    tagTable(context, services(), { tableId: parsed.data.tableId, tag: parsed.data.tag }),
  )
}

/** Links a Guest table to another POS table (see `linkTable`). */
export async function linkTableAction(input: unknown): Promise<TagActionResult> {
  const parsed = Link.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data.venueId, (context) =>
    linkTable(context, { tableId: parsed.data.tableId, toTableId: parsed.data.toTableId }),
  )
}

/** Remove now: archives the gone tables the screen counted (see `removeGone`). */
export async function removeGoneTablesAction(input: unknown): Promise<TagActionResult> {
  const parsed = RemoveGone.safeParse(input)
  if (!parsed.success) return INVALID
  return perform(parsed.data.venueId, (context) =>
    removeGone(context, services(), parsed.data.tableIds),
  )
}
