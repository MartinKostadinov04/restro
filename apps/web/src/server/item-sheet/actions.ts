'use server'

// The item sheet's server actions (brief S2-06b): thin wrappers that check the person is signed
// in, take the tenant from their organisation (never from the request), check every argument
// with Zod, and call the service. Every write is a change set through `apply()` (U4); after one,
// the venue page is revalidated so the composer behind the sheet shows the new values.
import { FIELD_KEY_PATTERN, isId, LOCALES, LocalizedTextSchema } from '@restro/core'
import { itemsOfVenue } from '@restro/core/apply'
import { authMember, authUser } from '@restro/db'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { action, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'

import { getAssetStore } from '../assets'
import { getAuthDb, getPool } from '../db'
import { logError } from '../log'
import { personRecord } from '../restro-record'
import { canEditMenu, canMarkSoldOut } from '../roles'
import { requireTenant } from '../session'
import { onSharedDevice } from '../staff/shared-device'
import { mayOpenVenueScreen, venuePersonOf } from '../venue-viewer'
import {
  loadHistory,
  loadItemSheet,
  removeImage,
  type SheetActor,
  type SheetScope,
  type SheetServices,
  saveItem,
  setImage,
  undoItemSave,
} from './service'
import type { HistoryPage, ItemSheetData, SaveItemInput, SheetResult, SheetTarget } from './types'

const Ids = z.object({
  venueId: z.string().refine((id) => isId('vn', id), 'expected a venue id'),
  itemId: z.string().refine((id) => isId('nd', id), 'expected an item id'),
  // The menu the composer has open (brief S6); absent = the venue's live menu.
  menuId: z
    .string()
    .refine((id) => isId('nd', id), 'expected a menu id')
    .optional(),
})

/** The ids of a request: the target (a venue id, or the venue and its open menu) and the item. */
function idsOf(target: SheetTarget, itemId: string) {
  const where = typeof target === 'string' ? { venueId: target } : target
  return Ids.safeParse(typeof where === 'object' && where !== null ? { ...where, itemId } : null)
}
const FieldKey = z.string().regex(FIELD_KEY_PATTERN)
// A language of the 11 barsy keys; whether the venue enabled it is checked by the service.
const LocaleKey = z.enum(LOCALES)
const Focal = z
  .strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
  .nullable()

// The field's layers as the sheet loaded them (`SheetField.loaded`): what a save was based on.
const Loaded = z.strictObject({ manual: z.json(), override: z.json(), till: z.json() }).optional()

const BAD_REQUEST: SheetResult = { ok: false, error: 'failed', detail: 'bad_request' }

interface Session {
  readonly scope: SheetScope
  readonly services: SheetServices
  readonly actor: SheetActor
}

/** Names of the organisation's people by user id, for the history. */
async function userNames(
  tenantId: string,
  userIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const rows = await getAuthDb()
    .select({ id: authUser.id, name: authUser.name })
    .from(authUser)
    .innerJoin(authMember, eq(authMember.userId, authUser.id))
    .where(and(eq(authMember.organizationId, tenantId), inArray(authUser.id, [...userIds])))
  return new Map(rows.map((row) => [row.id, row.name]))
}

/**
 * The sheet's session, or why there is none: a shared tablet never edits the menu (D122 §7, RR-83),
 * a save needs a role that edits the menu (owners and admins, RR-70), reading it needs the Studio
 * (`mayOpenVenueScreen`, D157), and an item of another venue is not this venue's sheet (RR-72; the tenant's
 * rows are all the database hides).
 */
async function session(
  ids: z.infer<typeof Ids>,
  purpose: 'read' | 'write' = 'read',
): Promise<Session | 'not_allowed' | 'not_found'> {
  const { user, organization, sessionId } = await requireTenant()
  if (purpose === 'write' && !canEditMenu(organization.role)) return 'not_allowed'
  if (await onSharedDevice({ tenantId: organization.id, sessionId })) return 'not_allowed'
  const ours = await itemsOfVenue(getPool(), organization.id, ids.venueId, [ids.itemId])
  if (!ours.has(ids.itemId)) return 'not_found'
  // The sheet is the Studio's: whoever the Studio refuses (D157: a staff-only sign-in, anyone
  // without a role at this venue) reads nothing of it either.
  const person = venuePersonOf({ organization, user, sessionId })
  if (!(await mayOpenVenueScreen(person, ids.venueId, 'studio'))) return 'not_allowed'
  const { actor } = await personRecord({ tenantId: organization.id, userId: user.id, sessionId })
  return {
    scope: {
      pool: getPool(),
      tenantId: organization.id,
      ...ids,
      // Every venue marks, a POS venue included (D147, which decided what D124 §6 left open):
      // the mark is the cautious direction, so where the menu comes from does not matter. An
      // item the POS itself has off sale still shows no button at all — that is `offSale`.
      canMarkSoldOut: canMarkSoldOut(organization.role),
    },
    services: {
      store: await getAssetStore(),
      userNames: (userIds) => userNames(organization.id, userIds),
    },
    actor: { userId: user.id, account: actor },
  }
}

/** Runs a save and revalidates the venue page when it changed something. */
async function save(
  ids: z.infer<typeof Ids>,
  run: (session: Session) => Promise<SheetResult>,
): Promise<SheetResult> {
  try {
    const opened = await session(ids, 'write')
    if (typeof opened === 'string') return { ok: false, error: opened }
    const result = await run(opened)
    if (result.ok) revalidateVenueScreens(ids.venueId)
    return result
  } catch (error) {
    // A redirect (not signed in) must reach Next.js; anything else is logged without its values.
    if (error instanceof Error && 'digest' in error) throw error
    logError('item_sheet_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/**
 * The data of the item sheet; null when the item is not in this venue of the person's tenant, or
 * the menu named is not one of the venue's menus in use.
 */
export async function loadItemSheetAction(
  target: SheetTarget,
  itemId: string,
): Promise<ItemSheetData | null> {
  const ids = idsOf(target, itemId)
  if (!ids.success) return null
  const opened = await session(ids.data)
  if (typeof opened === 'string') return null
  return loadItemSheet(opened.scope, opened.services)
}

/** The next page of the item's history, newest first (`before` = the last `seq` already shown). */
export async function loadItemHistoryAction(
  target: SheetTarget,
  itemId: string,
  before?: number,
): Promise<HistoryPage> {
  const ids = idsOf(target, itemId)
  const cursor = z.int().positive().optional().safeParse(before)
  if (!ids.success || !cursor.success) return { entries: [], nextBefore: null }
  const opened = await session(ids.data)
  if (typeof opened === 'string') return { entries: [], nextBefore: null }
  return loadHistory(opened.scope, opened.services, cursor.data)
}

const Key = { fieldKey: FieldKey }
const Edit = z.discriminatedUnion('kind', [
  z.strictObject({ ...Key, kind: z.literal('value'), value: z.json() }),
  z.strictObject({
    ...Key,
    kind: z.literal('text'),
    locale: LocaleKey,
    text: z.string().max(5000).nullable(),
  }),
  z.strictObject({ ...Key, kind: z.enum(['keep', 'take']), locale: LocaleKey.optional() }),
  z.strictObject({ ...Key, kind: z.literal('confirm'), locale: LocaleKey, text: z.string() }),
])

const Save = z.strictObject({
  edits: z.array(Edit).min(1).max(200),
  loaded: z.record(FieldKey, Loaded),
})

const UndoSteps = z
  .array(
    z.strictObject({
      fieldKey: FieldKey,
      layer: z.enum(['manual', 'override']),
      before: z.json(),
      beforeBasis: z.json(),
      after: z.json(),
    }),
  )
  .min(1)
  .max(50)

// Where and which item; `idsOf` checks the ids themselves.
const Target = z.union([
  z.string(),
  z.strictObject({ venueId: z.string(), menuId: z.string().optional() }),
])
const Item = { target: Target, itemId: z.string() }
const SaveRequest = z.strictObject({ ...Item, input: Save })
const UndoRequest = z.strictObject({ ...Item, steps: UndoSteps })

const venueOf = ({ target }: { target: z.output<typeof Target> }) =>
  typeof target === 'string' ? target : target.venueId

function refused(why: readonly Refusal[]): SheetResult {
  if (why.includes('failed')) return { ok: false, error: 'failed' }
  if (why.includes('invalid')) return BAD_REQUEST
  if (why.every((reason) => reason === 'venue_missing')) return { ok: false, error: 'not_found' }
  return { ok: false, error: 'not_allowed' }
}

// One Save writes fields of several permissions, and the wrapper names one: the one every editor of
// the menu holds. The check that decides stays `canEditMenu` in `session`, as before, until the
// menu's checks move (permissions plan, §7).

/** One Save of the item panel: everything changed, as one change set (#1369). */
export const saveItemAction = action(
  {
    permission: 'menu.see',
    input: SaveRequest,
    venue: venueOf,
    refused,
    event: 'item_sheet_action_failed',
  },
  async ({ input }): Promise<SheetResult> => {
    const ids = idsOf(input.target as SheetTarget, input.itemId)
    if (!ids.success) return BAD_REQUEST
    return save(ids.data, ({ scope, services, actor }) =>
      saveItem(scope, services, actor, input.input as SaveItemInput),
    )
  },
)

/** Undo of one Save: the values it replaced, written back as one change set. */
export const undoItemSaveAction = action(
  {
    permission: 'menu.see',
    input: UndoRequest,
    venue: venueOf,
    refused,
    event: 'item_sheet_action_failed',
  },
  async ({ input }): Promise<SheetResult> => {
    const ids = idsOf(input.target as SheetTarget, input.itemId)
    if (!ids.success) return BAD_REQUEST
    return save(ids.data, ({ scope, services, actor }) =>
      undoItemSave(scope, services, actor, input.steps),
    )
  },
)

/** Attaches an uploaded asset as the item's picture, or updates its alt text and focal point. */
export async function setItemImageAction(
  target: SheetTarget,
  itemId: string,
  assetId: string,
  alt: unknown,
  focal: unknown,
): Promise<SheetResult> {
  const ids = idsOf(target, itemId)
  const asset = z
    .string()
    .refine((id) => isId('as', id))
    .safeParse(assetId)
  const altText = LocalizedTextSchema.safeParse(alt ?? {})
  const point = Focal.safeParse(focal ?? null)
  if (!ids.success || !asset.success || !altText.success || !point.success) return BAD_REQUEST
  return save(ids.data, ({ scope, services, actor }) =>
    setImage(scope, services, actor, { assetId: asset.data, alt: altText.data, focal: point.data }),
  )
}

/** Takes our own picture off the item. */
export async function removeItemImageAction(
  target: SheetTarget,
  itemId: string,
): Promise<SheetResult> {
  const ids = idsOf(target, itemId)
  if (!ids.success) return BAD_REQUEST
  return save(ids.data, ({ scope, services, actor }) => removeImage(scope, services, actor))
}
