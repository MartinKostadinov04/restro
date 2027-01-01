'use server'

// The item sheet's server actions (brief S2-06b): thin wrappers that check the person is signed
// in, take the tenant from their organisation (never from the request), check every argument
// with Zod, and call the service. Every write is a change set through `apply()` (U4); after one,
// the venue page is revalidated so the composer behind the sheet shows the new values.

import { type Can, FIELD_KEY_PATTERN, isId, itemFieldKeys, LOCALES } from '@restro/core'
import { itemsOfVenue } from '@restro/core/apply'
import { authMember, authUser } from '@restro/db'
import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { action, type Person, type Refusal } from '@/server/action'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { getAssetStore } from '../assets'
import { getAuthDb, getPool } from '../db'
import { logError } from '../log'
import { menuAuthorityOf, refusedPermission } from '../menu-authority'
import { personRecord } from '../restro-record'
import { holdsOrIsTeam, marksSoldOutInStudio, opensScreenAt, venuePersonOf } from '../venue-viewer'
import { getVenue } from '../venues'
import {
  loadHistory,
  loadItemSheet,
  type SheetActor,
  type SheetScope,
  type SheetServices,
  saveItem,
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
 * The sheet's session, or why there is none: reading it needs the Studio (`opensScreenAt`, D157),
 * which a shared tablet never opens, and an item of another venue is not this venue's sheet (RR-72;
 * the tenant's rows are all the database hides). What a save may change is asked by core, change by
 * change.
 */
async function session(
  ids: z.infer<typeof Ids>,
  person: Person,
  see: Can<'menu.see'>,
): Promise<Session | 'not_allowed' | 'not_found'> {
  const { user, organization, sessionId, facts } = person
  const ours = await itemsOfVenue(getPool(), organization.id, ids.venueId, [ids.itemId])
  if (!ours.has(ids.itemId)) return 'not_found'
  // The sheet is the Studio's: whoever the Studio refuses (D157: a staff-only sign-in, anyone
  // without a role at this venue) reads nothing of it either.
  const viewer = venuePersonOf(person)
  const venue = await getVenue(organization.id, ids.venueId)
  if (venue === null || !(await opensScreenAt(viewer, venue, 'studio'))) return 'not_allowed'
  const signIn = {
    tenantId: organization.id,
    userId: user.id,
    sessionId,
    venueId: ids.venueId,
    facts,
  }
  const { actor } = await personRecord(signIn)
  return {
    scope: {
      pool: getPool(),
      tenantId: organization.id,
      ...ids,
      see,
      // Every venue marks, a POS venue included (D147, which decided what D124 §6 left open):
      // the mark is the cautious direction, so where the menu comes from does not matter. An
      // item the POS itself has off sale still shows no button at all — that is `offSale`.
      canMarkSoldOut: await marksSoldOutInStudio(viewer, venue),
    },
    services: {
      store: await getAssetStore(),
      userNames: (userIds) => userNames(organization.id, userIds),
    },
    actor: { userId: user.id, account: actor, authority: await menuAuthorityOf(signIn) },
  }
}

/** Runs a save and revalidates the venue page when it changed something. */
async function save(
  ids: z.infer<typeof Ids>,
  person: Person,
  see: Can<'menu.see'>,
  run: (session: Session) => Promise<SheetResult>,
): Promise<SheetResult> {
  try {
    const opened = await session(ids, person, see)
    if (typeof opened === 'string') return { ok: false, error: opened }
    const result = await run(opened)
    if (result.ok) revalidateVenueScreens(ids.venueId)
    return result
  } catch (error) {
    // A redirect (not signed in) must reach Next.js; anything else is logged without its values.
    if (error instanceof Error && 'digest' in error) throw error
    if (refusedPermission(error)) return { ok: false, error: 'not_allowed' }
    logError('item_sheet_action_failed', error)
    return { ok: false, error: 'failed' }
  }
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

/** A refused read answers null; a failed one still throws, so the panel says so and can retry. */
function unread(why: readonly Refusal[]): null {
  if (why.includes('failed')) throw new Error('item_sheet_read_failed')
  return null
}

const LoadRequest = z.strictObject(Item)
const HistoryRequest = z.strictObject({ ...Item, before: z.int().positive().optional() })

/**
 * The data of the item sheet; null when the item is not in this venue of the person's tenant, or
 * the menu named is not one of the venue's menus in use.
 */
export const loadItemSheetAction = action(
  {
    permission: 'menu.see',
    input: LoadRequest,
    venue: venueOf,
    refused: (why): ItemSheetData | null => unread(why),
    event: 'item_sheet_action_failed',
  },
  async ({ input, person, can }): Promise<ItemSheetData | null> => {
    const ids = idsOf(input.target as SheetTarget, input.itemId)
    if (!ids.success) return null
    const opened = await session(ids.data, person, can)
    if (typeof opened === 'string') return null
    return loadItemSheet(opened.scope, opened.services)
  },
)

const NO_HISTORY: HistoryPage = { entries: [], nextBefore: null }

/** The next page of the item's history, newest first (`before` = the last `seq` already shown). */
export const loadItemHistoryAction = action(
  {
    permission: 'menu.see',
    input: HistoryRequest,
    venue: venueOf,
    refused: (why): HistoryPage | null => unread(why),
    event: 'item_sheet_action_failed',
  },
  async ({ input, person, can }): Promise<HistoryPage | null> => {
    const ids = idsOf(input.target as SheetTarget, input.itemId)
    if (!ids.success) return NO_HISTORY
    const opened = await session(ids.data, person, can)
    if (typeof opened === 'string') return NO_HISTORY
    return loadHistory(opened.scope, opened.services, input.before)
  },
)

// One Save writes fields of several permissions, and the wrapper names one: the one every editor of
// the menu holds. Core asks what each change needs, inside its own transaction.

/** True when the person may write each of the steps' fields, in some language. */
async function mayWrite(
  person: Person,
  venueId: string,
  steps: z.output<typeof UndoSteps>,
): Promise<boolean> {
  const viewer = venuePersonOf(person)
  for (const { fieldKey } of steps) {
    // Any two languages ask for the main one's permission and the others': a step names neither.
    const keys = [...itemFieldKeys(fieldKey, 'bg_BG'), ...itemFieldKeys(fieldKey, 'bg_BG', 'en_US')]
    const held = await Promise.all(keys.map((key) => holdsOrIsTeam(viewer, venueId, key)))
    if (keys.length > 0 && !held.includes(true)) return false
  }
  return true
}

/** One Save of the item panel: everything changed, as one change set (#1369). */
export const saveItemAction = action(
  {
    permission: 'menu.see',
    input: SaveRequest,
    venue: venueOf,
    refused,
    event: 'item_sheet_action_failed',
  },
  async ({ input, person, can }): Promise<SheetResult> => {
    const ids = idsOf(input.target as SheetTarget, input.itemId)
    if (!ids.success) return BAD_REQUEST
    return save(ids.data, person, can, ({ scope, services, actor }) =>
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
  async ({ input, person, can }): Promise<SheetResult> => {
    const ids = idsOf(input.target as SheetTarget, input.itemId)
    if (!ids.success) return BAD_REQUEST
    // Before an Undo reads what the item holds: somebody who may write none of the fields it names
    // is refused, not told the item has changed. Core asks again, change by change.
    if (!(await mayWrite(person, ids.data.venueId, input.steps))) {
      return { ok: false, error: 'not_allowed' }
    }
    return save(ids.data, person, can, ({ scope, services, actor }) =>
      undoItemSave(scope, services, actor, input.steps),
    )
  },
)
