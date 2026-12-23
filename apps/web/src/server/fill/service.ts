// The reads of "Fill in from a file" (D208): the list of a menu, what the rows of a list given back
// would do to it, and which pictures are stored already. Plain functions of a database pool, so
// tests run them against Postgres without a request; `actions.ts` wraps them. Nothing here writes
// (`save.ts` does).
import { ADMIN_URL_TTL_SECONDS, type AssetStore } from '@restro/assets'
import {
  type AssetId,
  assetVariantFile,
  formatMoney,
  isLocale,
  LOCALES,
  type Locale,
  type LocalizedText,
  localeToBcp47,
  type MenuDocument,
  type Money,
  mergeDocumentParts,
  type NodeId,
  parseAssetVariants,
  type ResolvedField,
  type ResolvedItem,
  type ResolvedSection,
  resolve,
  VENUE_MENU_TEMPLATE,
  venueLanguages,
} from '@restro/core'
import { loadMenuDocument, loadUnplacedItems } from '@restro/core/apply'
import { assets, type DbPool, venues, withTenant } from '@restro/db'
import { and, eq, inArray, isNull } from 'drizzle-orm'

import { pickLocalized } from '@/fields/localized'
import { type FillCandidate, type FillMatch, matchRow } from '@/fill/match'
import type { FillList, FillListItem, FillRow, FillStoredPicture } from '@/fill/rows'
import { CDN_BASE } from '@/guest/cdn'
import { menuInUse } from '../composer/menu'
import { loadedValues } from '../item-sheet/layers'
import type { SheetLoadedValues } from '../item-sheet/types'
import { logError } from '../log'
import { FILL_FIELDS, type FillAnswer, type FillField, fillItemOf, planFill } from './plan'
import { portionText } from './portion'

/** Which menu of which venue, for which tenant. */
export interface FillScope {
  readonly pool: DbPool
  readonly tenantId: string
  readonly venueId: string
  readonly menuId: string
}

/** An item of the open menu: what a row is matched with, and what the list prints. */
export interface FillMenuItem extends FillCandidate {
  /** Its name in the venue's main language, else in one it has. */
  readonly name: string | undefined
  /** The section the list shows it under: the first one it is in; undefined = none. */
  readonly section: string | undefined
  readonly fields: ResolvedItem['fields']
}

/** The open menu, read once for a whole list or a whole batch of rows. */
export interface FillMenu {
  readonly doc: MenuDocument
  readonly venueScope: `venue:${string}`
  /** The languages the venue has switched on, its main one first. */
  readonly languages: readonly Locale[]
  /** Every item once: section by section in the menu's order, then those in no section by name. */
  readonly items: readonly FillMenuItem[]
}

/** The texts of a localized field that hold something, in every language. */
function textsOf(field: ResolvedField | undefined): LocalizedText {
  const value = (field?.value ?? {}) as LocalizedText
  return Object.fromEntries(
    LOCALES.flatMap((locale) => (value[locale]?.trim() ? [[locale, value[locale]]] : [])),
  )
}

/** The menu with its Unsorted items; null when the venue is not the tenant's or the menu not its. */
export async function readFillMenu(scope: FillScope): Promise<FillMenu | null> {
  const { pool, tenantId, venueId } = scope
  const [venue] = await withTenant(pool, tenantId, (tx) =>
    tx
      .select()
      .from(venues)
      .where(and(eq(venues.id, venueId), isNull(venues.archivedAt))),
  )
  if (!venue) return null
  const menuId = await menuInUse(tenantId, venueId, scope.menuId, pool)
  if (menuId === null) return null
  const [placed, unplaced] = await Promise.all([
    loadMenuDocument(pool, tenantId, menuId),
    loadUnplacedItems(pool, tenantId, menuId),
  ])
  const doc = mergeDocumentParts(placed, unplaced)
  const venueScope = `venue:${venueId}` as const
  // The owner's own switches, as the item sheet's: the languages a person may write here.
  const { main, owned } = venueLanguages(venue)
  const languages = [main, ...owned.filter((locale) => locale !== main)]
  const resolved = resolve(VENUE_MENU_TEMPLATE, doc, {
    venueScope,
    locales: languages,
    now: new Date().toISOString(),
  })

  const sectionsOf = new Map<NodeId, LocalizedText[]>()
  const visit = (section: ResolvedSection) => {
    const title = textsOf(section.fields.title)
    for (const id of section.itemIds) sectionsOf.set(id, [...(sectionsOf.get(id) ?? []), title])
    section.children.forEach(visit)
  }
  resolved.sections.forEach(visit)

  const itemOf = (item: ResolvedItem): FillMenuItem => {
    const names = textsOf(item.fields.name)
    const titles = sectionsOf.get(item.id) ?? []
    const price = item.fields.price?.value as Money | null | undefined
    return {
      id: item.id,
      names: Object.values(names),
      name: pickLocalized(names, main),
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
  return { doc, venueScope, languages, items: [...shown, ...loose] }
}

/** A text per language as the list's cells, in the languages the venue has switched on. */
function textCells(
  prefix: 'description' | 'alt',
  text: LocalizedText,
  languages: readonly Locale[],
): FillRow {
  return Object.fromEntries(
    Object.entries(text).flatMap(([locale, one]) =>
      isLocale(locale) && languages.includes(locale) ? [[`${prefix}.${locale}`, one]] : [],
    ),
  )
}

/** The list of the menu, as the file prints it; `withPictures` adds the pictures' addresses. */
export function fillListOf(menu: FillMenu): FillList {
  const { languages } = menu
  return {
    languages,
    items: menu.items.map((item): FillListItem => {
      const { id, name, names, section, sections, price, fields } = item
      const portion = fields.portion?.value as Parameters<typeof portionText>[0] | null | undefined
      const picture = fields.image?.value as { alt: LocalizedText } | null | undefined
      return {
        code: id,
        ...(section === undefined ? {} : { section }),
        ...(name === undefined ? {} : { name }),
        ...(price === undefined ? {} : { price }),
        ...textCells('description', textsOf(fields.description), languages),
        ...(portion ? { portion: portionText(portion) } : {}),
        ...textCells('alt', picture?.alt ?? {}, languages),
        picture_now: Boolean(picture),
        names,
        sections,
      }
    }),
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
  { pool, tenantId }: Pick<FillScope, 'pool' | 'tenantId'>,
  checksums: readonly string[],
): Promise<FillStoredPicture[]> {
  const rows = await withTenant(pool, tenantId, (tx) =>
    tx
      .select({ id: assets.id, checksum: assets.checksum, variants: assets.variants })
      .from(assets)
      .where(
        and(
          inArray(assets.checksum, [...checksums]),
          eq(assets.origin, 'upload'),
          eq(assets.status, 'stored'),
        ),
      )
      .orderBy(assets.id),
  )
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

/** The item a row is about: the one the person chose for it, else the one its cells name. */
export function itemOfRow(
  menu: FillMenu,
  { cells, itemId }: { readonly cells: FillRow; readonly itemId?: string | undefined },
): FillChoice {
  if (itemId === undefined) return matchRow(cells, menu.items)
  return menu.items.some((item) => item.id === itemId)
    ? { kind: 'chosen', itemId }
    : { kind: 'left_out', reason: 'not_on_menu' }
}

/** A row given back, with its picture when that is up (`pending` = on its way). */
export interface FillRowInput {
  readonly cells: FillRow
  /** The item the person chose for the row. */
  readonly itemId?: string | undefined
  readonly asset?: AssetId | 'pending' | undefined
  /** "Also replace what is already there", for this row. */
  readonly replace: boolean
}

/** What one row would do. */
export type FillRowPreview =
  | Extract<FillChoice, { kind: 'left_out' }>
  | (Exclude<FillChoice, { kind: 'left_out' }> & {
      /** The item as the preview names it. */
      readonly item: Pick<FillMenuItem, 'name' | 'section'>
      /** For a suggestion: what the row does once a person ticks it. */
      readonly cells: readonly FillAnswer[]
      /** What each field held: what Apply is based on. */
      readonly loaded: Readonly<Record<FillField, SheetLoadedValues>>
    })

/** What `rows` would do to the menu, row by row in their order. */
export function previewRows(menu: FillMenu, rows: readonly FillRowInput[]): FillRowPreview[] {
  return rows.map(({ cells, itemId: chosen, asset = null, replace }) => {
    const match = itemOfRow(menu, { cells, itemId: chosen })
    if (match.kind === 'left_out') return match
    const { itemId } = match
    // Only this item's values: the layers are looked up field by field, for up to 100 rows.
    const doc = { ...menu.doc, values: menu.doc.values.filter((row) => row.nodeId === itemId) }
    const item = menu.items.find((candidate) => candidate.id === itemId)
    const { languages, venueScope } = menu
    return {
      ...match,
      item: { name: item?.name, section: item?.section },
      cells: planFill(fillItemOf(doc, itemId, venueScope), cells, { languages, replace, asset })
        .cells,
      loaded: Object.fromEntries(
        FILL_FIELDS.map((fieldKey) => [fieldKey, loadedValues(doc, itemId, fieldKey)]),
      ) as Record<FillField, SheetLoadedValues>,
    }
  })
}
