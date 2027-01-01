// The item sheet's reads and saves (brief S2-06b), as plain functions of a database pool, so tests
// can run them against Postgres without a request. `actions.ts` wraps them as server actions with
// the signed-in person's tenant, id and the asset store.
//
// Reads (U4): the menu document through core's read side, resolved with the venue's languages;
// the sheet's data is the resolver's answer plus the stored layers it needs to route a save.
// Writes (rule 1): every save is one change set (source `manual`, the person as actor) handed to
// `apply()`; nothing here touches a table. A refused write comes back as an error and changes
// nothing; a save that would change nothing never reaches `apply()`.

import { ADMIN_URL_TTL_SECONDS, type AssetStore } from '@restro/assets'
import {
  type Attribute,
  attributeField,
  type Can,
  type ChangeSet,
  canonicalJson,
  combineField,
  FIELD_TYPES,
  type FieldDefinition,
  hasTextIn,
  isAttributeKey,
  isLocale,
  isTillSource,
  type Layer,
  LOCALES,
  type Locale,
  type LocalizedText,
  liveEditions,
  type NodeId,
  newId,
  type PersonActor,
  type ResolvedField,
  type ResolvedItem,
  readPayFirstSettings,
  readsLayer,
  resolve,
  saleStateOf,
  serviceDate,
  tillTextShown,
  VENUE_MENU_TEMPLATE,
  venueLanguages,
  venueTemplate,
} from '@restro/core'
import type { Authority } from '@restro/core/apply'
import {
  ApplyError,
  type ApplyRejection,
  apply,
  claimStoredAssets,
  ItemNotFoundError,
  listAttributes,
  loadItemDocument,
} from '@restro/core/apply'
import { payFirstPossibleAt } from '@restro/core/service'
import { assets, type DbPool, events, venues, withTenant } from '@restro/db'
import { and, desc, eq, inArray, isNull, lt, notLike, or } from 'drizzle-orm'
import { setItemHiddenOps } from '@/composer/ops'
import { readNameFallbackNodeIds } from '@/connectors/sync-reads'
import { liveMenuOf, menuInUse } from '@/server/composer/menu'
import { logError } from '../log'
import { refusedPermission } from '../menu-authority'
import { loadTillLabels, tillLabelOf } from '../till-label'

import { type LayerView, layerMap, layerView, loadedValues, masterValue } from './layers'
import {
  fieldAccess,
  heldByTill,
  layersAfter,
  ourText,
  type Plan,
  type PlanContext,
  type PlannedWrite,
  planConfirmTranslation,
  planFieldSave,
  planKeepOverride,
  planReadsTill,
  planRevert,
  refusalFor,
  sameFieldValue,
  shownText,
  undoOps,
} from './plan'
import type {
  HistoryActor,
  HistoryEntry,
  HistoryPage,
  ItemEdit,
  ItemSheetData,
  ItemUndoStep,
  SaveItemInput,
  SheetErrorCode,
  SheetField,
  SheetImage,
  SheetLoadedValues,
  SheetPicture,
  SheetProvenance,
  SheetResult,
  TextOverTill,
  TranslationCell,
  TranslationRow,
} from './types'

/** The stored value of a photo field. */
interface PictureValue {
  readonly asset_id: string
  readonly alt: LocalizedText
  readonly focal: { readonly x: number; readonly y: number } | null
}

/** Which item of which venue, for which tenant. */
export interface SheetScope {
  readonly pool: DbPool
  readonly tenantId: string
  readonly venueId: string
  /** That the person may see this venue's menu: what its list of menus asks for. */
  readonly see: Can<'menu.see'>
  readonly itemId: string
  /**
   * The menu the composer has open (brief S6: a venue has several, D88); absent = the venue's live
   * menu. A menu that is not one of the venue's menus in use finds no item.
   */
  readonly menuId?: string
  /** The person may mark the item sold out tonight (owner or admin, D46); default: no. */
  readonly canMarkSoldOut?: boolean
}

/** What the sheet needs besides the database. */
export interface SheetServices {
  readonly store: AssetStore
  /** Names of people by user id, for the history; absent = names stay unknown. */
  readonly userNames?: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>
}

const FIXED_FIELDS = VENUE_MENU_TEMPLATE.nodeTypes.item?.fields ?? []
/** The fields of an item at a venue: those every venue has, then its own attributes (#1447). */
const fieldsWith = (attributes: readonly Attribute[]): readonly FieldDefinition[] => [
  ...FIXED_FIELDS,
  ...attributes.map(attributeField),
]
const HISTORY_PAGE_SIZE = 20

function isBlank(text: string | undefined | null): boolean {
  return text === undefined || text === null || text.trim() === ''
}

function textOf(value: unknown): LocalizedText {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as LocalizedText)
    : {}
}

/** Everything one read of the item gathers; the sheet's data and every save start from it. */
interface ItemState {
  readonly venue: typeof venues.$inferSelect
  readonly venueScope: `venue:${string}`
  /** Every listed language, the main one first: what the sheet edits in (D218). */
  readonly locales: readonly Locale[]
  /** The languages guests see, the main one first: what a missing text is reported for. */
  readonly shownLocales: readonly Locale[]
  /** The venue's own attributes, in its order. */
  readonly attributes: readonly Attribute[]
  /** Every field an item of this venue has: one that is not here is never written. */
  readonly fields: readonly FieldDefinition[]
  readonly doc: Awaited<ReturnType<typeof loadItemDocument>>
  readonly item: ResolvedItem
  /** The item has a till link (source `till:<integration>`), in any state. */
  readonly linked: boolean
  readonly linkState: ItemSheetData['linkState']
  /** The name of the item's till; '' for a hand-made item. */
  readonly tillLabel: string
  /** The name shown is the till's own, standing in for a missing public one (D75). */
  readonly nameFromTill: boolean
  readonly revision: number
}

async function readState(scope: SheetScope): Promise<ItemState | null> {
  const { pool, tenantId, venueId, itemId } = scope
  // The menu is read by the proof and the item by the scope: a proof of another venue reads nothing.
  if (scope.see.tenantId !== tenantId || scope.see.venueId !== venueId) return null
  // A deleted venue (D76) has no item sheet: it reads as no venue.
  const [venue] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select()
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt))),
  )
  if (!venue) return null
  const menuId =
    scope.menuId === undefined
      ? await liveMenuOf(scope.see, pool)
      : await menuInUse(scope.see, scope.menuId, pool)
  if (!menuId) return null
  let doc: ItemState['doc']
  try {
    doc = await loadItemDocument(pool, tenantId, menuId, itemId)
  } catch (error) {
    if (error instanceof ItemNotFoundError) return null
    throw error
  }
  const venueScope = `venue:${venue.id}` as const
  const languages = venueLanguages(venue)
  const attributes = await listAttributes(pool, scope.see)
  const now = new Date()
  const resolved = resolve(venueTemplate(attributes), doc, {
    venueScope,
    // Tonight's sold-out marks count, and no earlier evening's (D46): the editions of the live menu.
    edition: liveEditions(venue.id, serviceDate(now, venue.timezone, venue.serviceDayEndsAt)),
    locales: languages.shown,
    now: now.toISOString(),
  })
  const item = resolved.items[itemId as keyof typeof resolved.items]
  if (!item) return null
  // Linked to the till = a till link (`till:<integration>`), whichever connector feeds it (A4-F4).
  const tillLinks = doc.links.filter((link) => link.nodeId === itemId && isTillSource(link.source))
  const broken = tillLinks.find((link) => link.state !== 'active')
  const tillLabel =
    tillLinks.length === 0
      ? ''
      : tillLabelOf(doc.links, await loadTillLabels(pool, tenantId), itemId)
  // The till's own name stands in for a missing public one (D75), and nothing typed here replaces it.
  const nameFromTill =
    tillLinks.length > 0 &&
    tillTextShown(item.fields.name) &&
    (await withTenant(pool, tenantId, (tx) => readNameFallbackNodeIds(tx, [itemId]))).length > 0
  return {
    venue,
    venueScope,
    locales: languages.listed,
    shownLocales: languages.shown,
    attributes,
    fields: fieldsWith(attributes),
    doc,
    item,
    linked: tillLinks.length > 0,
    linkState: tillLinks.length === 0 ? 'none' : (broken?.state ?? 'active'),
    tillLabel,
    nameFromTill,
    revision: doc.nodes.find((node) => node.id === itemId)?.revision ?? 1,
  }
}

function contextFor(state: ItemState, itemId: string, definition: FieldDefinition): PlanContext {
  return {
    definition,
    linkedToTill: state.linked,
    layers: layerView(state.doc, itemId, definition.key, state.venueScope),
  }
}

/** The resolver's answer for a field; an internal field, which it leaves out, is combined here. */
function resolvedFieldOf(
  state: ItemState,
  definition: FieldDefinition,
  view: LayerView,
): ResolvedField {
  const known = state.item.fields[definition.key]
  if (known) return known
  const layers = new Map(
    [...layerMap(view)].filter(([layer]) => readsLayer(definition, state.linked, layer as Layer)),
  )
  return combineField({
    definition,
    layers,
    linkedToTill: state.linked,
    locales: state.shownLocales,
  }).field
}

function provenanceOf(value: string): SheetProvenance {
  return value as SheetProvenance
}

/** The languages of a text where ours is in force over the till's, with what the till says there. */
function textsOverTill(
  state: ItemState,
  layers: LayerView,
  localeProvenance: SheetField['localeProvenance'],
): TextOverTill[] {
  const ours = ourText(layers)
  const overridden = textOf(layers.override?.value)
  const theirs = textOf(layers.till?.value)
  const others = LOCALES.filter((locale) => !state.locales.includes(locale))
  return [...state.locales, ...others].flatMap((locale): TextOverTill[] => {
    if (isBlank(ours[locale])) return []
    const tillText = isBlank(theirs[locale]) ? null : (theirs[locale] ?? null)
    // A translation of ours the till has no text for, or says word for word, stands over nothing.
    if (isBlank(overridden[locale]) && (tillText === null || tillText === ours[locale])) return []
    const stale = localeProvenance?.[locale] === 'stale'
    return [{ locale, tillText, stale, canKeep: stale && layers.till !== undefined }]
  })
}

function buildField(state: ItemState, itemId: string, definition: FieldDefinition): SheetField {
  const context = contextFor(state, itemId, definition)
  const resolved = resolvedFieldOf(state, definition, context.layers)
  const override = context.layers.override
  const till = context.layers.till
  const localeProvenance = resolved.locales
    ? (Object.fromEntries(
        Object.entries(resolved.locales).map(([locale, info]) => [
          locale,
          provenanceOf(info.provenance),
        ]),
      ) as SheetField['localeProvenance'])
    : undefined
  const access = fieldAccess(context, resolved)
  const stale =
    resolved.provenance === 'stale' ||
    Object.values(localeProvenance ?? {}).some((provenance) => provenance === 'stale')
  const editable = access.kind === 'edit'
  const overTill =
    definition.type === 'localized_text' && editable
      ? textsOverTill(state, context.layers, localeProvenance)
      : undefined
  return {
    key: definition.key,
    definition,
    value: resolved.value,
    provenance: stale ? 'stale' : provenanceOf(resolved.provenance),
    layer: resolved.layer,
    conflict: resolved.conflict === true,
    ...(localeProvenance ? { localeProvenance } : {}),
    access,
    canRevert: overTill ? overTill.length > 0 : editable && override !== undefined,
    canKeep: overTill
      ? overTill.some((text) => text.canKeep)
      : editable && override !== undefined && till !== undefined && stale,
    ...(overTill ? { overTill } : {}),
    tillValue: till?.value ?? null,
    loaded: loadedValues(state.doc, itemId, definition.key),
  }
}

const isStaffAttribute = ({ key, visibility }: FieldDefinition) =>
  isAttributeKey(key) && visibility === 'internal'

function buildTranslations(
  state: ItemState,
  itemId: string,
  fields: readonly SheetField[],
): TranslationRow[] {
  const reviews = new Set(
    state.item.issues
      .filter((issue) => issue.code === 'translation_review' && issue.locale !== undefined)
      .map((issue) => `${issue.fieldKey}:${issue.locale}`),
  )
  return fields
    .filter((field) => field.definition.type === 'localized_text')
    .map((field) => {
      const { definition } = field
      const context = contextFor(state, itemId, definition)
      const ours = ourText(context.layers)
      const current = textOf(field.value)
      const cells: Partial<Record<Locale, TranslationCell>> = {}
      for (const locale of state.locales) {
        const text = isBlank(current[locale]) ? null : (current[locale] ?? null)
        cells[locale] = {
          text,
          provenance: field.localeProvenance?.[locale] ?? 'none',
          ourText: ours[locale] ?? null,
          editable: !heldByTill(context, locale),
          // Guests never see what only staff do, so it lacks no language.
          missing: text === null && !isStaffAttribute(definition),
          review: reviews.has(`${definition.key}:${locale}`),
        }
      }
      return { fieldKey: definition.key, definition, cells }
    })
}

/** One photo value as the panel shows it: the stored file's facts and a link to it. */
async function pictureOf(
  value: PictureValue,
  scope: SheetScope,
  services: SheetServices,
): Promise<SheetPicture> {
  const [row] = await withTenant(scope.pool, scope.tenantId, (tx) =>
    tx.select().from(assets).where(eq(assets.id, value.asset_id)),
  )
  let url: string | null = null
  if (row?.storageKey && row.status === 'stored') {
    try {
      url = await services.store.getUrl(row.storageKey, ADMIN_URL_TTL_SECONDS)
    } catch (error) {
      logError('asset_url_failed', error)
    }
  }
  return {
    assetId: value.asset_id,
    url,
    width: row?.width ?? null,
    height: row?.height ?? null,
    contentType: row?.contentType ?? null,
    alt: value.alt,
    focal: value.focal,
  }
}

async function buildImage(
  state: ItemState,
  itemId: string,
  fields: readonly SheetField[],
  scope: SheetScope,
  services: SheetServices,
): Promise<SheetImage | null> {
  const field = fields.find((candidate) => candidate.definition.type === 'image')
  const value = field?.value as PictureValue | null | undefined
  if (!field || !value) return null
  const view = layerView(state.doc, itemId, field.key, state.venueScope)
  const canRemove = view.manual !== undefined
  // The POS's own photo under ours: what "remove" shows, before anything is saved.
  const under = canRemove ? (view.till?.value as PictureValue | undefined) : undefined
  return {
    ...(await pictureOf(value, scope, services)),
    provenance: field.provenance,
    canRemove,
    under: under ? await pictureOf(under, scope, services) : null,
  }
}

function titleOf(fields: readonly SheetField[], locales: readonly Locale[]): string {
  const name = textOf(fields.find((field) => field.key === 'name')?.value)
  for (const locale of [...locales, ...LOCALES]) {
    if (!isBlank(name[locale])) return name[locale] ?? ''
  }
  return ''
}

/** The data of the item sheet, or null when the venue or the item is not this tenant's. */
export async function loadItemSheet(
  scope: SheetScope,
  services: SheetServices,
): Promise<ItemSheetData | null> {
  const state = await readState(scope)
  if (!state) return null
  // An item's payment mode shows only where pay-first can take effect (D122 §8, #113).
  const payFirst = await withTenant(scope.pool, scope.tenantId, (tx) =>
    payFirstPossibleAt(tx, scope.venueId),
  )
  const payFirstDefault = payFirst ? readPayFirstSettings(state.venue.settings).itemMode : null
  const fields = state.fields
    .filter((definition) => payFirst || definition.key !== 'payment_mode')
    .map((definition) => buildField(state, scope.itemId, definition))
  return {
    itemId: scope.itemId,
    venueId: scope.venueId,
    title: titleOf(fields, state.locales),
    linkedToTill: state.linked,
    tillLabel: state.tillLabel,
    linkState: state.linkState,
    revision: state.revision,
    defaultLocale: state.locales[0] ?? 'bg_BG',
    enabledLocales: state.locales,
    shownLocales: state.shownLocales,
    currency: state.venue.currency,
    timezone: state.venue.timezone,
    visible: state.item.visible,
    sale: {
      ...saleStateOf(state.item.fields.for_sale),
      canMark: scope.canMarkSoldOut === true,
    },
    nameFromTill: state.nameFromTill,
    payFirstDefault,
    fields,
    attributes: state.attributes.map(({ key, label, guestsSee }) => ({
      key,
      guestsSee,
      unnamedIn: guestsSee ? state.shownLocales.filter((locale) => !hasTextIn(label, locale)) : [],
    })),
    issues: state.item.issues
      // What an attribute's text lacks is said under the attribute itself.
      .filter((issue) => !(issue.code === 'V7' && isAttributeKey(issue.fieldKey)))
      .map((issue) => ({
        code: issue.code,
        severity: issue.severity,
        ...(issue.fieldKey !== undefined ? { fieldKey: issue.fieldKey } : {}),
        ...(issue.locale !== undefined ? { locale: issue.locale } : {}),
      })),
    translations: buildTranslations(state, scope.itemId, fields),
    image: await buildImage(state, scope.itemId, fields, scope, services),
  }
}

// --- saves -------------------------------------------------------------------------------------

/** Who is saving. */
export interface SheetActor {
  /** The signed-in person's user id. */
  readonly userId: string
  /** The person as the change set's actor (`personRecord`). */
  readonly account: PersonActor
  /** What core asks, inside its own transaction, whether they may make the change. */
  readonly authority: Authority<'edit'>
}

const failed = (error: SheetErrorCode, detail?: string, fieldKey?: string): SheetResult => ({
  ok: false,
  error,
  ...(detail !== undefined ? { detail } : {}),
  ...(fieldKey !== undefined ? { fieldKey } : {}),
})

function refusalToError(plan: Extract<Plan, { ok: false }>): SheetErrorCode {
  switch (plan.refusal) {
    case 'locked':
      return 'locked'
    case 'read_only':
      return 'read_only'
    case 'nothing_to_revert':
      return 'nothing_to_revert'
    case 'no_basis':
      return 'no_basis'
  }
}

/**
 * The change-set ops for planned writes to one field of the item. With `loaded` (what the sheet
 * showed), each op carries its layer's loaded value as `expected`: apply() refuses it if someone
 * else changed that layer since (#829).
 */
export function opsFor(
  itemId: string,
  fieldKey: string,
  writes: readonly PlannedWrite[],
  loaded: SheetLoadedValues | undefined,
) {
  return writes.map((write) => {
    const node = { id: itemId as `nd_${string}` }
    const expected = loaded === undefined ? {} : { expected: loaded[write.layer] as never }
    if (write.kind === 'clear') {
      return {
        op: 'clearField' as const,
        node,
        fieldKey,
        layer: write.layer,
        scope: 'master' as const,
        ...expected,
      }
    }
    return {
      op: 'setField' as const,
      node,
      fieldKey,
      layer: write.layer,
      scope: 'master' as const,
      value: write.value as never,
      // An override's basis is the till's value the sheet showed (#1165); the save has checked it
      // is still the till's, and apply() refuses the op if a sync moved it since. Where the till
      // held none, the plan's own basis stands: the reference already stored (#1381).
      ...(write.layer === 'override'
        ? { basis: (loaded === undefined ? write.basis : (loaded.till ?? write.basis)) as never }
        : {}),
      ...(write.layer === 'override' && write.basisLocales !== undefined
        ? { basisLocales: [...write.basisLocales] }
        : {}),
      ...(write.layer === 'manual' && write.confirmLocale !== undefined
        ? { confirmLocale: write.confirmLocale }
        : {}),
      ...expected,
    }
  })
}

/** Checks every value a plan would write against the field's type before `apply()` sees it. */
function plannedValuesAreValid(definition: FieldDefinition, writes: readonly PlannedWrite[]) {
  const spec = FIELD_TYPES[definition.type]
  return writes.every(
    (write) =>
      write.kind === 'clear' ||
      (spec.validate(write.value, definition).ok &&
        (write.layer !== 'override' || spec.validate(write.basis, definition).ok)),
  )
}

/** The sheet's error for a write `apply()` refused: a stale save has its own (#829). */
function rejectionToError(rejection: ApplyRejection): SheetResult {
  return rejection.code === 'stale_value'
    ? failed('stale_value', undefined, rejection.fieldKey)
    : failed('refused', rejection.code, rejection.fieldKey)
}

/** Applies the ops of one save as one change set, all or none; the refusal, or null. */
async function applyOps(
  scope: SheetScope,
  actor: SheetActor,
  ops: ChangeSet['ops'],
): Promise<SheetResult | null> {
  if (ops.length === 0) return null
  const changeSet: ChangeSet = {
    id: newId('cs'),
    source: 'manual',
    jobId: newId('jb'),
    actor: actor.account,
    observedAt: new Date().toISOString(),
    ops,
  }
  try {
    const result = await apply(scope.pool, scope.tenantId, changeSet, actor.authority, {
      atomic: true,
    })
    const refused = result.rejected[0]
    return refused ? rejectionToError(refused) : null
  } catch (error) {
    if (refusedPermission(error)) return failed('not_allowed')
    const refused = error instanceof ApplyError ? error.rejected[0] : undefined
    if (refused) return rejectionToError(refused)
    logError('item_sheet_save_failed', error)
    return failed('failed')
  }
}

/** Applies the ops, then returns the refreshed sheet. */
async function commit(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  ops: ChangeSet['ops'],
  undo?: readonly ItemUndoStep[],
): Promise<SheetResult> {
  const refused = await applyOps(scope, actor, ops)
  if (refused) return refused
  const data = await loadItemSheet(scope, services)
  if (!data) return failed('not_found')
  return { ok: true, data, ...(undo === undefined ? {} : { undo }) }
}

/**
 * True if the till's value is no longer the one the sheet showed, so a plan over it would answer
 * something the person never saw (#1165). With `locale` only that language's text is compared: a
 * choice about one language says nothing of the others (#1381). apply() checks an override's basis
 * again under the lock; a clear has no basis, so this is its only check.
 */
function tillMovedSince(
  state: ItemState,
  itemId: string,
  context: PlanContext,
  loaded: SheetLoadedValues | undefined,
  locale?: Locale,
): boolean {
  if (loaded === undefined || !planReadsTill(context)) return false
  const now = masterValue(state.doc, itemId, context.definition.key, 'till')
  return locale === undefined
    ? !sameFieldValue(context.definition, loaded.till, now)
    : textOf(loaded.till)[locale] !== textOf(now)[locale]
}

/** The plan of one edit over the layers as the edits before it left them. */
function planEdit(state: ItemState, context: PlanContext, edit: ItemEdit): Plan | SheetErrorCode {
  const { definition } = context
  if (edit.kind === 'value') {
    const value = edit.value === null ? undefined : edit.value
    if (value !== undefined && !FIELD_TYPES[definition.type].validate(value, definition).ok) {
      return 'invalid_value'
    }
    return planFieldSave(context, value)
  }
  if (edit.kind === 'text') {
    const { locale } = edit
    if (!isLocale(locale) || !state.locales.includes(locale)) return 'invalid_value'
    if (definition.type !== 'localized_text') return 'read_only'
    return planFieldSave(context, {
      ...shownText(context.layers),
      [locale]: edit.text ?? undefined,
    })
  }
  if (edit.kind === 'confirm') {
    const { locale } = edit
    if (!isLocale(locale) || !state.locales.includes(locale)) return 'invalid_value'
    return planConfirmTranslation(context, locale, edit.text)
  }
  // Any language we know, also one the venue does not offer: its mark has to be cleared somewhere.
  const { locale } = edit
  if (locale !== undefined && !isLocale(locale)) return 'invalid_value'
  return (edit.kind === 'keep' ? planKeepOverride : planRevert)(context, locale)
}

/** The ops and the undo steps of everything edited on one field, or why it is refused. */
function planFieldEdits(
  state: ItemState,
  itemId: string,
  definition: FieldDefinition,
  edits: readonly ItemEdit[],
  loaded: SheetLoadedValues | undefined,
): { ops: ChangeSet['ops']; undo: ItemUndoStep[] } | SheetResult {
  const key = definition.key
  const original = contextFor(state, itemId, definition)
  let context = original
  const confirms: PlannedWrite[] = []
  const last = new Map<'manual' | 'override', PlannedWrite>()
  // The languages an override's writes changed; null once one of them settled the whole value.
  let basisLocales: Set<Locale> | null = new Set()
  for (const edit of edits) {
    const locale = 'locale' in edit && edit.locale !== undefined ? edit.locale : undefined
    if (
      edit.kind !== 'confirm' &&
      tillMovedSince(state, itemId, context, loaded, locale as Locale | undefined)
    ) {
      return failed('stale_value', undefined, key)
    }
    // apply() confirms only the text as it is stored now, and the confirmation is sent first: it is
    // planned over the stored layers, not over what the edits before it left.
    const plan = planEdit(state, edit.kind === 'confirm' ? original : context, edit)
    if (typeof plan === 'string') return failed(plan, undefined, key)
    if (!plan.ok) return failed(refusalToError(plan), undefined, key)
    if (!plannedValuesAreValid(definition, plan.writes)) {
      return failed('invalid_value', undefined, key)
    }
    // A confirmation writes the stored text again: it goes first and changes no layer.
    // One confirmation stamps the field's whole row, which clears every language's mark, and
    // apply() refuses a second: of the stored texts only the first is sent. Any other is sent too,
    // for apply() to refuse.
    if (edit.kind === 'confirm') {
      const stored = textOf(original.layers.manual?.value)[edit.locale as Locale]
      if (confirms.length === 0 || stored !== edit.text) confirms.push(...plan.writes)
      continue
    }
    for (const write of plan.writes) {
      last.set(write.layer, write)
      context = { ...context, layers: layersAfter(definition, context.layers, write) }
      if (write.kind === 'set' && write.layer === 'override') {
        if (write.basisLocales === undefined) basisLocales = null
        else for (const changed of write.basisLocales) basisLocales?.add(changed)
      }
    }
  }
  const writes: PlannedWrite[] = []
  const undo: ItemUndoStep[] = []
  for (const [layer, write] of last) {
    const before = masterValue(state.doc, itemId, key, layer)
    // Cleared what was never stored: nothing to write.
    if (write.kind === 'clear' && !original.layers[layer]) continue
    if (write.kind === 'set' && write.layer === 'override') {
      const { basisLocales: _last, ...rest } = write
      writes.push(basisLocales === null ? rest : { ...rest, basisLocales: [...basisLocales] })
    } else {
      writes.push(write)
    }
    undo.push({
      fieldKey: key,
      layer,
      before,
      beforeBasis: layer === 'override' ? (original.layers.override?.basis ?? null) : null,
      after: write.kind === 'set' ? write.value : null,
    })
  }
  return { ops: opsFor(itemId, key, [...confirms, ...writes], loaded), undo }
}

/** The payment mode is on the panel only where pay first can take effect (D122 §8). */
async function payModeRefused(scope: SheetScope, fieldKey: string): Promise<boolean> {
  return (
    fieldKey === 'payment_mode' &&
    !(await withTenant(scope.pool, scope.tenantId, (tx) => payFirstPossibleAt(tx, scope.venueId)))
  )
}

/** The longest description of a photo in one language: what the panel's box takes. */
const PHOTO_ALT_MAX = 300

/**
 * The photo's part of a Save (#1371). The browser is trusted with none of it: the value has the
 * field's shape (so the focus lies inside the picture), the file is one of this tenant's and is
 * stored, and no description is longer than the box that types it.
 */
async function planPhoto(
  scope: SheetScope,
  actor: SheetActor,
  state: ItemState,
  definition: FieldDefinition,
  edit: ItemEdit | undefined,
  loaded: SheetLoadedValues | undefined,
): Promise<{ ops: ChangeSet['ops']; undo: ItemUndoStep[] } | SheetResult> {
  const refused = (error: SheetErrorCode) => failed(error, undefined, definition.key)
  if (edit?.kind !== 'value') return refused('read_only')
  let value: PictureValue | undefined
  if (edit.value !== null) {
    if (!FIELD_TYPES.image.validate(edit.value, definition).ok) return refused('invalid_value')
    const sent = edit.value as unknown as PictureValue
    const alt: LocalizedText = {}
    for (const locale of LOCALES) {
      const text = sent.alt[locale]?.trim()
      if (!text) continue
      if (text.length > PHOTO_ALT_MAX) return refused('invalid_value')
      alt[locale] = text
    }
    // Claimed, not only read: a photo stored long ago and used nowhere may be going in the
    // nightly cleanup right now (#830). Gone already means not found; claimed means it stays.
    const [asset] = await claimStoredAssets(scope.pool, actor.authority, {
      actor: actor.account,
      ids: [sent.asset_id],
    })
    if (asset === undefined) return refused('asset_not_found')
    value = { asset_id: sent.asset_id, alt, focal: sent.focal }
  }
  const plan = planFieldSave(contextFor(state, scope.itemId, definition), value)
  if (!plan.ok) return refused(refusalToError(plan))
  const before = masterValue(state.doc, scope.itemId, definition.key, 'manual')
  // The same photo again is no write, and no line of history.
  const writes = plan.writes.filter(
    (write) =>
      write.kind === 'clear' || before === null || !sameFieldValue(definition, before, write.value),
  )
  return {
    ops: opsFor(scope.itemId, definition.key, writes, loaded),
    undo: writes.map((write) => ({
      fieldKey: definition.key,
      layer: write.layer,
      before,
      beforeBasis: null,
      after: write.kind === 'set' ? write.value : null,
    })),
  }
}

/**
 * Why an Undo may not write this photo step, or null. The step comes back from the browser, so it
 * is taken only when it is, value for value, the photo's last write: nothing else can be put on
 * the item through Undo.
 */
async function photoUndoRefusal(
  scope: SheetScope,
  state: ItemState,
  step: ItemUndoStep,
): Promise<SheetErrorCode | null> {
  if (step.layer !== 'manual' || step.beforeBasis !== null) return 'read_only'
  const held = masterValue(state.doc, scope.itemId, step.fieldKey, 'manual')
  if (canonicalJson(held) !== canonicalJson(step.after)) return 'stale_value'
  const [last] = await withTenant(scope.pool, scope.tenantId, (tx) =>
    tx
      .select({ before: events.oldValue, after: events.newValue })
      .from(events)
      .where(
        and(
          eq(events.nodeId, scope.itemId),
          eq(events.fieldKey, step.fieldKey),
          eq(events.layer, 'manual'),
          eq(events.scope, 'master'),
        ),
      )
      .orderBy(desc(events.seq))
      .limit(1),
  )
  const written =
    last !== undefined &&
    canonicalJson(last.before ?? null) === canonicalJson(step.before) &&
    canonicalJson(last.after ?? null) === canonicalJson(step.after)
  return written ? null : 'read_only'
}

/**
 * One Save of the item panel (#1369): everything the person changed, planned field by field and
 * applied as one change set, all of it or nothing. Refused when a layer it writes, or the till's
 * value it was weighed against, is no longer what the panel showed (#829, #1165).
 */
export async function saveItem(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  input: SaveItemInput,
): Promise<SheetResult> {
  const state = await readState(scope)
  if (!state) return failed('not_found')
  const ops: ChangeSet['ops'] = []
  const undo: ItemUndoStep[] = []
  for (const fieldKey of new Set(input.edits.map((edit) => edit.fieldKey))) {
    const definition = state.fields.find((candidate) => candidate.key === fieldKey)
    if (!definition) return failed('not_found', undefined, fieldKey)
    if (await payModeRefused(scope, fieldKey)) return failed('read_only', undefined, fieldKey)
    const edits = input.edits.filter((edit) => edit.fieldKey === fieldKey)
    const loaded = input.loaded?.[fieldKey]
    const planned =
      definition.type === 'image'
        ? await planPhoto(scope, actor, state, definition, edits.at(-1), loaded)
        : planFieldEdits(state, scope.itemId, definition, edits, loaded)
    if ('ok' in planned) return planned
    ops.push(...planned.ops)
    undo.push(...planned.undo)
  }
  // Choosing how an item is ordered never shows it: where the stored setting is what hides it,
  // the switch's own hide goes on with the choice, and the one Undo takes both back (#1370).
  if (replacesHidingSetting(state, scope.itemId, ops)) {
    ops.push(
      ...setItemHiddenOps({
        itemId: scope.itemId as NodeId,
        hidden: true,
        status: state.doc.nodes.find((node) => node.id === scope.itemId)?.status ?? 'active',
      }),
    )
    undo.push(SWITCH_HIDE_STEP)
  }
  return commit(scope, services, actor, ops, undo)
}

/** The Undo step of the hide a Save put on: there was none before it. */
const SWITCH_HIDE_STEP: ItemUndoStep = {
  fieldKey: 'visible',
  layer: 'manual',
  before: null,
  beforeBasis: null,
  after: false,
}

/** True when `ops` change the ordering setting that hides the item, and the switch has no hide on. */
function replacesHidingSetting(state: ItemState, itemId: string, ops: ChangeSet['ops']): boolean {
  return (
    state.item.fields.order_mode?.value === 'hidden' &&
    ops.some((op) => 'fieldKey' in op && op.fieldKey === 'order_mode') &&
    !state.doc.values.some(
      (row) =>
        row.nodeId === itemId &&
        row.fieldKey === 'visible' &&
        row.layer === 'manual' &&
        row.value === false,
    )
  )
}

/**
 * Takes one Save back, as one change set: each layer it wrote gets the value it held before, and
 * only while it still holds what the save left. An override whose reference was older than the
 * till's value of today is written twice: apply() takes a new reference only for today's value,
 * and the older one goes back over it, so the mark "changed in the till" returns with it.
 */
export async function undoItemSave(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  steps: readonly ItemUndoStep[],
): Promise<SheetResult> {
  const state = await readState(scope)
  if (!state) return failed('not_found')
  const ops: ChangeSet['ops'] = []
  for (const step of steps) {
    const { fieldKey } = step
    // The one flag a Save writes is that hide, and its Undo only ever takes it off again.
    if (fieldKey === 'visible') {
      if (canonicalJson(step) !== canonicalJson(SWITCH_HIDE_STEP)) {
        return failed('read_only', undefined, fieldKey)
      }
      ops.push({
        op: 'clearField',
        node: { id: scope.itemId as NodeId },
        fieldKey,
        layer: 'manual',
        scope: 'master',
        expected: false,
      })
      continue
    }
    const definition = state.fields.find((candidate) => candidate.key === fieldKey)
    if (!definition) return failed('not_found', undefined, fieldKey)
    const context = contextFor(state, scope.itemId, definition)
    if (refusalFor(context) !== null || (await payModeRefused(scope, fieldKey))) {
      return failed('read_only', undefined, fieldKey)
    }
    if (definition.type === 'image') {
      const refusal = await photoUndoRefusal(scope, state, step)
      if (refusal) return failed(refusal, undefined, fieldKey)
    }
    const planned = undoOps(
      definition,
      scope.itemId,
      masterValue(state.doc, scope.itemId, fieldKey, 'till'),
      step,
    )
    if (planned === null) return failed('invalid_value', undefined, fieldKey)
    ops.push(...planned)
  }
  return commit(scope, services, actor, ops)
}

// --- history -----------------------------------------------------------------------------------

function actorOf(actor: string): { kind: HistoryActor['kind']; id: string | null } {
  if (actor.startsWith('user:')) return { kind: 'user', id: actor.slice(5) }
  // Restro's team is never named (D211).
  if (actor.startsWith('operator:')) return { kind: 'restro_team', id: null }
  if (actor.startsWith('integration:')) return { kind: 'integration', id: actor.slice(12) }
  return { kind: 'system', id: null }
}

/**
 * The item's own events, newest first, `HISTORY_PAGE_SIZE` at a time: pass the last `seq` seen as
 * `before` for the next page. Reads the append-only `events` table (rule 2). Venues may share an
 * item, and each has attributes of its own (#1447): only this venue's are in its history.
 */
export async function loadHistory(
  scope: SheetScope,
  services: SheetServices,
  before?: number,
): Promise<HistoryPage> {
  const attributes = await listAttributes(scope.pool, scope.see)
  const rows = await withTenant(scope.pool, scope.tenantId, (tx) =>
    tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.nodeId, scope.itemId),
          or(
            isNull(events.fieldKey),
            notLike(events.fieldKey, 'attr\\_%'),
            inArray(
              events.fieldKey,
              attributes.map(({ key }) => key),
            ),
          ),
          before === undefined ? undefined : lt(events.seq, before),
        ),
      )
      .orderBy(desc(events.seq))
      .limit(HISTORY_PAGE_SIZE + 1),
  )
  const page = rows.slice(0, HISTORY_PAGE_SIZE)
  const userIds = [
    ...new Set(
      page
        .map((row) => actorOf(row.actor))
        .flatMap((a) => (a.kind === 'user' && a.id ? [a.id] : [])),
    ),
  ]
  const names =
    userIds.length > 0 && services.userNames
      ? await services.userNames(userIds)
      : new Map<string, string>()
  const fields = fieldsWith(attributes)
  const entries: HistoryEntry[] = page.map((row) => {
    const who = actorOf(row.actor)
    const definition = fields.find((candidate) => candidate.key === row.fieldKey) ?? null
    return {
      seq: row.seq,
      at: row.at.toISOString(),
      fieldKey: row.fieldKey,
      definition,
      layer: row.layer,
      scope: row.scope,
      oldValue: row.oldValue ?? null,
      newValue: row.newValue ?? null,
      kind:
        row.op !== 'setField' && row.op !== 'clearField'
          ? 'structure'
          : row.oldValue == null
            ? 'set'
            : row.newValue == null
              ? 'cleared'
              : confirmedTranslations(row, definition)
                ? 'confirmed'
                : 'changed',
      op: row.op,
      actor: { kind: who.kind, name: who.id ? (names.get(who.id) ?? null) : null },
      source: row.source,
    }
  })
  const last = page.at(-1)
  return { entries, nextBefore: rows.length > HISTORY_PAGE_SIZE && last ? last.seq : null }
}

/**
 * A setField of our translations that wrote the same value again: a confirmation that they are
 * still right (#828). `apply()` writes an unchanged manual value only for a confirmation; an
 * override kept over a new till value (same value, new basis) is not one, so only the manual
 * layer of a localized field counts. Compared canonically, never by object identity.
 */
function confirmedTranslations(
  row: {
    readonly op: string
    readonly layer: string | null
    readonly oldValue: unknown
    readonly newValue: unknown
  },
  definition: FieldDefinition | null,
): boolean {
  return (
    row.op === 'setField' &&
    row.layer === 'manual' &&
    definition?.type === 'localized_text' &&
    canonicalJson(row.oldValue) === canonicalJson(row.newValue)
  )
}
