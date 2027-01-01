// The reads of "Fill in from a file" (D208): the list of a menu, what the rows of a list given back
// would do to it, and which pictures are stored already. Plain functions of a database pool, so
// tests run them against Postgres without a request; `actions.ts` wraps them. Nothing here writes
// (`save.ts` does).
import { ADMIN_URL_TTL_SECONDS, type AssetStore } from '@restro/assets'
import {
  type Actor,
  ALLERGENS,
  type AssetId,
  assetVariantFile,
  attributeColumn,
  type Can,
  checkAttributeLabel,
  DIETARY_LABELS,
  type FillListName,
  filledFields,
  fillKindOf,
  findAttributeByName,
  formatMoney,
  type ItemOption,
  isAttributeKey,
  isLocale,
  itemOptions,
  LOCALES,
  type Locale,
  type LocalizedText,
  localeToBcp47,
  type MenuDocument,
  type Money,
  mergeDocumentParts,
  type NodeId,
  namesPrice,
  parseAssetVariants,
  type ResolvedItem,
  type ResolvedSection,
  resolve,
  type VenueKey,
  venueLanguages,
  venueTemplate,
} from '@restro/core'
import {
  type Authority,
  claimStoredAssets,
  listAttributes,
  listTags,
  loadMenuDocument,
  loadUnplacedItems,
} from '@restro/core/apply'
import { assets, type DbPool, venues, withTenant } from '@restro/db'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { pickLocalized } from '@/fields/localized'
import { type FillCandidate, type FillMatch, matchRow } from '@/fill/match'
import { namesOptions, optionsCell } from '@/fill/options'
import {
  attributesIn,
  FILL_LIMITS,
  type FillAttribute,
  type FillCell,
  type FillKey,
  type FillList,
  type FillListItem,
  type FillListOption,
  type FillListSection,
  type FillMatched,
  type FillRow,
  type FillSettled,
  type FillStoredPicture,
  type FillTag,
  type FillTextKey,
} from '@/fill/rows'
import { ALLERGEN_NAMES, BETWEEN_WORDS, DIETARY_NAMES, type MayFill, mayFill } from '@/fill/words'
import { CDN_BASE } from '@/guest/cdn'
import { menuInUse } from '../composer/menu'
import { type LayerView, layerView, loadedValues } from '../item-sheet/layers'
import { ourText } from '../item-sheet/plan'
import type { SheetLoadedValues } from '../item-sheet/types'
import { logError } from '../log'
import {
  type FillAnswer,
  type FillNodeType,
  fillItemOf,
  optionsCalled,
  ownNames,
  planFill,
} from './plan'
import { percentText, portionText } from './portion'

/** Which menu of which venue, for which tenant. */
export interface FillScope {
  readonly pool: DbPool
  readonly tenantId: string
  readonly venueId: string
  readonly menuId: string
  /** That the person may see this venue's menu: what its list of menus asks for. */
  readonly see: Can<'menu.see'>
}

/** An item of the open menu: what a row is matched with, and what the list prints. */
export interface FillMenuItem extends FillCandidate {
  /** Its name in the venue's main language, else in one it has. */
  readonly name: string | undefined
  /** The section the list shows it under: the first one it is in; undefined = none. */
  readonly section: string | undefined
  readonly fields: ResolvedItem['fields']
  /** The name the POS gave it, in the venue's main language, else in one it has. */
  readonly posName: string | undefined
  /** Restro's own name, per language: empty where the POS's shows. */
  readonly ownName: LocalizedText
}

/** A section of the open menu, at any depth. */
export interface FillMenuSection extends FillCandidate {
  readonly name: string | undefined
  readonly ownName: LocalizedText
  /** What the section it is in is called; undefined = in none. */
  readonly inside: string | undefined
}

/** The open menu, read once for a whole list or a whole batch of rows. */
export interface FillMenu {
  readonly doc: MenuDocument
  readonly venueScope: `venue:${string}`
  /** The languages on the venue's list, its main one first. */
  readonly languages: readonly Locale[]
  /** Every item once: section by section in the menu's order, then those in no section by name. */
  readonly items: readonly FillMenuItem[]
  /** Every section once, in the menu's order, each before those inside it. */
  readonly menuSections: readonly FillMenuSection[]
  /** The venue's tags in their order, the archived ones too. */
  readonly tags: readonly FillTag[]
  /** Its own attributes in their order, those only staff see too. */
  readonly attributes: readonly FillAttribute[]
  /** The stored values of each item, section, group of options and option. */
  readonly valuesOf: ReadonlyMap<string, MenuDocument['values']>
  /** Which source each of them comes from. */
  readonly linksOf: ReadonlyMap<string, MenuDocument['links']>
  /** The options of each item that has any. */
  readonly optionsOf: ReadonlyMap<string, readonly ItemOption[]>
}

/** The texts of a localized value that hold something, in every language. */
function textsOf(field: { readonly value: unknown } | undefined): LocalizedText {
  const value = (field?.value ?? {}) as LocalizedText
  return Object.fromEntries(
    LOCALES.flatMap((locale) => (value[locale]?.trim() ? [[locale, value[locale]]] : [])),
  )
}

/** The menu with its Unsorted items; null when the venue is not the tenant's or the menu not its. */
export async function readFillMenu(scope: FillScope): Promise<FillMenu | null> {
  const { pool, tenantId, venueId, see } = scope
  const [venue] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select()
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt))),
  )
  if (!venue) return null
  const menuId = await menuInUse(see, scope.menuId, pool)
  if (menuId === null) return null
  const [placed, unplaced, tags, attributes] = await Promise.all([
    loadMenuDocument(pool, tenantId, menuId),
    loadUnplacedItems(pool, tenantId, menuId),
    listTags(pool, see, { includeArchived: true }),
    listAttributes(pool, see),
  ])
  const doc = mergeDocumentParts(placed, unplaced)
  const venueScope = `venue:${venueId}` as const
  // Every language on the venue's list (D218): a translation is filled in before guests see it.
  const { main, listed } = venueLanguages(venue)
  const languages = [...listed]
  const resolved = resolve(venueTemplate(attributes), doc, {
    venueScope,
    locales: languages,
    now: new Date().toISOString(),
  })

  const linksOf = new Map<string, MenuDocument['links'][number][]>()
  for (const link of doc.links) {
    linksOf.set(link.nodeId, [...(linksOf.get(link.nodeId) ?? []), link])
  }
  const valuesOf = new Map<string, MenuDocument['values'][number][]>()
  for (const row of doc.values) {
    const rows = valuesOf.get(row.nodeId)
    if (rows === undefined) valuesOf.set(row.nodeId, [row])
    else rows.push(row)
  }
  /** What a node is called: as it shows, as the POS says and as we say. */
  const namesOf = (id: string, fieldKey: string, shown: LocalizedText) => {
    const layers: LayerView = layerView(
      { values: valuesOf.get(id) ?? [] },
      id,
      fieldKey,
      venueScope,
    )
    const pos = textsOf(layers.till)
    return {
      names: [...new Set([...Object.values(shown), ...Object.values(pos)])],
      pos,
      ownName: ourText(layers),
    }
  }

  const menuSections: FillMenuSection[] = []
  const sectionsOf = new Map<NodeId, LocalizedText[]>()
  const visit = (section: ResolvedSection, inside?: string) => {
    const title = textsOf(section.fields.title)
    const { names, ownName } = namesOf(section.id, 'title', title)
    const name = pickLocalized(title, main)
    const found = { id: section.id, names, sections: [], price: undefined }
    menuSections.push({ ...found, name, ownName, inside })
    for (const id of section.itemIds) sectionsOf.set(id, [...(sectionsOf.get(id) ?? []), title])
    for (const child of section.children) visit(child, name)
  }
  for (const section of resolved.sections) visit(section)

  const itemOf = (item: ResolvedItem): FillMenuItem => {
    const shown = textsOf(item.fields.name)
    const { names, pos, ownName } = namesOf(item.id, 'name', shown)
    const titles = sectionsOf.get(item.id) ?? []
    const price = item.fields.price?.value as Money | null | undefined
    return {
      id: item.id,
      names,
      name: pickLocalized(shown, main),
      posName: pickLocalized(pos, main),
      ownName,
      sections: titles.flatMap((title) => Object.values(title)),
      section: titles[0] && pickLocalized(titles[0], main),
      // In the venue's main language, so a list reads the same whoever downloads it.
      price: price ? formatMoney(price.amount_minor, price.currency, main) : undefined,
      fields: item.fields,
    }
  }
  const shown = [...sectionsOf.keys()].flatMap((id) => resolved.items[id] ?? []).map(itemOf)
  const loose = Object.values(resolved.items)
    .filter((item) => !sectionsOf.has(item.id))
    .map(itemOf)
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '', localeToBcp47(main)))
  return {
    doc,
    venueScope,
    languages,
    items: [...shown, ...loose],
    menuSections,
    tags: tags.map(({ id, label, archived }) => ({
      id,
      name: pickLocalized(label, main) ?? '',
      names: Object.values(textsOf({ value: label })),
      archived,
    })),
    attributes: attributes.map(({ key, label, guestsSee }) => ({ key, label, guestsSee })),
    valuesOf,
    linksOf,
    optionsOf: itemOptions(doc),
  }
}

/** Why the attributes an upload asks for can't be made. */
export type FillAttributesRefusal = 'invalid_input' | 'not_allowed' | 'name_taken'

/**
 * The menu with the attributes an upload asks for beside the venue's own, as if they were made. All
 * of it is checked again here, however the upload was sent: that the person may make them, and that
 * no name is a price, is missing in the venue's main language, or names two of them.
 *
 * A name the venue has by now is refused while the upload is being looked at (`name_taken`). Once it
 * is saved that is the same upload sent again, or somebody else's: `startFillRun` takes the one there.
 */
export function withNewAttributes(
  menu: FillMenu,
  asked: readonly FillAttribute[],
  may: MayFill,
):
  | { readonly ok: true; readonly menu: FillMenu }
  | { readonly ok: false; readonly error: FillAttributesRefusal } {
  if (asked.length === 0) return { ok: true, menu }
  if (!may('new_attributes')) return { ok: false, error: 'not_allowed' }
  const [main = 'bg_BG'] = menu.languages
  const made: FillAttribute[] = []
  for (const { key, label, guestsSee } of asked) {
    const checked = checkAttributeLabel(label, { main, listed: menu.languages })
    if (
      !checked.ok ||
      Object.values(checked.label).some(namesPrice) ||
      [...menu.attributes, ...made].some((one) => one.key === key) ||
      findAttributeByName(made, checked.label) !== undefined
    ) {
      return { ok: false, error: 'invalid_input' }
    }
    made.push({ key, label: checked.label, guestsSee })
  }
  if (made.some(({ label }) => findAttributeByName(menu.attributes, label) !== undefined)) {
    return { ok: false, error: 'name_taken' }
  }
  return { ok: true, menu: { ...menu, attributes: [...menu.attributes, ...made] } }
}

/** What the Studio calls an attribute: its name in the venue's main language, else one it has. */
export const attributeName = ({ languages }: FillMenu, { label }: FillAttribute): string =>
  pickLocalized(textsOf({ value: label }), languages[0] ?? 'bg_BG') ?? ''

/**
 * One item or section of the menu, as the planner and the list read it: its own values alone, and
 * those under the attributes `cells` name.
 */
function partOfMenu(menu: FillMenu, id: string, nodeType: FillNodeType, cells: FillRow = {}) {
  const options = menu.optionsOf.get(id) ?? []
  const ids = new Set<string>([id, ...options.flatMap((one) => [one.id, one.groupId])])
  const doc = {
    values: [...ids].flatMap((one) => menu.valuesOf.get(one) ?? []),
    links: [...ids].flatMap((one) => menu.linksOf.get(one) ?? []),
  }
  const attributes = attributesIn(cells)
  const part = fillItemOf(doc, nodeType, id, menu.venueScope, options, attributes)
  return { doc, options, part }
}

const fillTextKey = <P extends 'menu_name' | 'description' | 'alt' | 'section_name'>(
  prefix: P,
  locale: Locale,
): FillTextKey<P> => `${prefix}.${locale}`

/** A text per language as the list's cells, in the languages on the venue's list. */
function textCells(
  prefix: Parameters<typeof fillTextKey>[0],
  text: LocalizedText,
  languages: readonly Locale[],
): FillRow {
  return Object.fromEntries(
    Object.entries(text).flatMap(([locale, one]) =>
      isLocale(locale) && languages.includes(locale) ? [[fillTextKey(prefix, locale), one]] : [],
    ),
  )
}

/** An item's texts under the venue's own attributes. */
const attributeCells = ({ attributes, languages, valuesOf, venueScope }: FillMenu, id: string) =>
  Object.fromEntries(
    attributes.flatMap(({ key }) => {
      // From its layers: what is resolved leaves out the attributes only staff see.
      const text = ourText(layerView({ values: valuesOf.get(id) ?? [] }, id, key, venueScope))
      return languages.flatMap((locale) =>
        text[locale] === undefined ? [] : [[attributeColumn(key, locale), text[locale]]],
      )
    }),
  ) as FillRow

/** The allergens, and the labels with the tags, of an item, as the upload reads them back. */
function wordCells(menu: FillMenu, fields: ResolvedItem['fields']): FillRow {
  const [main = 'bg_BG'] = menu.languages
  const language = main === 'bg_BG' ? 'bg' : 'en'
  const held = (key: string) => (fields[key]?.value ?? []) as readonly string[]
  const [allergens, dietary, tags] = [held('allergens'), held('dietary'), held('tags')]
  const print = (key: 'allergens' | 'labels', words: readonly string[]): FillRow =>
    words.length === 0 ? {} : { [key]: words.join(BETWEEN_WORDS) }
  return {
    ...print(
      'allergens',
      ALLERGENS.filter((one) => allergens.includes(one)).map(
        (one) => ALLERGEN_NAMES[language][one],
      ),
    ),
    ...print('labels', [
      ...DIETARY_LABELS.filter((one) => dietary.includes(one)).map(
        (one) => DIETARY_NAMES[language][one],
      ),
      // An archived tag stays on the item, and a file does not name it.
      ...menu.tags.flatMap(({ id, name, archived }) =>
        !archived && tags.includes(id) ? [name] : [],
      ),
    ]),
  }
}

/** The options of an item, as the POS calls them, and Restro's own names of them in each language. */
function optionCells(menu: FillMenu, id: string): Partial<FillListItem> {
  // The menu's other items are not read for one without options.
  if (!menu.optionsOf.has(id)) return {}
  const { options = [] } = partOfMenu(menu, id, 'item').part
  const called = optionsCalled(options, menu.languages[0] ?? 'bg_BG')
  const list = options.map(({ id: option, groupId }, at): FillListOption => {
    const { name, group } = called[at] ?? {}
    return {
      id: option,
      groupId,
      ...(name === undefined ? {} : { name }),
      ...(group === undefined ? {} : { group }),
    }
  })
  const names = menu.languages.flatMap((locale) => {
    const text = ownNames(options, locale)
    return text === undefined ? [] : [[optionsCell(locale), text]]
  })
  return { option_list: list, ...Object.fromEntries(names) }
}

/** The list of the menu, as the file prints it; `withPictures` adds the pictures' addresses. */
export function fillListOf(menu: FillMenu): FillList {
  const { languages } = menu
  const [main = 'bg_BG'] = languages
  return {
    languages,
    items: menu.items.map((item): FillListItem => {
      const { id, name, names, posName, ownName, section, sections, price, fields } = item
      const abv = fields.abv?.value as number | null | undefined
      const portion = fields.portion?.value as Parameters<typeof portionText>[0] | null | undefined
      const picture = fields.image?.value as { alt: LocalizedText } | null | undefined
      return {
        code: id,
        ...(section === undefined ? {} : { section }),
        ...(name === undefined ? {} : { name }),
        ...(posName === undefined ? {} : { pos_name: posName }),
        ...(price === undefined ? {} : { price }),
        ...textCells('menu_name', ownName, languages),
        ...(typeof abv === 'number' ? { abv: percentText(abv, main) } : {}),
        ...textCells('description', textsOf(fields.description), languages),
        ...(portion ? { portion: portionText(portion) } : {}),
        ...optionCells(menu, id),
        ...wordCells(menu, fields),
        ...textCells('alt', picture?.alt ?? {}, languages),
        ...attributeCells(menu, id),
        picture_now: Boolean(picture),
        names,
        sections,
      }
    }),
    sections: menu.menuSections.map(
      ({ id, name, names, ownName, inside }): FillListSection => ({
        code: id,
        ...(name === undefined ? {} : { section: name }),
        ...(inside === undefined ? {} : { inside }),
        ...textCells('section_name', ownName, languages),
        names,
      }),
    ),
    tags: menu.tags,
    attributes: menu.attributes,
  }
}

/**
 * The list with the address of each item's picture: its small published size, for the page shows many
 * at once; the original, by a link that expires, while the sizes are not made.
 */
export async function withPictures(
  { pool, tenantId }: FillScope,
  menu: FillMenu,
  list: FillList,
  store: () => Promise<AssetStore>,
): Promise<FillList> {
  const assetOf = new Map(
    menu.items.flatMap(({ id, fields }) => {
      const picture = fields.image?.value as { asset_id: string } | null | undefined
      return picture ? [[id as string, picture.asset_id]] : []
    }),
  )
  if (assetOf.size === 0) return list
  const stored = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ id: assets.id, storageKey: assets.storageKey, variants: assets.variants })
      .from(assets)
      .where(and(inArray(assets.id, [...assetOf.values()]), eq(assets.status, 'stored'))),
  )
  const urls = new Map<string, string>()
  const assetStore = await store()
  await Promise.all(
    stored.map(async ({ id, storageKey, variants }) => {
      const sizes = parseAssetVariants(variants)
      if (sizes !== null) {
        urls.set(id, `${CDN_BASE}/${assetVariantFile(id as AssetId, sizes.card)}`)
        return
      }
      if (!storageKey) return
      try {
        urls.set(id, await assetStore.getUrl(storageKey, ADMIN_URL_TTL_SECONDS))
      } catch (error) {
        logError('asset_url_failed', error)
      }
    }),
  )
  return {
    ...list,
    items: list.items.map((item) => {
      const url = urls.get(assetOf.get(item.code) ?? '')
      return url === undefined ? item : { ...item, picture_url: url }
    }),
  }
}

/**
 * Which of these SHA-256 checksums are uploads this organisation has stored, one asset each: one
 * with its phone sizes when there is one. Another organisation's is invisible (row-level security).
 */
export async function storedPictures(
  pool: DbPool,
  authority: Authority<'fill'>,
  { checksums, actor }: { readonly checksums: readonly string[]; readonly actor: Actor },
): Promise<FillStoredPicture[]> {
  // Claimed, not only read: the page goes on to use these instead of uploading the bytes again,
  // so the nightly photo cleanup must not take one meanwhile (#830).
  const rows = await claimStoredAssets(pool, authority, { checksums, origin: 'upload', actor })
  const found = new Map<string, FillStoredPicture>()
  for (const { id, checksum, variants } of rows) {
    if (checksum === null) continue
    const ready = parseAssetVariants(variants) !== null
    const had = found.get(checksum)
    if (had === undefined || (ready && !had.ready)) {
      found.set(checksum, { checksum, assetId: id, ready })
    }
  }
  return [...found.values()]
}

/** Which item a row is about: the person's own choice counts before what the row says. */
export type FillChoice =
  | FillMatch
  | { readonly kind: 'chosen'; readonly itemId: string }
  /** The item the person chose is not on this menu (any more). */
  | { readonly kind: 'left_out'; readonly reason: 'not_on_menu' }

/** Whether a row's cells name a section or fill in an item. */
const listOfRow = (cells: FillRow): FillListName =>
  Object.keys(cells).some((key) => fillKindOf(key)?.kind.of === 'section' && key !== 'section')
    ? 'sections'
    : 'items'

/** What a node on the menu is; undefined = it is not on it. */
export const typeOnMenu = (menu: FillMenu, id: string): FillNodeType | undefined =>
  menu.items.some((item) => item.id === id)
    ? 'item'
    : menu.menuSections.some((section) => section.id === id)
      ? 'section'
      : undefined

/**
 * The item or the section a row is about: the one the person chose for it, else the one its cells
 * name.
 */
export function itemOfRow(
  menu: FillMenu,
  { cells, itemId }: { readonly cells: FillRow; readonly itemId?: string | undefined },
): FillChoice {
  if (itemId === undefined) {
    const list = listOfRow(cells)
    return matchRow(cells, list === 'items' ? menu.items : menu.menuSections, list)
  }
  return typeOnMenu(menu, itemId) === undefined
    ? { kind: 'left_out', reason: 'not_on_menu' }
    : { kind: 'chosen', itemId }
}

/** A row given back, with its picture when that is up (`pending` = on its way). */
export interface FillRowInput {
  readonly cells: FillRow
  /** The item the person chose for the row. */
  readonly itemId?: string | undefined
  readonly asset?: AssetId | 'pending' | undefined
  /** What the person said the words of its allergens mean that Restro doesn't know. */
  readonly settled?: readonly FillSettled[]
  /** What they said the names of its options are for; 'leave' = the options stay as they are. */
  readonly matched?: 'leave' | FillMatched | undefined
  /** The options its item had when the file was made, as the file says; undefined = it doesn't. */
  readonly optionsNow?: string | undefined
  /** "Also replace what is already there", for this row. */
  readonly replace: boolean
}

export type { MayFill } from '@/fill/words'

/** What the person may fill in at the venue of this menu (D220). */
export const mayFillOf = (holds: (key: VenueKey) => boolean, menu: FillMenu): MayFill =>
  mayFill(holds, menu.languages[0] ?? 'bg_BG')

/**
 * A row without the cells the person may not fill in, and which those were. One under an attribute
 * the venue doesn't have is among them, whoever asks.
 */
export function allowedCells(
  cells: FillRow,
  may: MayFill,
  { attributes }: Pick<FillMenu, 'attributes'>,
): { readonly cells: FillRow; readonly refused: readonly FillCell[] } {
  const entries = Object.entries(cells) as [FillKey, string][]
  const known = new Set<string>(attributes.map(({ key }) => key))
  const allowed = (column: FillKey) => {
    const named = fillKindOf(column)?.kind.key
    return may(column) && (!isAttributeKey(named) || known.has(named))
  }
  return {
    cells: Object.fromEntries(entries.filter(([column]) => allowed(column))),
    refused: entries.flatMap(([column]) => (allowed(column) ? [] : [column as FillCell])),
  }
}

/** An option of an item as a preview showed it: what Save writes its name over. */
export interface FillLoadedOption {
  readonly id: string
  readonly groupId: string
  readonly name: SheetLoadedValues
}

/** The options of an item with what each name holds, in the POS's order. */
export const loadedOptions = (
  doc: Pick<MenuDocument, 'values'>,
  options: readonly ItemOption[],
): FillLoadedOption[] =>
  options.map(({ id, groupId }) => ({ id, groupId, name: loadedValues(doc, id, 'name') }))

/** What one row would do. */
export type FillRowPreview =
  | Extract<FillChoice, { kind: 'left_out' }>
  | (Exclude<FillChoice, { kind: 'left_out' }> & {
      /** The item as the preview names it. */
      readonly item: Pick<FillMenuItem, 'name' | 'section'>
      /** For a suggestion: what the row does once a person ticks it. */
      readonly cells: readonly FillAnswer[]
      /** What each field held: what Apply is based on. */
      readonly loaded: Readonly<Record<string, SheetLoadedValues>>
      /**
       * Its options, when the row names them: the same ones must be there when it is saved. Without
       * them when it has more than an upload takes, and no name of them is saved.
       */
      readonly options?: readonly FillLoadedOption[]
    })

/**
 * What `rows` would do to the menu, row by row in their order. A cell the person may not fill in is
 * answered as such, and the rest of its row as if it were not there.
 */
export function previewRows(
  menu: FillMenu,
  rows: readonly FillRowInput[],
  may: MayFill,
): FillRowPreview[] {
  return rows.map((row) => {
    const {
      cells: given,
      itemId: chosen,
      asset = null,
      replace,
      settled = [],
      matched,
      optionsNow,
    } = row
    const match = itemOfRow(menu, { cells: given, itemId: chosen })
    if (match.kind === 'left_out') return match
    const { itemId } = match
    const { cells, refused } = allowedCells(given, may, menu)
    const nodeType = typeOnMenu(menu, itemId) ?? 'item'
    // Only this item's values: the layers are looked up field by field, for up to 100 rows.
    const { doc, options: itsOptions, part } = partOfMenu(menu, itemId, nodeType, cells)
    const item = menu.items.find((candidate) => candidate.id === itemId)
    const section = menu.menuSections.find((candidate) => candidate.id === itemId)
    const { languages, tags, attributes } = menu
    const options = {
      ...{ languages, replace, asset, settled, matched, optionsNow },
      ...{ tags, attributes, may },
    }
    return {
      ...match,
      item: { name: item?.name ?? section?.name, section: item?.section },
      cells: [
        ...planFill(part, cells, options).cells,
        ...refused.map((cell): FillAnswer => ({ cell, answer: 'unusable', reason: 'not_allowed' })),
      ],
      loaded: Object.fromEntries(
        filledFields(nodeType, attributesIn(cells)).map((fieldKey) => [
          fieldKey,
          loadedValues(doc, itemId, fieldKey),
        ]),
      ),
      ...(namesOptions(cells) && itsOptions.length <= FILL_LIMITS.options
        ? { options: loadedOptions(doc, itsOptions) }
        : {}),
    }
  })
}
