'use server'

// The Table manager's tag, link and Remove now actions (D194, D195; #961): thin wrappers over
// `tagging.ts`, which runs the service write path's `table.set_tag`, `table.link` and
// `tables.remove_gone`. Each is made with `action()` and names its own permission (D212), which takes
// the person's own sign-in of the last 15 minutes: older, the screen asks for the password. The
// command asks again inside its own transaction. The words of a refusal are the screen's (D72).
import { idSchema } from '@restro/core'
import { z } from 'zod'

import { type Allowed, action } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { getPool } from '../db'
import { serverEnv } from '../env'
import { enqueueJob, enqueueJobIn } from '../jobs'
import { placeAuthorityOf, refusedPermission } from '../menu-authority'
import { personRecord } from '../restro-record'
import { refusedTag } from './access'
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

// Read when an action runs (the settings are read lazily, so `next build` needs none of them).
const services = (): TablesServices => ({
  enqueue: (name, data) => enqueueJob(name, data),
  enqueueIn: (queue, name, data) => enqueueJobIn(queue, name, data),
  sealPublicKey: serverEnv().SEAL_PUBLIC_KEY,
})

/** Runs one change for somebody who may make it, then refreshes the venue's pages. */
async function change(
  {
    input,
    access,
    person,
    actor,
  }: Allowed<'tables.payment_table' | 'tables.pos_tables', { readonly venueId: string }>,
  work: (context: TagContext) => Promise<TagActionResult>,
): Promise<TagActionResult> {
  const { organization, user, sessionId, signedInAt } = person
  const at = { venueId: input.venueId }
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const { trace } = await personRecord(signIn)
  try {
    const result = await work({
      see: access.check('tables.see', at),
      authority: await placeAuthorityOf({ ...signIn, ...at, signedInAt }),
      scope: { pool: getPool(), ...signIn, ...at, signedInAt, operator: actor.kind === 'operator' },
      mayShow: access.check('tables.table_edit', at) !== null,
      trace,
    })
    if (result.ok) revalidateVenueScreens(at.venueId)
    return result
  } catch (error) {
    if (refusedPermission(error)) return { ok: false, error: 'forbidden' }
    throw error
  }
}

/** Tags a POS venue's table Not assigned, Guest or Payment (see `tagTable`). */
export const setTableTagAction = action(
  {
    permission: 'tables.payment_table',
    input: SetTag,
    venue: (input) => input.venueId,
    refused: refusedTag,
    event: 'table_tag_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (context) =>
      tagTable(context, services(), { tableId: input.tableId, tag: input.tag }),
    )
  },
)

/** Links a Guest table to another POS table (see `linkTable`). */
export const linkTableAction = action(
  {
    permission: 'tables.pos_tables',
    input: Link,
    venue: (input) => input.venueId,
    refused: refusedTag,
    event: 'table_tag_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (context) =>
      linkTable(context, { tableId: input.tableId, toTableId: input.toTableId }),
    )
  },
)

/** Remove now: archives the gone tables the screen counted (see `removeGone`). */
export const removeGoneTablesAction = action(
  {
    permission: 'tables.pos_tables',
    input: RemoveGone,
    venue: (input) => input.venueId,
    refused: refusedTag,
    event: 'table_tag_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (context) => removeGone(context, services(), input.tableIds))
  },
)
