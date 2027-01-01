// "Fill in from a file" (D208, D220): the writers behind Save and Undo. One upload is a run, a
// `job_runs` row of kind `enrichment`; each item or section it fills in is one atomic change set for
// apply(), carrying the run's `jb_` id; an Undo is a run of its own (`enrichment_undo`) that puts
// back, one by one, what the changelog says the run wrote. Below, "item" is either of the two. The
// names of an item's options are written on the options, and are a part of their item everywhere here.
//
// What somebody may not change is left out of both, value by value and a text language by language
// (`writePermitted`): apply() refuses a change set whole, and the rest of the item must still go in.
//
// What keeps a person's texts from landing where they were not meant:
// - every step takes the tenant's document lock and then asks whether the run is still open, in the
//   transaction that writes. Undo closes the run first, so whatever a batch still in flight wrote
//   before that is seen by Undo, and whatever comes after it writes nothing;
// - what is written is planned under that lock, over the values the item holds then, so nothing (a
//   sync, another person, another batch) can slip in between the plan and the write;
// - an item the run already wrote is answered from the changelog and not written again, so a batch
//   may be sent twice;
// - Undo touches a value only while it still holds what the run last wrote there.
//
// Which item a row is about and what its cells become is the web app's (`apps/web/src/server/fill`).
// `job_runs` holds our ids and counts only: no name, text or file name (D190).

import {
  assets,
  type DbPool,
  events,
  fieldValues,
  type JobRunDetails,
  jobRuns,
  menus,
  nodes,
  sourceLinks,
  withTenant,
} from '@restro/db'
import { type WriteTx, withTenantWrite } from '@restro/db/write'
import { and, asc, eq, gt, inArray, like, ne, or, type SQL, sql } from 'drizzle-orm'

import type { AnyOf, Authority, Can } from '../access'
import { parseAssetVariants } from '../asset-variants'
import { type AttributeKey, isAttributeKey } from '../attributes'
import {
  type Actor,
  type ChangeSetOp,
  type ClearField,
  type FieldWrite,
  type Layer,
  type Scope,
  type Source,
  tillSource,
} from '../change-set'
import type { MenuDocument } from '../document/types'
import { FILL_KINDS, type FillKind } from '../fill-kinds'
import { canonicalJson } from '../hash'
import { isId, type NodeId, newId } from '../ids'
import { LOCALES, type Locale, type LocalizedText } from '../locales'
import type { NodeType } from '../node-types'
import { CHANGE_LOG_DAYS, cutoff } from '../purge'
import { findField } from '../template'
import { VENUE_MENU_TEMPLATE } from '../templates/venue-menu'
import {
  ApplyError,
  type ApplyResult,
  applyInTransaction,
  mayApply,
  notAllowed,
  requireVenue,
} from './apply'
import { lockTenantDocument } from './lock'
import { placeOf } from './place-check'
import { lockLiveVenue, venueRefusalText } from './venue-lock'

/** What a row of an upload is about. */
const ROW_TYPES: readonly NodeType[] = ['item', 'section']

/** What an upload may fill in: items with their options, and sections. */
const FILLED_TYPES: readonly NodeType[] = [
  ...new Set(FILL_KINDS.filter((kind: FillKind) => kind.fields.length > 0).map((kind) => kind.of)),
]

/** The `job_runs.kind` of an upload and of the Undo of one. */
const RUN_KIND = 'enrichment'
const UNDO_KIND = 'enrichment_undo'

/**
 * The most items one upload may mean to change, as many as a list has rows; and as many sections
 * beside them.
 */
export const MAX_ENRICHMENT_ITEMS = 2000
/** How many items one call of `undoEnrichmentRun` takes. */
export const ENRICHMENT_UNDO_BATCH = 25
/** Days an upload can be undone: Undo reads the changelog, which is erased a day later (D96). */
export const ENRICHMENT_UNDO_DAYS = CHANGE_LOG_DAYS - 1
/** How many uploads the list of a menu holds. */
const LISTED_RUNS = 20

/** The menu a run is for. */
export interface EnrichmentScope {
  readonly venueId: string
  readonly menuId: string
}

/** Why nothing was done at all. */
export type EnrichmentError =
  | 'invalid_input'
  | 'unknown_venue'
  /** The venue was deleted (D76). */
  | 'venue_archived'
  /** This menu has no such upload. */
  | 'unknown_run'
  /** Undo: the upload is older than `ENRICHMENT_UNDO_DAYS`. */
  | 'too_old'
  /** Undo: an Undo of the upload has finished, and left nothing its person may not change. */
  | 'already_undone'

interface Refused {
  readonly ok: false
  readonly error: EnrichmentError
  readonly reason: string
}

const refuse = (error: EnrichmentError, reason: string): Refused => ({ ok: false, error, reason })

/** Runs one step for a live venue of the tenant, under the document lock. */
async function inVenue<T>(
  pool: DbPool,
  tenantId: string,
  { venueId, menuId }: EnrichmentScope,
  run: (tx: WriteTx) => Promise<T | Refused>,
): Promise<T | Refused> {
  if (!isId('vn', venueId)) return refuse('invalid_input', 'venueId must be a vn_ id')
  if (!isId('nd', menuId)) return refuse('invalid_input', 'menuId must be an nd_ id')
  return withTenantWrite(pool, tenantId, async (tx) => {
    await lockTenantDocument(tx, tenantId)
    const locked = await lockLiveVenue(tx, venueId)
    if (locked.refused !== null) {
      return refuse(
        locked.refused === 'venue_archived' ? 'venue_archived' : 'unknown_venue',
        venueRefusalText(venueId, locked.refused),
      )
    }
    return run(tx)
  })
}

/** Asks in the write's own transaction whether its author may fill in from a file at the venue. */
async function requireFill(
  tx: WriteTx,
  tenantId: string,
  input: { readonly venueId: string; readonly actor: Actor },
  authority: Authority<'fill' | 'fill_undo'>,
  what: string,
): Promise<void> {
  const stated = { tenantId, source: 'manual', actor: input.actor }
  const asks: AnyOf[] = [[{ key: 'menu.fill_from_file', venueId: input.venueId }]]
  if ((await authority.check(tx, stated, asks)) === null) {
    throw notAllowed(`${what} here is not permitted`)
  }
}

/** The rows of `job_runs` of one kind for one menu of a venue. */
function runsOf({ venueId, menuId }: EnrichmentScope, kind: string): SQL | undefined {
  return and(
    eq(jobRuns.kind, kind),
    sql`${jobRuns.details} ->> 'venue_id' = ${venueId}`,
    sql`${jobRuns.details} #>> '{enrichment,menu_id}' = ${menuId}`,
  )
}

/**
 * Whether an Undo left nothing for somebody else: no item still holds a value its person may not
 * change. One that did is over but not final, so the upload can still be undone.
 */
const leftNothing = (details: SQL) =>
  sql<boolean>`jsonb_array_length(coalesce(${details} #> '{enrichment,not_allowed}', '[]')) = 0`

const undoes = (runId: string) => sql`${jobRuns.details} #>> '{enrichment,undoes}' = ${runId}`

async function openRun(
  tx: WriteTx,
  tenantId: string,
  { venueId, menuId }: EnrichmentScope,
  kind: string,
  about: { item_ids: string[] } | { undoes: string },
  startedAt: Date,
): Promise<string> {
  const id = newId('jb')
  const details: JobRunDetails = {
    notes: [],
    refused: [],
    venue_id: venueId,
    enrichment: { menu_id: menuId, ...about },
  }
  await tx.insert(jobRuns).values({ id, tenantId, kind, status: 'running', startedAt, details })
  return id
}

/** Closes a run that is still open. Its `details` stay as they are: Undo reads the item ids there. */
async function closeRun(tx: WriteTx, runId: string, now: Date): Promise<void> {
  await tx
    .update(jobRuns)
    .set({ status: 'completed', finishedAt: now })
    .where(and(eq(jobRuns.id, runId), eq(jobRuns.status, 'running')))
}

// --- Save ---------------------------------------------------------------------------------------

/** Opens the run of one upload, over the items and sections it means to change. */
export async function startEnrichmentRun(
  pool: DbPool,
  tenantId: string,
  input: EnrichmentScope & {
    readonly itemIds: readonly string[]
    readonly actor: Actor
    readonly now?: Date
  },
  authority: Authority<'fill'>,
): Promise<{ readonly ok: true; readonly runId: string } | Refused> {
  requireVenue(authority, input.venueId)
  const itemIds = [...new Set(input.itemIds)]
  if (itemIds.length === 0 || itemIds.length > 2 * MAX_ENRICHMENT_ITEMS) {
    return refuse(
      'invalid_input',
      `an upload changes 1 to ${2 * MAX_ENRICHMENT_ITEMS} items and sections`,
    )
  }
  if (!itemIds.every((id) => isId('nd', id))) {
    return refuse('invalid_input', 'an item id is an nd_ id')
  }
  return inVenue(pool, tenantId, input, async (tx) => {
    await requireFill(tx, tenantId, input, authority, 'filling in from a file')
    const [menu] = await tx
      .select({ id: menus.id })
      .from(menus)
      .where(and(eq(menus.id, input.menuId), eq(menus.venueId, input.venueId)))
    if (menu === undefined) return refuse('invalid_input', `no menu ${input.menuId} here`)
    const startedAt = input.now ?? new Date()
    const about = { item_ids: itemIds }
    return { ok: true, runId: await openRun(tx, tenantId, input, RUN_KIND, about, startedAt) }
  })
}

/** One value the run wrote on an item or an option of it, as the changelog has it; null = none. */
export interface EnrichmentChange {
  readonly nodeId: NodeId
  readonly fieldKey: string
  readonly oldValue: unknown
  readonly newValue: unknown
}

/** Why an item of an upload was left as it is. */
export type EnrichmentLeftOut =
  /** The run is closed: it was finished, undone, or left open too long. */
  | 'run_closed'
  /** The item is not one the run was opened for: Undo would never find it. */
  | 'not_in_run'
  /** The item was deleted since. */
  | 'item_gone'
  /** The item no longer holds what the person was shown. */
  | 'changed_since'
  /** The picture is not this organisation's, not stored, or has no phone sizes yet. */
  | 'picture_not_ready'
  /** apply() or the database refused a value, or the person may change none of them. */
  | 'refused'

/** What became of one item of an upload. */
export type EnrichmentOutcome =
  /** Written, now or by an earlier send of the same batch: what the run changed on it. */
  | {
      readonly kind: 'saved'
      readonly changes: readonly EnrichmentChange[]
      /** Something else of it was left out: this person may not change it. */
      readonly notAllowed?: true
    }
  /** Nothing of the row differs from what the item holds, or nothing of it can be used. */
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'left_out'; readonly reason: EnrichmentLeftOut }

/**
 * What an item holds, read under the lock: it and its options with their groups, their values (of
 * the master and the venue) and links.
 */
export type EnrichmentHeld = Pick<MenuDocument, 'nodes' | 'values' | 'links'>

/**
 * Plans an item's writes from what it holds now. Pure. Null = it no longer holds what the person
 * was shown, so nothing of it is written.
 */
export type EnrichmentPlanner = (
  held: EnrichmentHeld,
) => readonly (FieldWrite | ClearField)[] | null

/**
 * Fills in one item of an open run, all of it or nothing but for what this person may not change:
 * one transaction, under the document lock, that checks the run, reads the item, plans, checks the
 * picture and hands one change set to apply().
 */
export async function writeEnrichment(
  pool: DbPool,
  tenantId: string,
  input: EnrichmentScope & {
    readonly runId: string
    readonly itemId: NodeId
    readonly actor: Actor
    readonly now?: Date
  },
  authority: Authority<'fill'>,
  plan: EnrichmentPlanner,
): Promise<{ readonly ok: true; readonly outcome: EnrichmentOutcome } | Refused> {
  const { venueId, runId, itemId } = input
  requireVenue(authority, venueId)
  const answer = (outcome: EnrichmentOutcome) => ({ ok: true, outcome }) as const
  const leftOut = (reason: EnrichmentLeftOut) => answer({ kind: 'left_out', reason })
  const step = inVenue(pool, tenantId, input, async (tx) => {
    // Locked as well as read: the sweep of stuck runs closes without the document lock.
    const [run] = await tx
      .select({
        status: jobRuns.status,
        hasItem: sql<boolean>`${jobRuns.details} #> '{enrichment,item_ids}' ? ${itemId}`,
      })
      .from(jobRuns)
      .where(and(eq(jobRuns.id, runId), runsOf(input, RUN_KIND)))
      .for('share')
    if (run === undefined) return refuse('unknown_run', `this menu has no upload ${runId}`)
    if (run.status !== 'running') return leftOut('run_closed')
    if (!run.hasItem) return leftOut('not_in_run')

    const written = async () => {
      const changes = await tx
        .select({
          nodeId: sql<NodeId>`${events.nodeId}`,
          fieldKey: events.fieldKey,
          oldValue: events.oldValue,
          newValue: events.newValue,
        })
        .from(events)
        .where(and(inArray(events.nodeId, partsOf(tx, itemId)), eq(events.jobId, runId)))
        .orderBy(asc(events.seq))
      return changes.length === 0 ? null : ({ kind: 'saved', changes } as const)
    }
    const before = await written()
    if (before !== null) return answer(before)

    const [node] = await tx
      .select({ status: nodes.status })
      .from(nodes)
      .where(and(eq(nodes.id, itemId), inArray(nodes.nodeType, ROW_TYPES)))
    if (node === undefined || node.status === 'archived') return leftOut('item_gone')

    const held = await readHeld(tx, itemId, `venue:${venueId}` as Scope)
    const ops = plan(held)
    if (ops === null) return leftOut('changed_since')
    if (ops.length === 0) return answer({ kind: 'unchanged' })
    const parts = new Set<string>(held.nodes.map(({ id }) => id))
    if (ops.some((op) => !('id' in op.node) || !parts.has(op.node.id))) {
      throw new Error('an item of an upload was planned a write on another one')
    }
    if (!(await picturesReady(tx, ops, held))) return leftOut('picture_not_ready')
    let withheld: readonly string[] = []
    try {
      const write: SlotWriter = (part) =>
        applyInTransaction(tx, tenantId, part, authority, { atomic: true })
      const setOf = (part: readonly SlotWrite[]) => changeSetOf(input, runId, part)
      const done = await writePermitted(tx, tenantId, authority, { ops, held, setOf, write })
      if (done.result === null) return leftOut('refused')
      withheld = done.withheld
    } catch (error) {
      if (!(error instanceof ApplyError)) throw error
      // Its message may hold a value, so only its codes are read.
      if (error.rejected.length === 0) throw error
      const stale = error.rejected.some((rejection) => rejection.code === 'stale_value')
      return leftOut(stale ? 'changed_since' : 'refused')
    }
    const after = await written()
    if (after === null) return answer({ kind: 'unchanged' })
    return answer(withheld.length === 0 ? after : { ...after, notAllowed: true })
  })
  return step.catch((error: unknown) => {
    // Rolled back by now. Sent again it would fail again, and hold up the items after it.
    if (isDataError(error)) return leftOut('refused')
    throw error
  })
}

/** A write to one slot: what the planner of a Save gives, and what an Undo puts back. */
type SlotWrite = FieldWrite | ClearField
type SlotWriter = (changeSet: ReturnType<typeof changeSetOf>) => Promise<ApplyResult>

/**
 * Writes what this person may of `ops`, all on one item, and says what it took out: `withheld` has
 * the fields, `result` is null when nothing was left to write. A value they may not change is taken
 * out, and a text by its languages, so somebody who may only translate writes the translations. The
 * question is the check of the write itself, since an item can be on the menus of two venues.
 */
async function writePermitted(
  tx: WriteTx,
  tenantId: string,
  authority: Authority<'fill' | 'fill_undo'>,
  {
    ops,
    held,
    setOf,
    write,
  }: {
    readonly ops: readonly SlotWrite[]
    readonly held: EnrichmentHeld
    readonly setOf: (part: readonly SlotWrite[]) => ReturnType<typeof changeSetOf>
    readonly write: SlotWriter
  },
): Promise<{ readonly result: ApplyResult | null; readonly withheld: readonly string[] }> {
  try {
    return { result: await write(setOf(ops)), withheld: [] }
  } catch (error) {
    // Refused before its first write, so the transaction goes on as if it had not been tried.
    if (!(error instanceof ApplyError && error.code === 'not_allowed')) throw error
  }
  const may = (op: SlotWrite) => mayApply(tx, tenantId, setOf([op]), authority)
  const allowed: SlotWrite[] = []
  const withheld: string[] = []
  // Once its link to the POS has ended an item takes no override, so one from before goes whole or
  // stays whole. Where it stays, it still shows over whatever is put beside it in its languages:
  // those are left out too. A plan has the override first.
  const staying = new Map<string, LocalizedText>()
  const slotOf = (op: SlotWrite) => JSON.stringify([nodeOf(op), op.fieldKey, op.scope])
  for (const op of ops) {
    const over = (op.layer === 'manual' && staying.get(slotOf(op))) || {}
    const languages = languagesOf(op, held)
    if (!languages.some((locale) => over[locale] !== undefined) && (await may(op))) {
      allowed.push(op)
      continue
    }
    withheld.push(op.fieldKey)
    if (op.layer === 'override' && !held.links.some((link) => link.nodeId === nodeOf(op))) {
      staying.set(slotOf(op), (heldIn(held, op) ?? {}) as LocalizedText)
      continue
    }
    const locales: Locale[] = []
    // The only language of a write was asked about with the write itself.
    for (const locale of languages.length > 1 ? languages : []) {
      if (over[locale] !== undefined) continue
      if (await may(inLanguages(op, held, [locale]))) locales.push(locale)
    }
    if (locales.length > 0) allowed.push(inLanguages(op, held, locales))
  }
  const fields = [...new Set(withheld)]
  return { result: allowed.length === 0 ? null : await write(setOf(allowed)), withheld: fields }
}

/** What a write is on: a plan and an Undo name it by its id. */
const nodeOf = ({ node }: SlotWrite): NodeId | undefined => ('id' in node ? node.id : undefined)

/** What the slot of `op`, or the POS's own value of its field, holds now. */
const heldIn = (held: EnrichmentHeld, op: SlotWrite, layer: Layer = op.layer): unknown =>
  held.values.find(
    (one) =>
      one.nodeId === nodeOf(op) &&
      one.fieldKey === op.fieldKey &&
      one.layer === layer &&
      one.scope === op.scope &&
      one.valid,
  )?.value

const textsAfter = (op: SlotWrite): LocalizedText =>
  (op.op === 'setField' ? op.value : {}) as LocalizedText

const isText = (fieldKey: string): boolean =>
  // A venue's attribute is a text, and is in no template every venue has.
  isAttributeKey(fieldKey) ||
  FILLED_TYPES.some(
    (type) => findField(VENUE_MENU_TEMPLATE, type, fieldKey)?.type === 'localized_text',
  )

/** Allergens, dietary labels: the value is a whole list. */
const isList = (fieldKey: string): boolean =>
  FILLED_TYPES.some((type) => findField(VENUE_MENU_TEMPLATE, type, fieldKey)?.type === 'enum_set')

/** The languages a write changes a text in; none for a value that is no text. */
function languagesOf(op: SlotWrite, held: EnrichmentHeld): Locale[] {
  if (!isText(op.fieldKey)) return []
  const [now, after] = [(heldIn(held, op) ?? {}) as LocalizedText, textsAfter(op)]
  return LOCALES.filter((locale) => now[locale] !== after[locale])
}

/** The same write in these languages only: in the others the slot keeps what it holds. */
function inLanguages(op: SlotWrite, held: EnrichmentHeld, locales: readonly Locale[]): SlotWrite {
  const after = textsAfter(op)
  const value: LocalizedText = { ...((heldIn(held, op) ?? {}) as LocalizedText) }
  for (const locale of locales) {
    if (after[locale] === undefined) delete value[locale]
    else value[locale] = after[locale]
  }
  const { node, fieldKey, layer, scope, expected } = op
  const slot = { node, fieldKey, layer, scope, ...(expected === undefined ? {} : { expected }) }
  if (Object.keys(value).length === 0) return { op: 'clearField', ...slot }
  if (op.op === 'setField') {
    const { basisLocales } = op
    const kept = basisLocales?.filter((locale) => locales.includes(locale))
    return { ...op, value, ...(kept === undefined ? {} : { basisLocales: kept }) }
  }
  if (layer !== 'override') return { op: 'setField', ...slot, value }
  // An override that stays in some languages keeps the reference it has for them.
  const basis = (heldIn(held, op, 'till') ?? {}) as LocalizedText
  return { op: 'setField', ...slot, value, basis, basisLocales: [] }
}

/** Postgres's class 22: a value it cannot store, such as a text with a NUL character in it. */
function isDataError(error: unknown): boolean {
  const { cause } = error as { cause?: { code?: unknown } }
  return typeof cause?.code === 'string' && cause.code.startsWith('22')
}

/** Closes an upload's run. Closing one that is closed changes nothing. */
export async function finishEnrichmentRun(
  pool: DbPool,
  tenantId: string,
  input: EnrichmentScope & {
    readonly runId: string
    readonly actor: Actor
    readonly now?: Date
  },
  authority: Authority<'fill'>,
): Promise<{ readonly ok: true } | Refused> {
  const { runId } = input
  requireVenue(authority, input.venueId)
  return inVenue(pool, tenantId, input, async (tx) => {
    await requireFill(tx, tenantId, input, authority, 'filling in from a file')
    const [run] = await tx
      .select({ id: jobRuns.id })
      .from(jobRuns)
      .where(and(eq(jobRuns.id, runId), runsOf(input, RUN_KIND)))
    if (run === undefined) return refuse('unknown_run', `this menu has no upload ${runId}`)
    await closeRun(tx, runId, input.now ?? new Date())
    return { ok: true }
  })
}

function changeSetOf(
  input: { readonly actor: Actor; readonly now?: Date },
  jobId: string,
  ops: readonly ChangeSetOp[],
) {
  return {
    id: newId('cs'),
    source: 'manual' as const,
    jobId,
    actor: input.actor,
    observedAt: (input.now ?? new Date()).toISOString(),
    ops: [...ops],
  }
}

/** The ids of an item, its groups of options and their options; of a section, its own alone. */
function partsOf(tx: WriteTx, itemId: NodeId) {
  const groups = tx
    .select({ id: nodes.id })
    .from(nodes)
    .where(and(eq(nodes.parentId, itemId), eq(nodes.nodeType, 'modifier_group')))
  return tx
    .select({ id: nodes.id })
    .from(nodes)
    .where(
      or(
        eq(nodes.id, itemId),
        inArray(nodes.id, groups),
        and(inArray(nodes.parentId, groups), eq(nodes.nodeType, 'option')),
      ),
    )
}

async function readHeld(tx: WriteTx, itemId: NodeId, venueScope: Scope): Promise<EnrichmentHeld> {
  const parts = partsOf(tx, itemId)
  const own = await tx.select().from(nodes).where(inArray(nodes.id, parts))
  const values = await tx
    .select()
    .from(fieldValues)
    .where(
      and(
        inArray(fieldValues.nodeId, parts),
        or(eq(fieldValues.scope, 'master'), eq(fieldValues.scope, venueScope)),
      ),
    )
  const links = await tx.select().from(sourceLinks).where(inArray(sourceLinks.nodeId, parts))
  return {
    nodes: own.map((row) => ({
      id: row.id as NodeId,
      type: row.nodeType as NodeType,
      parentId: row.parentId as NodeId | null,
      status: row.status as MenuDocument['nodes'][number]['status'],
      revision: row.revision,
      sortKey: row.sortKey,
    })),
    values: values.map((row) => ({
      nodeId: row.nodeId as NodeId,
      fieldKey: row.fieldKey,
      layer: row.layer as Layer,
      scope: row.scope as Scope,
      value: row.value,
      valueHash: row.valueHash,
      source: row.source as Source,
      observedAt: row.observedAt.toISOString(),
      basis: row.basis ?? null,
      valid: row.valid,
    })),
    links: links.map((link) => ({
      nodeId: link.nodeId as NodeId,
      source: tillSource(link.integrationId),
      externalType: link.externalType,
      state: link.state as MenuDocument['links'][number]['state'],
    })),
  }
}

/**
 * Whether every picture `ops` would put on the item is stored for this organisation with its phone
 * sizes; the one it holds already is not asked about, so its text alone can change. apply() checks
 * none of it for an item. Another organisation's is invisible here (row-level security), so it reads
 * as missing.
 */
async function picturesReady(
  tx: WriteTx,
  ops: readonly (FieldWrite | ClearField)[],
  held: EnrichmentHeld,
): Promise<boolean> {
  const assetOf = (value: unknown) => (value as { asset_id: string } | undefined)?.asset_id
  for (const op of ops) {
    if (op.op !== 'setField' || op.fieldKey !== 'image') continue
    const assetId = assetOf(op.value) ?? ''
    const now = held.values.find(
      (value) => value.fieldKey === 'image' && value.layer === op.layer && value.scope === op.scope,
    )
    if (assetOf(now?.value) === assetId) continue
    const [asset] = await tx
      .select({ status: assets.status, variants: assets.variants })
      .from(assets)
      .where(eq(assets.id, assetId))
    if (asset?.status !== 'stored' || parseAssetVariants(asset.variants) === null) return false
  }
  return true
}

// --- Undo ---------------------------------------------------------------------------------------

/** A value of the run that Undo left as it is. */
export interface EnrichmentLeft {
  /** The item, also for the name of an option of it. */
  readonly itemId: NodeId
  readonly fieldKey: string
  /**
   * `changed_since`: it no longer holds what the run wrote. `no_till_value`: it was ours over the
   * POS's value, and the POS has none today to lay it over. `not_allowed`: this person may not
   * change it, or not in every language the run wrote. `refused`: apply() refused the earlier value.
   */
  readonly reason: 'changed_since' | 'no_till_value' | 'not_allowed' | 'refused'
}

/** One batch of an Undo. */
export interface EnrichmentUndoBatch {
  readonly ok: true
  /** How many items of this batch have a value put back, by this Undo or one that was cut short. */
  readonly restored: number
  /** And how many sections. */
  readonly restoredSections: number
  readonly left: readonly EnrichmentLeft[]
  /**
   * With the last batch: the venue's attributes the upload wrote under that no item has a text under
   * now. They stay in the venue's list (D220).
   */
  readonly emptied: readonly AttributeKey[]
  /** What to send as `from` for the next batch; null = the Undo has finished. */
  readonly next: number | null
}

/**
 * Takes a run back, `ENRICHMENT_UNDO_BATCH` items a call: the first call closes the run if it is
 * open; the caller sends `next` back as `from` until it is null. An Undo that was cut short is
 * called again from the start: what it already put back counts as put back and is not touched. The
 * same for one that left values its person may not change: somebody who may puts those back.
 */
export async function undoEnrichmentRun(
  pool: DbPool,
  tenantId: string,
  input: EnrichmentScope & {
    readonly runId: string
    readonly actor: Actor
    readonly from?: number
    readonly now?: Date
  },
  authority: Authority<'fill_undo'>,
): Promise<EnrichmentUndoBatch | Refused> {
  const now = input.now ?? new Date()
  requireVenue(authority, input.venueId)
  const undo = await inVenue(pool, tenantId, input, async (tx) => {
    // Asked here too, so an Undo with nothing to put back opens no run for somebody who may not.
    await requireFill(tx, tenantId, input, authority, 'undoing an upload')
    return openUndo(tx, tenantId, input, now)
  })
  if (!undo.ok) return undo

  // Never past what this Undo has handled, so it cannot finish over items it did not look at.
  const from = Math.min(Math.max(input.from ?? 0, 0), undo.handled)
  const itemIds = undo.itemIds.slice(from, from + ENRICHMENT_UNDO_BATCH)
  let restored = 0
  let restoredSections = 0
  const left: EnrichmentLeft[] = []
  for (const itemId of itemIds) {
    const item = await inVenue(pool, tenantId, input, async (tx) => {
      const done = await undoItem(tx, tenantId, input, authority, undo, itemId as NodeId)
      const notAllowed = done.left.some((one) => one.reason === 'not_allowed')
      await rememberLeft(tx, undo.undoId, itemId, notAllowed)
      return done
    })
    if (!item.ok) return item
    if (item.restored) {
      if (undo.sections.has(itemId)) restoredSections += 1
      else restored += 1
    }
    left.push(...item.left)
  }

  const handled = from + itemIds.length
  const finished = handled >= undo.itemIds.length
  const closed = await inVenue(pool, tenantId, input, async (tx) => {
    await tx
      .update(jobRuns)
      .set({
        counters: sql`jsonb_build_object('items_handled', greatest(${handled}::int,
          coalesce((${jobRuns.counters} ->> 'items_handled')::int, 0)))`,
      })
      .where(and(eq(jobRuns.id, undo.undoId), eq(jobRuns.status, 'running')))
    if (!finished) return { ok: true, emptied: [] } as const
    await closeRun(tx, undo.undoId, now)
    return { ok: true, emptied: await emptiedAttributes(tx, input.runId, undo.itemIds) } as const
  })
  if (!closed.ok) return closed
  const { emptied } = closed
  return { ok: true, restored, restoredSections, left, emptied, next: finished ? null : handled }
}

/** The attributes a run wrote under that hold nothing now, on any item that is not deleted. */
async function emptiedAttributes(
  tx: WriteTx,
  runId: string,
  itemIds: readonly string[],
): Promise<AttributeKey[]> {
  const wrote = await tx
    .selectDistinct({ key: events.fieldKey })
    .from(events)
    .where(
      and(
        inArray(events.nodeId, [...itemIds]),
        eq(events.jobId, runId),
        like(events.fieldKey, 'attr\\_%'),
      ),
    )
  const keys = wrote.flatMap(({ key }) => (isAttributeKey(key) ? [key] : []))
  if (keys.length === 0) return []
  const holding = await tx
    .selectDistinct({ key: fieldValues.fieldKey })
    .from(fieldValues)
    .innerJoin(nodes, eq(nodes.id, fieldValues.nodeId))
    .where(and(inArray(fieldValues.fieldKey, keys), ne(nodes.status, 'archived')))
  const held = new Set<string>(holding.map(({ key }) => key))
  return keys.filter((key) => !held.has(key))
}

/** Notes on an Undo's run whether the item still holds a value its person may not change. */
async function rememberLeft(
  tx: WriteTx,
  undoId: string,
  itemId: string,
  notAllowed: boolean,
): Promise<void> {
  const noted = sql`coalesce(${jobRuns.details} #> '{enrichment,not_allowed}', '[]')`
  const now = sql`(${noted} - ${itemId}::text) || ${JSON.stringify(notAllowed ? [itemId] : [])}::jsonb`
  await tx
    .update(jobRuns)
    .set({ details: sql`jsonb_set(${jobRuns.details}, '{enrichment,not_allowed}', ${now})` })
    .where(and(eq(jobRuns.id, undoId), notAllowed ? undefined : sql`${noted} ? ${itemId}`))
}

interface OpenUndo {
  readonly ok: true
  /** The run this Undo writes under, and those of every try before it. */
  readonly undoId: string
  readonly undoIds: readonly string[]
  readonly itemIds: readonly string[]
  /** Those of them that are sections. */
  readonly sections: ReadonlySet<string>
  /** How many items this Undo has handled so far, in the order of `itemIds`. */
  readonly handled: number
}

/** Closes the run and finds the Undo of it that is open, or opens one. */
async function openUndo(
  tx: WriteTx,
  tenantId: string,
  input: EnrichmentScope & { readonly runId: string },
  now: Date,
): Promise<OpenUndo | Refused> {
  const { runId } = input
  const [run] = await tx
    .select()
    .from(jobRuns)
    .where(and(eq(jobRuns.id, runId), runsOf(input, RUN_KIND)))
  const about = run?.details?.enrichment
  if (run === undefined || about === undefined || !('item_ids' in about)) {
    return refuse('unknown_run', `this menu has no upload ${runId}`)
  }
  if ((run.startedAt ?? run.createdAt) <= cutoff(now, ENRICHMENT_UNDO_DAYS)) {
    return refuse('too_old', `an upload is undone within ${ENRICHMENT_UNDO_DAYS} days`)
  }
  const tries = await tx
    .select({
      id: jobRuns.id,
      status: jobRuns.status,
      counters: jobRuns.counters,
      leftNothing: leftNothing(sql`${jobRuns.details}`),
    })
    .from(jobRuns)
    .where(and(runsOf(input, UNDO_KIND), undoes(runId)))
  if (tries.some((one) => one.status === 'completed' && one.leftNothing)) {
    return refuse('already_undone', `the upload ${runId} was undone`)
  }
  await closeRun(tx, runId, now)
  const open = tries.find((one) => one.status === 'running')
  const undoId = open?.id ?? (await openRun(tx, tenantId, input, UNDO_KIND, { undoes: runId }, now))
  const sections = await tx
    .select({ id: nodes.id })
    .from(nodes)
    .where(and(inArray(nodes.id, about.item_ids), eq(nodes.nodeType, 'section')))
  return {
    ok: true,
    undoId,
    undoIds: [...new Set([...tries.map((one) => one.id), undoId])],
    itemIds: about.item_ids,
    sections: new Set(sections.map(({ id }) => id)),
    handled: open?.counters.items_handled ?? 0,
  }
}

/** Puts back one item and its options, value by value, in one change set. */
async function undoItem(
  tx: WriteTx,
  tenantId: string,
  input: {
    readonly venueId: string
    readonly runId: string
    readonly actor: Actor
    readonly now?: Date
  },
  authority: Authority<'fill_undo'>,
  undo: OpenUndo,
  itemId: NodeId,
): Promise<{ ok: true; restored: boolean; left: EnrichmentLeft[] }> {
  // What the run changed on the item, and what an earlier try of this Undo put back.
  const ours = await tx
    .select()
    .from(events)
    .where(
      and(
        inArray(events.nodeId, partsOf(tx, itemId)),
        inArray(events.op, ['setField', 'clearField']),
        inArray(events.jobId, [input.runId, ...undo.undoIds]),
      ),
    )
    .orderBy(asc(events.seq))
  const bySlot = new Map<string, typeof ours>()
  for (const change of ours) {
    const slot = JSON.stringify([change.nodeId, change.fieldKey, change.layer, change.scope])
    bySlot.set(slot, [...(bySlot.get(slot) ?? []), change])
  }

  const held = await readHeld(tx, itemId, `venue:${input.venueId}` as Scope)
  let restored = false
  const left: EnrichmentLeft[] = []
  const ops: SlotWrite[] = []
  const beside: FieldWrite[] = []
  for (const changes of bySlot.values()) {
    const [first, last] = [changes[0], changes.at(-1)]
    if (first === undefined || last === undefined) continue
    const { fieldKey } = first
    const nodeId = first.nodeId as NodeId
    if (undo.undoIds.includes(last.jobId)) {
      restored = true
      // An earlier try by somebody who may only translate put back some of its languages.
      if (canonicalJson(last.newValue ?? null) === canonicalJson(first.oldValue ?? null)) continue
    }
    const slot = {
      node: { id: nodeId },
      fieldKey,
      layer: first.layer as Layer,
      scope: first.scope as Scope,
      // apply() refuses the op unless the slot holds what the run last wrote.
      expected: (last.newValue ?? null) as FieldWrite['value'],
    }
    if (first.oldValue === null) {
      ops.push({ op: 'clearField', ...slot })
      continue
    }
    const value = first.oldValue as FieldWrite['value']
    if (slot.layer !== 'override') {
      ops.push({ op: 'setField', ...slot, value })
      continue
    }
    const heldBy = (layer: Layer) =>
      held.values.find(
        (row) =>
          row.nodeId === nodeId &&
          row.fieldKey === fieldKey &&
          row.layer === layer &&
          row.scope === slot.scope &&
          row.valid,
      )?.value
    const basis = heldBy('till')
    if (basis !== undefined) {
      // Nobody has looked at the till's value here, so an override that stands keeps its reference
      // (#1378). One the run removed has none left: it goes back over the till's value of today.
      const basisLocales = heldBy('override') === undefined ? {} : { basisLocales: [] }
      ops.push({
        op: 'setField',
        ...slot,
        value,
        basis: basis as FieldWrite['value'],
        ...basisLocales,
      })
      continue
    }
    // No op, so apply() does not compare it.
    const same = canonicalJson(heldBy('override') ?? null) === canonicalJson(slot.expected)
    const list = isList(fieldKey) && slot.expected === null
    if (same && (isText(fieldKey) || list)) {
      // A text or a list the run took out of the override goes back beside it, and shows as it did:
      // without the POS's own there is nothing to lay it over. Without this the name would be lost,
      // or the allergens.
      // What lay beside it when the run took it: the first change there since says what it was.
      const [since] = await tx
        .select({ before: events.oldValue })
        .from(events)
        .where(
          and(
            eq(events.nodeId, nodeId),
            eq(events.fieldKey, fieldKey),
            eq(events.layer, 'manual'),
            eq(events.scope, slot.scope),
            gt(events.seq, last.seq),
          ),
        )
        .orderBy(asc(events.seq))
        .limit(1)
      const lay = since === undefined ? heldBy('manual') : since.before
      const expected = (lay ?? null) as FieldWrite['value']
      if (list) {
        beside.push({ op: 'setField', ...slot, layer: 'manual', value, expected })
        continue
      }
      const [was, is] = [value, slot.expected ?? {}] as [LocalizedText, LocalizedText]
      const texts: Partial<Record<Locale, string>> = {}
      for (const locale of LOCALES) {
        const text = was[locale]
        if (text !== undefined && is[locale] === undefined) texts[locale] = text
      }
      if (Object.keys(texts).length > 0) {
        beside.push({ op: 'setField', ...slot, layer: 'manual', value: texts, expected })
      }
      if (LOCALES.every((locale) => is[locale] === undefined || is[locale] === was[locale])) {
        continue
      }
    }
    left.push({ itemId, fieldKey, reason: same ? 'no_till_value' : 'changed_since' })
  }
  for (const write of beside) {
    // One write of that slot, with what the run itself changed there.
    const { fieldKey, scope } = write
    const at = ops.findIndex(
      (op) =>
        op.layer === 'manual' &&
        nodeOf(op) === nodeOf(write) &&
        op.fieldKey === fieldKey &&
        op.scope === scope,
    )
    const [own] = at < 0 ? [] : ops.splice(at, 1)
    const { expected = null } = own ?? write
    if (!isText(fieldKey)) {
      ops.push({ ...write, expected })
      continue
    }
    const under = (own === undefined ? expected : textsAfter(own)) as LocalizedText | null
    const value = { ...under, ...(write.value as LocalizedText) }
    ops.push({ ...write, expected, value })
  }
  if (ops.length === 0) return { ok: true, restored, left }
  // Not atomic: a value that cannot go back does not hold up the item's others.
  const { result, withheld } = await writePermitted(tx, tenantId, authority, {
    ops,
    held,
    setOf: (part) => changeSetOf(input, undo.undoId, part),
    write: (changeSet) => applyInTransaction(tx, tenantId, changeSet, authority),
  })
  for (const fieldKey of withheld) left.push({ itemId, fieldKey, reason: 'not_allowed' })
  for (const { code, fieldKey = '' } of result?.rejected ?? []) {
    left.push({ itemId, fieldKey, reason: code === 'stale_value' ? 'changed_since' : 'refused' })
  }
  return {
    ok: true,
    restored: restored || (result !== null && result.applied + result.unchanged > 0),
    left,
  }
}

// --- the list -----------------------------------------------------------------------------------

/** One upload of a menu. */
export interface EnrichmentRun {
  readonly runId: string
  readonly startedAt: Date
  /** Who did it, and how many items it wrote: as the changelog has it. */
  readonly actor: Actor
  readonly items: number
  /** And how many sections. */
  readonly sections: number
  /** An Undo of it has finished, and left nothing its person may not change. */
  readonly undone: boolean
}

/**
 * The uploads of a menu of the proof's venue that wrote something and can still be undone, or were;
 * newest first.
 */
export async function listEnrichmentRuns(
  pool: DbPool,
  can: Can<'menu.fill_from_file'>,
  menuId: string,
  options: { readonly now?: Date } = {},
): Promise<EnrichmentRun[]> {
  const { tenantId, venueId } = placeOf(can, 'menu.fill_from_file')
  const since = cutoff(options.now ?? new Date(), ENRICHMENT_UNDO_DAYS)
  return withTenant(pool, tenantId, async (tx) => {
    const { rows } = await tx.execute<{
      id: string
      started_at: string
      actor: Actor
      items: number
      sections: number
      undone: boolean
    }>(sql`
      select r.id, r.started_at, wrote.actor, wrote.items, wrote.sections,
        exists (
          select 1 from restro.job_runs u
          where u.kind = ${UNDO_KIND} and u.status = 'completed'
            and ${leftNothing(sql`u.details`)}
            and u.details #>> '{enrichment,undoes}' = r.id) as undone
      from restro.job_runs r
      cross join lateral (
        select min(e.actor) as actor,
          count(distinct n.id) filter (where n.node_type <> 'section')::int as items,
          count(distinct n.id) filter (where n.node_type = 'section')::int as sections
        from jsonb_array_elements_text(r.details #> '{enrichment,item_ids}') item (id)
        join restro.nodes n on n.id = item.id
        join lateral (
          select n.id
          union all
          select g.id from restro.nodes g where g.parent_id = n.id
            and g.node_type = 'modifier_group'
          union all
          select o.id from restro.nodes g
          join restro.nodes o on o.parent_id = g.id and o.node_type = 'option'
          where g.parent_id = n.id and g.node_type = 'modifier_group'
        ) part on true
        join restro.events e on e.node_id = part.id and e.job_id = r.id
      ) wrote
      where r.kind = ${RUN_KIND}
        and r.details ->> 'venue_id' = ${venueId}
        and r.details #>> '{enrichment,menu_id}' = ${menuId}
        and r.started_at > ${since.toISOString()}::timestamptz
        and wrote.items + wrote.sections > 0
      order by r.started_at desc, r.id desc
      limit ${LISTED_RUNS}`)
    return rows.map((row) => ({
      runId: row.id,
      startedAt: new Date(row.started_at),
      actor: row.actor,
      items: row.items,
      sections: row.sections,
      undone: row.undone,
    }))
  })
}
