'use server'

// The Table manager's server actions (briefs S3-07 and S5): thin wrappers over service.ts. Each is
// made with `action()` and names its own permission (D212), at the venue the input names; the tenant
// is the person's organisation, never the request's. Core asks for the permission again inside each
// write (`placeAuthorityOf`), and that answer is the one that counts. After a change the venue page
// and its print sheet are revalidated, so the client gets the fresh tab in the same round trip. The
// one action that changes nothing, `revealCodesAction`, refreshes nothing: the tab asks it for its
// codes once the page is up (#70).
import { idSchema, type PermissionKey } from '@restro/core'
import { z } from 'zod'

import { type Allowed, action } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { getPool } from '../db'
import { defaultQrBaseUrl, serverEnv } from '../env'
import { enqueueJob, enqueueJobIn } from '../jobs'
import { placeAuthorityOf, refusedPermission } from '../menu-authority'
import { personRecord } from '../restro-record'
import { revealConfig, revealFor } from '../reveal'
import { refusedTables } from './access'
import {
  addArea,
  addTable,
  chooseMenu,
  createAllCodes,
  hideArea,
  hideTable,
  issueCode,
  moveAreaOf,
  moveTableOf,
  removeArea,
  removeTable,
  renameAreaOf,
  renameTable,
  renumberTable,
  revealCodes,
  type TablesScope,
  type TablesServices,
  turnOffCode,
} from './service'
import type { RevealCodesResult, TablesActionResult } from './view'

const tableId = idSchema('tb')
const areaId = idSchema('ar')
const menuId = idSchema('nd')
const venueId = idSchema('vn')
/** A zero-based place in a list. */
const position = z.number().int().min(0).max(10_000)

const OnVenue = z.strictObject({ venueId })
const Rename = z.strictObject({ venueId, tableId, label: z.string().max(200).nullable() })
const CreateArea = z.strictObject({ venueId, name: z.string().max(200) })
const RenameArea = z.strictObject({ venueId, areaId, name: z.string().max(200) })
const HideArea = z.strictObject({ venueId, areaId, hidden: z.boolean() })
const MoveArea = z.strictObject({ venueId, areaId, position })
const OnArea = z.strictObject({ venueId, areaId })
const CreateTable = z.strictObject({
  venueId,
  areaId,
  number: z.string().max(200).nullable(),
  name: z.string().max(200).nullable().optional(),
})
const Renumber = z.strictObject({ venueId, tableId, number: z.string().max(200).nullable() })
const HideTable = z.strictObject({ venueId, tableId, hidden: z.boolean() })
const MoveTable = z.strictObject({
  venueId,
  tableId,
  areaId: areaId.optional(),
  position,
})
const OnVenueTable = z.strictObject({ venueId, tableId })
/** The tables whose codes the tab draws (a venue has far fewer). */
const RevealTables = z.strictObject({ venueId, tableIds: z.array(tableId).min(1).max(1_000) })
const MenuRoute = z.strictObject({
  venueId,
  target: z.union([z.strictObject({ areaId }), z.strictObject({ tableId })]),
  menuId: menuId.nullable(),
})

const FORBIDDEN = { ok: false, error: 'forbidden' } as const

// Read when an action runs (the settings are read lazily, so `next build` needs none of them).
const services = (): TablesServices => ({
  enqueue: (name, data) => enqueueJob(name, data),
  enqueueIn: (queue, name, data) => enqueueJobIn(queue, name, data),
  sealPublicKey: serverEnv().SEAL_PUBLIC_KEY,
})

/** What the wrapper hands an action of the tab: its input names the venue. */
type AtVenue = Allowed<PermissionKey, { readonly venueId: string }>

/** Who writes at the venue, for the service and for core. */
async function writerOf({ input, person, actor }: AtVenue): Promise<Omit<TablesScope, 'see'>> {
  const { organization, user, sessionId, signedInAt } = person
  const signIn = { tenantId: organization.id, userId: user.id, sessionId }
  const { trace } = await personRecord(signIn)
  return {
    pool: getPool(),
    tenantId: organization.id,
    authority: await placeAuthorityOf({ ...signIn, venueId: input.venueId, signedInAt }),
    venue: { id: input.venueId },
    actor: { userId: user.id, sessionId, operator: actor.kind === 'operator' },
    signedInAt,
    trace,
  }
}

/** The change's answer; the venue's address and every screen under it are refreshed after one. */
async function answered(
  venue: string,
  work: () => Promise<TablesActionResult>,
): Promise<TablesActionResult> {
  try {
    const result = await work()
    if (result.ok) revalidateVenueScreens(venue)
    return result
  } catch (error) {
    if (refusedPermission(error)) return FORBIDDEN
    throw error
  }
}

/** Runs one change to the venue's tables for somebody who may open them. */
async function change(
  allowed: AtVenue,
  run: (scope: TablesScope) => Promise<TablesActionResult>,
): Promise<TablesActionResult> {
  const { venueId: venue } = allowed.input
  const see = allowed.access.check('tables.see', { venueId: venue })
  if (see === null) return FORBIDDEN
  const writer = await writerOf(allowed)
  return answered(venue, () => run({ ...writer, see }))
}

/**
 * Opens the codes the tab draws (#70), through the worker, which checks the person may see them
 * and writes the reveal's Log entry. Revalidates nothing: the tab keeps the codes it was given,
 * and an action's refresh asks for none again.
 */
export const revealCodesAction = action(
  {
    permission: 'codes.see',
    input: RevealTables,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_reveal_failed',
  },
  async ({ input, can, access, person, actor }): Promise<RevealCodesResult> => {
    const see = access.check('tables.see', { venueId: input.venueId })
    if (see === null) return FORBIDDEN
    const { organization, user, sessionId } = person
    const who = { userId: user.id, sessionId, operator: actor.kind === 'operator' }
    return revealCodes(
      { pool: getPool(), tenantId: organization.id, see, venue: { id: input.venueId } },
      defaultQrBaseUrl(),
      input.tableIds,
      revealFor(revealConfig(), { codes: can, actor: who }),
    )
  },
)

/** Gives every active table without one a code. */
export const createAllCodesAction = action(
  {
    permission: 'codes.create',
    input: OnVenue,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => change(allowed, (scope) => createAllCodes(scope, services())),
)

/**
 * Gives one table a code, or a new one (the printed sticker stops working). Which of the two it is
 * depends on the table, so either permission opens it and core asks for the right one.
 */
export const issueCodeAction = action(
  {
    permission: 'codes.create',
    alternative: 'codes.replace',
    input: OnVenueTable,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => issueCode(scope, services(), input.tableId))
  },
)

/** Turns one table's code off. */
export const turnOffCodeAction = action(
  {
    permission: 'codes.replace',
    input: OnVenueTable,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => turnOffCode(scope, services(), input.tableId))
  },
)

/** Names a table for the guest page; an empty name goes back to the table's number. */
export const renameTableAction = action(
  {
    permission: 'tables.table_edit',
    input: Rename,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => renameTable(scope, services(), input.tableId, input.label))
  },
)

// --- areas ---------------------------------------------------------------------------------------

/** Adds an area to a venue made by hand. */
export const createAreaAction = action(
  {
    permission: 'tables.area_edit',
    input: CreateArea,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => addArea(scope, input.name))
  },
)

/** Renames an area (on a till's venue too: our name over the till's). */
export const renameAreaAction = action(
  {
    permission: 'tables.area_edit',
    input: RenameArea,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => renameAreaOf(scope, input.areaId, input.name, services()))
  },
)

/** Hides an area with its tables, or shows it again. */
export const setAreaHiddenAction = action(
  {
    permission: 'tables.area_edit',
    input: HideArea,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => hideArea(scope, services(), input.areaId, input.hidden))
  },
)

/** Puts an area at a zero-based place among the venue's areas. */
export const moveAreaAction = action(
  {
    permission: 'tables.area_edit',
    input: MoveArea,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => moveAreaOf(scope, input.areaId, input.position, services()))
  },
)

/** Deletes an area of a venue made by hand, with its tables. */
export const deleteAreaAction = action(
  {
    permission: 'tables.area_delete',
    input: OnArea,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => removeArea(scope, services(), input.areaId))
  },
)

// --- tables --------------------------------------------------------------------------------------

/** Adds a table to an area of a venue made by hand. */
export const createTableAction = action(
  {
    permission: 'tables.table_edit',
    input: CreateTable,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) =>
      addTable(scope, input.areaId, { number: input.number, name: input.name ?? null }),
    )
  },
)

/** Sets the number of a table of a venue made by hand. */
export const setTableNumberAction = action(
  {
    permission: 'tables.table_edit',
    input: Renumber,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => renumberTable(scope, services(), input.tableId, input.number))
  },
)

/** Hides a table, or shows it again. */
export const setTableHiddenAction = action(
  {
    permission: 'tables.table_edit',
    input: HideTable,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => hideTable(scope, services(), input.tableId, input.hidden))
  },
)

/** Puts a table at a zero-based place in its area, or in another one (venues made by hand). */
export const moveTableAction = action(
  {
    permission: 'tables.table_edit',
    input: MoveTable,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) =>
      moveTableOf(scope, services(), input.tableId, input.areaId, input.position),
    )
  },
)

/** Deletes a table of a venue made by hand. */
export const deleteTableAction = action(
  {
    permission: 'tables.table_delete',
    input: OnVenueTable,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  (allowed) => {
    const { input } = allowed
    return change(allowed, (scope) => removeTable(scope, services(), input.tableId))
  },
)

// --- menus ---------------------------------------------------------------------------------------

/**
 * Sets the menu an area or a table shows, or (`menuId` null) takes the choice away so it takes
 * the next level up again (D95). It reads no table, so it asks for its own permission alone.
 */
export const setMenuRouteAction = action(
  {
    permission: 'menu.menu_route',
    input: MenuRoute,
    venue: (input) => input.venueId,
    refused: refusedTables,
    event: 'tables_action_failed',
  },
  async (allowed) => {
    const { venueId: venue, target, menuId: menu } = allowed.input
    const writer = await writerOf(allowed)
    return answered(venue, () =>
      chooseMenu(
        writer,
        services(),
        'areaId' in target ? { areaId: target.areaId } : { tableId: target.tableId },
        menu,
      ),
    )
  },
)
