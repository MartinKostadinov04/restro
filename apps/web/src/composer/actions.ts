'use server'

// The composer's writes. Each is a server action made with `action()`: it names its own permission
// (D212), and `perform` checks that the venue is theirs
// and that the menu it names is one of the venue's menus in use (the composer works on the menu in
// its URL, D88, brief S6), builds a manual change set (source `manual`,
// actor = the user, a fresh `jb_` job) from ./ops.ts or `@/server/composer/structure` and hands
// it to core's apply(): rule 1, no SQL here. Then it revalidates the venue page, so the client
// gets the fresh view in the same round trip. Every input is parsed with Zod first; ids are
// checked, never trusted.
//
// What each kind of venue may do (D66, D89, D90, D92): a hand-made venue creates, renames and
// deletes sections and items; a venue with a till moves and reorders, hides, creates and deletes
// its own sections, renames over the till's text, and never creates or deletes an item or deletes
// a section of the till (`till_venue`, `till_section`).

import {
  type Access,
  type ChangeSet,
  type ChangeSetOp,
  CurrencySchema,
  idSchema,
  isTillSource,
  LOCALES,
  LocaleSchema,
  type LocalizedText,
  mergeDocumentParts,
  type NodeId,
  newId,
  SECTION_LAYOUTS,
  SortKeySchema,
  venueLanguages,
} from '@restro/core'
import {
  ApplyError,
  apply,
  HELD_NEW_ACTOR,
  heldNewItemOps,
  itemsOfVenue,
  loadMenuDocument,
  loadUnplacedItems,
  showedHeldNew,
} from '@restro/core/apply'
import { z } from 'zod'
import { parseMoneyInput } from '@/fields/money-input'
import { action } from '@/server/action'
import { menuInUse } from '@/server/composer/menu'
import {
  deleteSectionPlan,
  isTillLinked,
  type NodeNames,
  renamePlan,
  sectionUndoOps,
} from '@/server/composer/structure'
import { getPool } from '@/server/db'
import type { UndoStep } from '@/server/item-sheet/plan'
import { logError } from '@/server/log'
import {
  menuAuthorityOf,
  putBackAsNewAuthorityOf,
  refusedPermission,
} from '@/server/menu-authority'
import { getNodeBasics, isNodeInMenu } from '@/server/menus'
import { personRecord } from '@/server/restro-record'
import { revalidateVenueScreens } from '@/server/revalidate-venue'
import { requireTenant } from '@/server/session'
import { getVenue, venueHasTill } from '@/server/venues'

import { type ActionResult, refused } from './action-result'
import {
  createItemOps,
  createSectionOps,
  moveItemsOps,
  moveSectionOps,
  placeItemOps,
  restoreItemOps,
  restoreSectionOps,
  setItemHiddenOps,
  setSectionHiddenOps,
} from './ops'

const nodeId = idSchema('nd')
const venueIdSchema = idSchema('vn')
const Keys = z.array(z.strictObject({ id: nodeId, key: SortKeySchema })).max(2000)
/** Text per language, as a person types it: a title or a name. */
const Text = z.partialRecord(LocaleSchema, z.string().trim().min(1).max(120))

/** Names as they are stored: compared, never written. */
const StoredNames = z.partialRecord(LocaleSchema, z.string())

/** Every composer write names the venue and the menu it works on. */
const Scope = { venueId: venueIdSchema, menuId: nodeId }

const PlaceItemInput = z.strictObject({
  ...Scope,
  itemId: nodeId,
  fromSectionId: nodeId.nullable(),
  toSectionId: nodeId.nullable(),
  keys: Keys,
})
const MoveItemsInput = z.strictObject({
  ...Scope,
  fromSectionId: nodeId.nullable(),
  toSectionId: nodeId.nullable(),
  place: Keys,
  remove: z.array(nodeId).max(2000),
})
const MoveSectionInput = z.strictObject({
  ...Scope,
  sectionId: nodeId,
  parentId: nodeId.nullable(),
  keys: Keys,
})
const CreateSectionInput = z.strictObject({
  ...Scope,
  id: nodeId,
  parentId: nodeId.nullable(),
  title: Text,
  sortKey: SortKeySchema,
})
const CreateItemInput = z.strictObject({
  ...Scope,
  id: nodeId,
  sectionId: nodeId.nullable(),
  name: Text,
  // The price as the person typed it ("4.50" or "4,50"); core's money module converts it.
  price: z.string().max(12).optional(),
  sortKey: SortKeySchema,
})
const SetItemHiddenInput = z.strictObject({
  ...Scope,
  itemId: nodeId,
  hidden: z.boolean(),
  /** Hide it again as new from the POS and not shown yet (the Undo of showing such an item). */
  held: z.literal(true).optional(),
  /** Hide it again by its ordering setting (the Undo of showing it, #1370). */
  setting: z.enum(['alone', 'also']).optional(),
})
const SetSectionHiddenInput = z.strictObject({ ...Scope, sectionId: nodeId, hidden: z.boolean() })
/** Languages whose own text goes (the Undo of a rename that added one), none of them also in the text. */
const ClearLocales = z.array(LocaleSchema).max(8).optional()
/** Any language we know: a mark in one the venue no longer lists is answered too. */
const AnsweredLocales = z.array(LocaleSchema).max(LOCALES.length).optional()
const RenameSectionInput = z.strictObject({
  ...Scope,
  sectionId: nodeId,
  title: Text,
  clear: ClearLocales,
  /** The names as the person's screen showed them (#1370). */
  loaded: z.strictObject({ own: StoredNames, pos: StoredNames }).optional(),
  keep: AnsweredLocales,
  take: AnsweredLocales,
})
const UndoSectionNamesInput = z.strictObject({
  ...Scope,
  sectionId: nodeId,
  steps: z
    .array(
      z.strictObject({
        fieldKey: z.literal('title'),
        layer: z.enum(['manual', 'override']),
        before: StoredNames.nullable(),
        beforeBasis: StoredNames.nullable(),
        after: StoredNames.nullable(),
      }),
    )
    .min(1)
    .max(2),
})
const SectionInput = z.strictObject({ ...Scope, sectionId: nodeId })
const SetSectionLayoutInput = z.strictObject({
  ...Scope,
  sectionId: nodeId,
  layout: z.enum(SECTION_LAYOUTS),
})
const ItemInput = z.strictObject({ ...Scope, itemId: nodeId })
const RestoreItemInput = z.strictObject({ ...Scope, itemId: nodeId, hidden: z.boolean() })
const RestoreSectionInput = z.strictObject({
  ...Scope,
  /** The section the delete was asked for, and the sections that went with it. */
  sections: z
    .array(z.strictObject({ id: nodeId, hidden: z.boolean() }))
    .min(1)
    .max(200),
  /** The section the first one sat under (`null` = the menu). */
  parentId: nodeId.nullable(),
  placements: z
    .array(z.strictObject({ itemId: nodeId, sectionId: nodeId, sortKey: SortKeySchema }))
    .max(5000),
})
const RenameItemInput = z.strictObject({
  ...Scope,
  itemId: nodeId,
  name: Text,
  clear: ClearLocales,
})

/** What a build step gets: who and where. */
interface Context {
  readonly tenantId: string
  readonly venueId: string
  readonly menuId: NodeId
  readonly defaultLocale: string
  readonly enabledLocales: readonly string[]
  /** The venue's currency (`EUR`): prices typed in this venue are in it. */
  readonly currency: string
}

const INVALID: ActionResult = { ok: false, error: 'invalid' }
const NOT_FOUND: ActionResult = { ok: false, error: 'not_found' }
const NOT_ALLOWED: ActionResult = { ok: false, error: 'not_allowed' }
const TILL_VENUE: ActionResult = { ok: false, error: 'till_venue' }
const TILL_SECTION: ActionResult = { ok: false, error: 'till_section' }
/** Nothing to change: the request is fine and the menu already says so. */
const UNCHANGED: ActionResult = { ok: true }

/** What an intent builds: the ops to apply, perhaps with the steps that take them back. */
type Built =
  | ChangeSetOp[]
  | { readonly ops: ChangeSetOp[]; readonly undo: readonly UndoStep[] }
  | ActionResult
  | null

/** The answer for a write over something changed since it was loaded (#1370). */
function stale(venueId: string): ActionResult {
  revalidateVenueScreens(venueId)
  return { ok: false, error: 'stale' }
}

/**
 * Runs one composer intent: checks the venue and its menu, builds the ops, applies them as one
 * atomic manual change set, and refreshes the page. `build` returns null for a request that makes
 * no sense (the intent is refused as invalid), or an answer of its own (an `ActionResult`: a
 * refusal, or `UNCHANGED`). The wrapper refused whoever lacks the action's permission, and core
 * asks again, change by change, inside its own transaction.
 */
async function perform(
  scope: { readonly venueId: string; readonly menuId: string },
  /** What the wrapper read of the person. */
  access: Access,
  build: (context: Context) => Promise<Built> | Built,
  /** Recorded as Restro's own hiding instead of the person's change (`HELD_NEW_ACTOR`). */
  { asNew = false }: { readonly asNew?: boolean } = {},
): Promise<ActionResult> {
  try {
    const { organization, user, sessionId } = await requireTenant()
    const venue = await getVenue(organization.id, scope.venueId)
    if (!venue) return NOT_FOUND
    // The menu the composer shows: one of this venue's menus in use (never a binned one, another
    // venue's or another organisation's).
    const signIn = { tenantId: organization.id, userId: user.id, sessionId, venueId: venue.id }
    const see = access.check('menu.see', { venueId: venue.id })
    if (see === null) return NOT_ALLOWED
    const menuId = await menuInUse(see, scope.menuId)
    if (!menuId) return NOT_FOUND
    const languages = venueLanguages(venue)
    const built = await build({
      tenantId: organization.id,
      venueId: venue.id,
      menuId,
      defaultLocale: languages.main,
      enabledLocales: languages.listed,
      currency: venue.currency,
    })
    if (built === null) return INVALID
    if ('ok' in built) return built
    const ops = Array.isArray(built) ? built : built.ops
    const undo = Array.isArray(built) ? undefined : built.undo
    if (ops.length === 0) return INVALID

    const { actor } = await personRecord(signIn)
    const authority = await (asNew ? putBackAsNewAuthorityOf : menuAuthorityOf)(signIn)
    const changeSet: ChangeSet = {
      id: newId('cs'),
      source: 'manual',
      jobId: newId('jb'),
      actor: asNew ? HELD_NEW_ACTOR : actor,
      observedAt: new Date().toISOString(),
      ops,
    }
    try {
      await apply(getPool(), organization.id, changeSet, authority, { atomic: true })
    } catch (error) {
      if (refusedPermission(error)) return NOT_ALLOWED
      if (error instanceof ApplyError) {
        if (error.code === 'change_set_rejected') {
          // Changed between this action's read and its write (#1370).
          if (error.rejected.every((rejection) => rejection.code === 'stale_value')) {
            return stale(venue.id)
          }
          const codes = error.rejected.map((rejection) => rejection.code).join(',')
          logError('composer_change_rejected', new Error(`rejected: ${codes}`))
          return { ok: false, error: 'rejected' }
        }
        return INVALID
      }
      throw error
    }
    revalidateVenueScreens(venue.id)
    return { ok: true, ...(undo === undefined ? {} : { undo }) }
  } catch (error) {
    // redirect() and notFound() are control flow, not failures.
    if (error instanceof Error && 'digest' in error) throw error
    logError('composer_action_failed', error)
    return { ok: false, error: 'failed' }
  }
}

/** True when every section given (nulls skipped) is a section of this menu. */
async function inMenu(context: Context, ...ids: readonly (NodeId | null)[]): Promise<boolean> {
  for (const id of ids) {
    if (id !== null && !(await isNodeInMenu(context.tenantId, context.menuId, id))) return false
  }
  return true
}

/** True when the item is one of this venue's: the tenant's rows are all the database hides (RR-72). */
async function ofVenue(context: Context, itemId: NodeId): Promise<boolean> {
  return allOfVenue(context, [itemId])
}

/** True when every item given is one of this venue's (RR-72; a forged reorder key included). */
async function allOfVenue(context: Context, itemIds: readonly NodeId[]): Promise<boolean> {
  const unique = [...new Set(itemIds)]
  const ours = await itemsOfVenue(getPool(), context.tenantId, context.venueId, unique)
  return unique.every((id) => ours.has(id))
}

/** A live (not deleted) section of this menu, or false. */
async function liveSection(context: Context, sectionId: NodeId): Promise<boolean> {
  const node = await getNodeBasics(context.tenantId, sectionId)
  if (node?.type !== 'section' || node.status === 'archived') return false
  return inMenu(context, sectionId)
}

/** The menu's document with its Unsorted items: everything the composer shows of it. */
async function composerDocument(context: Context) {
  const pool = getPool()
  const [doc, unplaced] = await Promise.all([
    loadMenuDocument(pool, context.tenantId, context.menuId),
    loadUnplacedItems(pool, context.tenantId, context.menuId),
  ])
  return mergeDocumentParts(doc, unplaced)
}

/** Puts an item in a section (or reorders it there), and takes it out of the section it left. */
export const placeItemAction = action(
  {
    permission: 'menu.item_place',
    input: PlaceItemInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, ...move } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await inMenu(context, move.fromSectionId, move.toSectionId))) return null
      // Every key is written as a placement, so every key's item must be this venue's, not only
      // the one being moved (screen review 11-18, S27).
      const itemIds = [move.itemId, ...move.keys.map((entry) => entry.id)]
      if (!(await allOfVenue(context, itemIds))) return NOT_FOUND
      return placeItemOps(move)
    })
  },
)

/** Moves a section under another (or to the top level) and/or to a new place among its siblings. */
export const moveSectionAction = action(
  {
    permission: 'menu.section_move',
    input: MoveSectionInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, ...move } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await inMenu(context, move.sectionId, move.parentId))) return null
      // A key from another menu is refused by apply()'s own root check (S27; attack-table).
      return moveSectionOps({ ...move, menuId: context.menuId })
    })
  },
)

/** Creates a curated section (no till counterpart), titled in the venue's languages. */
export const createSectionAction = action(
  {
    permission: 'menu.section_add',
    input: CreateSectionInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, ...section } = input
    return perform({ venueId, menuId }, access, async (context) => {
      const title = section.title as LocalizedText
      // A new section needs a title in the venue's main language, and only in listed languages.
      const keys = Object.keys(title)
      if (!title[context.defaultLocale as keyof LocalizedText]) return null
      if (keys.some((locale) => !context.enabledLocales.includes(locale))) return null
      if (!(await inMenu(context, section.parentId))) return null
      // The id is the client's: a new section, never an existing node. apply() treats a repeated
      // createNode under the same parent as done, and the title after it would overwrite that
      // section's (screen review 11-18, S28). Another organisation's id is hidden by RLS here and
      // stopped by the nodes primary key in apply().
      if (await getNodeBasics(context.tenantId, section.id)) return null
      return createSectionOps({ ...section, menuId: context.menuId, title })
    })
  },
)

/**
 * Creates an item by hand: its name per language, an optional price and its
 * place at the end of a section (or none: it starts in Unsorted). It has no till link, so it is
 * display-only and stays off the ordering path (rule 5). The price arrives as the text the
 * person typed and is converted by core's money module (rule 8), never as a float.
 */
export const createItemAction = action(
  {
    permission: 'menu.item_add',
    input: CreateItemInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, ...item } = input
    return perform({ venueId, menuId }, access, async (context) => {
      // A venue with a till gets its items from the till only (D66): hand-made items cannot reach
      // the POS. One check, here; a later setting for display-only items on a till venue flips it.
      if (await venueHasTill(context.tenantId, context.venueId)) return TILL_VENUE
      // The id is the client's: a new item, never an existing node (apply() would treat a repeated
      // createNode as done and go on to overwrite that node's name and price).
      if (await getNodeBasics(context.tenantId, item.id)) return null
      const name = item.name as LocalizedText
      // A new item needs a name in the venue's main language, and only in listed languages.
      if (!name[context.defaultLocale as keyof LocalizedText]) return null
      if (Object.keys(name).some((locale) => !context.enabledLocales.includes(locale))) return null

      const currency = CurrencySchema.safeParse(context.currency)
      if (!currency.success) return null
      const price =
        item.price === undefined ? undefined : parseMoneyInput(item.price, currency.data)
      if (price === 'invalid') return null

      // The section must be a live section of THIS menu: an id from another menu (or another
      // venue's) is refused, never trusted.
      if (item.sectionId !== null && !(await liveSection(context, item.sectionId))) return null
      return createItemOps({
        id: item.id,
        sectionId: item.sectionId,
        name,
        price: price ?? null,
        sortKey: item.sortKey,
      })
    })
  },
)

/**
 * Hides or shows an item. Showing clears the builder's own hide only: an item that the till hides
 * stays hidden whatever is sent here (rule 5), so a forged request cannot un-hide it.
 */
export const setItemHiddenAction = action(
  {
    permission: 'menu.item_hide',
    input: SetItemHiddenInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access, person }): Promise<ActionResult> => {
    const { venueId, menuId, itemId, hidden, held, setting } = input
    // The server decides whether the hide is held: only the Undo of showing a held item is.
    const signIn = {
      tenantId: person.organization.id,
      userId: person.user.id,
      sessionId: person.sessionId,
    }
    const asNew =
      hidden &&
      held === true &&
      (await showedHeldNew(getPool(), signIn.tenantId, itemId, (await personRecord(signIn)).actor))
    return perform(
      { venueId, menuId },
      access,
      async (context) => {
        const node = await getNodeBasics(context.tenantId, itemId)
        if (node?.type !== 'item' || node.status === 'archived') return null
        if (!(await ofVenue(context, itemId))) return NOT_FOUND
        // The hide as the sync writes it: who wrote it is what marks the item as new (D75).
        if (asNew) {
          return [
            ...heldNewItemOps([itemId]),
            ...(setting
              ? setItemHiddenOps({ itemId, hidden, status: node.status, setting: 'alone' })
              : []),
          ]
        }
        // Showing clears a stored "hidden" ordering setting with the rest (#1370): read here, never
        // taken from the screen.
        const settingScopes = hidden
          ? []
          : (await loadMenuDocument(getPool(), context.tenantId, context.menuId)).values
              .filter(
                (row) =>
                  row.nodeId === itemId &&
                  row.fieldKey === 'order_mode' &&
                  row.layer === 'manual' &&
                  row.value === 'hidden',
              )
              .map((row) => row.scope)
        return setItemHiddenOps({
          itemId,
          hidden,
          status: node.status,
          settingScopes,
          ...(setting ? { setting } : {}),
        })
      },
      { asNew },
    )
  },
)

/** Hides or shows a section (its status). */
export const setSectionHiddenAction = action(
  {
    permission: 'menu.section_hide',
    input: SetSectionHiddenInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, sectionId, hidden } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await liveSection(context, sectionId))) return null
      return setSectionHiddenOps({ sectionId, hidden })
    })
  },
)

/**
 * Lays a section out as a vertical list or a horizontal row (D92: the guest page draws a
 * horizontal section as its strip). Ours on every venue, for its own sections and the till's.
 */
export const setSectionLayoutAction = action(
  {
    permission: 'menu.section_layout',
    input: SetSectionLayoutInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, sectionId, layout } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await liveSection(context, sectionId))) return null
      return [
        {
          op: 'setField',
          node: { id: sectionId },
          fieldKey: 'layout',
          layer: 'manual',
          scope: 'master',
          value: layout,
        },
      ]
    })
  },
)

/**
 * Renames a section in the languages given. A section of the venue's own gets our title; a
 * section that mirrors the till's category gets our name over the till's (the dictionary of a POS
 * venue, D90, D91), which a later sync never overwrites.
 */
export const renameSectionAction = action(
  {
    permission: 'menu.section_name',
    alternative: 'menu.item_translate',
    input: RenameSectionInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, sectionId, title, clear, loaded, keep, take } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await liveSection(context, sectionId))) return null
      const plan = renamePlan({
        doc: await loadMenuDocument(getPool(), context.tenantId, context.menuId),
        nodeId: sectionId,
        nodeType: 'section',
        venueId: context.venueId,
        text: title as LocalizedText,
        ...(clear === undefined ? {} : { clear }),
        ...(loaded === undefined ? {} : { loaded: loaded as NodeNames }),
        ...(keep === undefined ? {} : { keep }),
        ...(take === undefined ? {} : { take }),
        languages: context.enabledLocales,
      })
      // The page is read again, so the person sees what is there now.
      if (!plan.ok && plan.stale) return stale(context.venueId)
      if (!plan.ok) return null
      if (plan.ops.length === 0) return UNCHANGED
      return plan.undo === undefined ? plan.ops : { ops: plan.ops, undo: plan.undo }
    })
  },
)

/** Takes back the answers given about a section's names, with the references they had (#1370). */
export const undoSectionNamesAction = action(
  {
    permission: 'menu.section_name',
    alternative: 'menu.item_translate',
    input: UndoSectionNamesInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, sectionId, steps } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await liveSection(context, sectionId))) return null
      const doc = await loadMenuDocument(getPool(), context.tenantId, context.menuId)
      return sectionUndoOps(doc, sectionId, `venue:${context.venueId}`, steps)
    })
  },
)

/** Moves several items from one section to another, or back: all of them or none (#1450). */
export const moveItemsAction = action(
  {
    permission: 'menu.item_place',
    input: MoveItemsInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, ...move } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await inMenu(context, move.fromSectionId, move.toSectionId))) return null
      const itemIds = [...move.place.map((entry) => entry.id), ...move.remove]
      if (!(await allOfVenue(context, itemIds))) return NOT_FOUND
      return moveItemsOps(move)
    })
  },
)

/**
 * Deletes a section: it and the sections under it leave the menu, and their
 * items go to Unsorted unless they are placed elsewhere; the history keeps the record (rule 2).
 * A section that mirrors a category of the till is only ever hidden (`till_section`, D92).
 */
export const deleteSectionAction = action(
  {
    permission: 'menu.section_delete',
    input: SectionInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, sectionId } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (!(await liveSection(context, sectionId))) return null
      const plan = deleteSectionPlan(
        await loadMenuDocument(getPool(), context.tenantId, context.menuId),
        sectionId,
      )
      if (!plan.ok) return plan.error === 'till_section' ? TILL_SECTION : null
      return plan.ops
    })
  },
)

/**
 * An item of a venue without a till that this menu shows (placed in it, or in its Unsorted), or a
 * refusal: a venue with a till keeps its items as the till has them (`till_venue`, D66, D89).
 */
async function handMadeItem(context: Context, itemId: NodeId) {
  if (await venueHasTill(context.tenantId, context.venueId)) return TILL_VENUE
  const node = await getNodeBasics(context.tenantId, itemId)
  if (node?.type !== 'item' || node.status === 'archived') return null
  const doc = await composerDocument(context)
  if (!doc.nodes.some((candidate) => candidate.id === itemId)) return null
  if (doc.links.some((link) => link.nodeId === itemId && isTillSource(link.source))) return null
  return doc
}

/**
 * Renames an item made by hand, in the languages given (a venue without a till, D89). An item
 * of the till is named in its sheet, over the till's text.
 */
export const renameItemAction = action(
  {
    permission: 'menu.item_name',
    alternative: 'menu.item_translate',
    input: RenameItemInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, itemId, name, clear } = input
    return perform({ venueId, menuId }, access, async (context) => {
      const doc = await handMadeItem(context, itemId)
      if (doc === null || !('nodes' in doc)) return doc
      const plan = renamePlan({
        doc,
        nodeId: itemId,
        nodeType: 'item',
        venueId: context.venueId,
        text: name as LocalizedText,
        ...(clear === undefined ? {} : { clear }),
        languages: context.enabledLocales,
      })
      if (!plan.ok) return null
      return plan.ops.length === 0 ? UNCHANGED : plan.ops
    })
  },
)

/**
 * Deletes an item made by hand (a venue without a till, D89): it leaves every
 * menu and the admin (status `archived`); the history keeps the record (rule 2).
 */
export const deleteItemAction = action(
  {
    permission: 'menu.item_delete',
    input: ItemInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, itemId } = input
    return perform({ venueId, menuId }, access, async (context) => {
      const doc = await handMadeItem(context, itemId)
      if (doc === null || !('nodes' in doc)) return doc
      return [{ op: 'setNodeStatus', node: { id: itemId }, status: 'archived' }]
    })
  },
)

/** A refusal for an Undo that finds the thing no longer as the delete left it. */
const STALE: ActionResult = { ok: false, error: 'stale' }

/**
 * Takes a deleted item back (the Undo of "Delete item"): only an item that is still deleted, in a
 * venue without a till (the only place a delete is allowed, D89). An item that is not deleted any
 * more is left as it is: `stale`, never written over.
 */
export const restoreItemAction = action(
  {
    permission: 'menu.item_delete',
    input: RestoreItemInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, itemId, hidden } = input
    return perform({ venueId, menuId }, access, async (context) => {
      if (await venueHasTill(context.tenantId, context.venueId)) return TILL_VENUE
      const node = await getNodeBasics(context.tenantId, itemId)
      if (node?.type !== 'item') return null
      if (!(await ofVenue(context, itemId))) return NOT_FOUND
      if (node.status !== 'archived') return STALE
      return restoreItemOps({ itemId, hidden })
    })
  },
)

/**
 * Takes a deleted section, and the sections that went with it, back (the Undo of "Delete
 * section"), with the placements the delete removed. Every section named must still be deleted,
 * and the section it sat under must still be there; every item named must be a live item of the
 * menu. Anything else is `stale`: nothing is written.
 */
export const restoreSectionAction = action(
  {
    permission: 'menu.section_delete',
    input: RestoreSectionInput,
    venue: (input) => input.venueId,
    refused,
    event: 'composer_action_failed',
  },
  async ({ input, access }): Promise<ActionResult> => {
    const { venueId, menuId, sections, parentId, placements } = input
    return perform({ venueId, menuId }, access, async (context) => {
      const ids = sections.map((section) => section.id)
      if (new Set(ids).size !== ids.length) return null
      // Everything below is read from the menu's own document, never from what the client says.
      const doc = await composerDocument(context)
      const byId = new Map(doc.nodes.map((node) => [node.id, node]))
      for (const id of ids) {
        const node = byId.get(id)
        if (node?.type !== 'section') return null
        if (node.status !== 'archived') return STALE
      }
      // The first section is the one that was deleted; the others went with it, each under one of
      // the list (so no other deleted section is brought back by the way).
      const [top, ...rest] = ids
      if (top === undefined) return null
      for (const id of rest) {
        const parent = byId.get(id)?.parentId ?? null
        if (parent === null || !ids.includes(parent)) return null
      }
      if (byId.get(top)?.parentId !== (parentId ?? context.menuId)) return null
      if (parentId !== null) {
        const parent = byId.get(parentId)
        if (parent?.type !== 'section' || parent.status === 'archived') return STALE
      }
      // A section that mirrors a category of the till is not ours to bring back (D92, rule 6).
      if (ids.some((id) => isTillLinked(doc, id))) return TILL_SECTION
      if (placements.some((placement) => !ids.includes(placement.sectionId))) return null
      const itemIds = [...new Set(placements.map((placement) => placement.itemId))]
      if (!(await allOfVenue(context, itemIds))) return NOT_FOUND
      // A live item of this menu: one deleted meanwhile is not placed back into a section.
      const live = (id: NodeId) => {
        const node = byId.get(id)
        return node?.type === 'item' && node.status !== 'archived'
      }
      if (!itemIds.every(live)) return STALE
      return restoreSectionOps({ sections, placements })
    })
  },
)
