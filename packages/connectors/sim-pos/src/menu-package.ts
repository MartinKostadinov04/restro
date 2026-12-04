// The menu import package, version 1.0.0 (D190, #893): the folder a venue's menu reaches us in for
// a test, a `menu.json` plus an `images/` folder with one PNG per record. This loader checks the
// package and turns it into two things:
//
// 1. a scenario file for the simulated POS that `extends` a shipped scenario and takes only the
//    package's articles and its menu block (every option the menu offers);
// 2. a neutral catalogue (sections, items, option groups, image paths) that a later job turns into
//    a change set.
//
// Pure: it gets the text of `menu.json` and the list of file names, and reads no disk. A package is
// a venue's data (D190), so an error or a log line names record ids and counts, never a name, a
// price or a description, and a JSON error never quotes the text.
//
// Prices come from `price.amount_minor` only, an integer (rule 8): the decimal `amount` is never
// read. Every key the loader does not use is ignored: the format carries notes we do not read.

import { z } from 'zod'

import { type ScenarioFile, ScenarioFileSchema, type ScenarioMenu } from './scenario-file'

/** The only format version and dataset type the loader accepts. */
export const MENU_PACKAGE_VERSION = '1.0.0'
export const MENU_PACKAGE_DATASET = 'menu_import_test'

/** The scenario a package extends when the caller names none. */
export const MENU_PACKAGE_BASE = 'club-biad'

/** The name of the one required option group a variant item gets, and its id. */
export const VARIANT_GROUP_ID = 'choice'
export const VARIANT_GROUP_NAME = { bg_BG: 'Избор', en_US: 'Choice' } as const

const MAX_TEXT = 200
/** What a package may hold; one over is refused with a line that names the limit. */
export const MAX_MENU_JSON_BYTES = 2 * 1024 * 1024
export const MAX_ITEMS = 1000
export const MAX_DESCRIPTION = 2000
export const MAX_CATEGORIES = 200
export const MAX_GROUPS = 200
const IMAGE_PATH = /^images\/[a-z0-9-]+\.png$/
const ITEM_ID = /^[a-z0-9-]+$/

/** Thrown for a package that is malformed or inconsistent. The message holds ids and counts only. */
export class MenuPackageError extends Error {
  override name = 'MenuPackageError'
}

// --- the package, as far as the loader reads it ---------------------------------------------------

const Text = z.string().min(1).max(MAX_TEXT)
// Every id follows the item-id rule, so an id is safe to put in an error line (D190: ids and counts).
const RecordId = z.string().regex(ITEM_ID).max(MAX_TEXT)

const PackageSchema = z.object({
  schema_version: z.string(),
  dataset_type: z.string(),
  language: z.string(),
  currency: z.string(),
  categories: z.array(z.object({ id: RecordId, name: Text })),
  groups: z.array(
    z.object({
      id: RecordId,
      category_id: RecordId,
      name: Text,
      item_ids: z.array(RecordId),
    }),
  ),
  counts: z.object({ products: z.int(), bundles: z.int(), total: z.int() }),
  items: z.array(
    z.object({
      id: RecordId,
      type: z.enum(['product', 'bundle']),
      name: Text,
      category_id: RecordId,
      group_id: RecordId,
      description: z.string(),
      price: z.object({ amount_minor: z.int().nonnegative(), currency: z.string() }),
      image: z.object({ path: z.string(), alt: z.string().optional() }).nullable().optional(),
      variants: z.array(z.object({ name: Text })).optional(),
    }),
  ),
})

// --- the outputs ----------------------------------------------------------------------------------

type OptionGroup = NonNullable<
  NonNullable<ScenarioMenu['sections'][number]['items'][number]['optionGroups']>
>[number]

export interface CatalogueItem {
  /** The package's item id; also the simulated POS's article id. */
  readonly id: string
  readonly name: string
  readonly description: string
  readonly priceMinor: number
  readonly article: string
  readonly optionGroups: readonly OptionGroup[]
  /** The picture's relative path and alt text, or none. */
  readonly image: { readonly path: string; readonly alt: string } | null
}

export interface CatalogueGroup {
  readonly id: string
  readonly name: string
  readonly items: readonly CatalogueItem[]
}

/** A category. With one group the items are held directly and `groups` is empty. */
export interface CatalogueSection {
  readonly id: string
  readonly name: string
  readonly items: readonly CatalogueItem[]
  readonly groups: readonly CatalogueGroup[]
}

export interface Catalogue {
  readonly sections: readonly CatalogueSection[]
}

export interface MenuPackageInput {
  /** The text of `menu.json`. */
  readonly menuJson: string
  /** The package folder's files, as paths relative to it (`menu.json`, `images/<name>.png`). */
  readonly files: readonly string[]
  /** The name the scenario is written under (`^[a-z][a-z0-9-]{0,40}$`). */
  readonly name: string
  /** The shipped scenario it extends, already read (`readScenarioFile(MENU_PACKAGE_BASE)`). */
  readonly base: ScenarioFile
}

export interface LoadedMenuPackage {
  readonly scenario: ScenarioFile
  readonly catalogue: Catalogue
  readonly counts: { readonly products: number; readonly bundles: number; readonly total: number }
}

function refuse(line: string): never {
  throw new MenuPackageError(line)
}

/** Checks a package and builds its scenario and catalogue. Throws `MenuPackageError`. */
export function loadMenuPackage(input: MenuPackageInput): LoadedMenuPackage {
  if (Buffer.byteLength(input.menuJson, 'utf8') > MAX_MENU_JSON_BYTES) {
    refuse('menu.json is over the 2 MiB limit')
  }
  let raw: unknown
  try {
    raw = JSON.parse(input.menuJson)
  } catch {
    // The parser's own message quotes the text: say nothing of it.
    return refuse('menu.json is not valid JSON')
  }
  // The version, dataset, language and currency are named before the rest is read.
  const head = z
    .object({
      schema_version: z.string(),
      dataset_type: z.string(),
      language: z.string(),
      currency: z.string(),
    })
    .safeParse(raw)
  if (!head.success) refuse('menu.json lacks schema_version, dataset_type, language or currency')
  if (head.data.schema_version !== MENU_PACKAGE_VERSION) {
    refuse(`schema_version is not ${MENU_PACKAGE_VERSION}`)
  }
  if (head.data.dataset_type !== MENU_PACKAGE_DATASET) {
    refuse(`dataset_type is not ${MENU_PACKAGE_DATASET}`)
  }
  if (head.data.language !== 'bg') refuse('language is not bg')
  if (head.data.currency !== 'EUR') refuse('currency is not EUR')

  const parsed = PackageSchema.safeParse(raw)
  if (!parsed.success) {
    // Paths and codes only: a message may carry the offending value.
    const where = [...new Set(parsed.error.issues.map((issue) => pathOf(issue.path)))].slice(0, 5)
    return refuse(
      `menu.json is not a menu import package (${parsed.error.issues.length} problems, at ${where.join(', ')})`,
    )
  }
  const pkg = parsed.data
  if (pkg.items.length > MAX_ITEMS) refuse(`the package has more than ${MAX_ITEMS} items`)
  if (pkg.categories.length > MAX_CATEGORIES) {
    refuse(`the package has more than ${MAX_CATEGORIES} categories`)
  }
  if (pkg.groups.length > MAX_GROUPS) refuse(`the package has more than ${MAX_GROUPS} groups`)
  for (const item of pkg.items) {
    if (item.description.length > MAX_DESCRIPTION) {
      refuse(`item ${item.id} has a description over ${MAX_DESCRIPTION} characters`)
    }
  }

  const files = new Set(input.files)
  const categories = indexUnique(pkg.categories, 'category')
  indexUnique(pkg.groups, 'group')
  const items = indexUnique(pkg.items, 'item')
  if (pkg.categories.length === 0) refuse('the package has no categories')

  const products = pkg.items.filter((item) => item.type === 'product').length
  const bundles = pkg.items.length - products
  for (const [key, said, found] of [
    ['products', pkg.counts.products, products],
    ['bundles', pkg.counts.bundles, bundles],
    ['total', pkg.counts.total, pkg.items.length],
  ] as const) {
    if (said !== found) refuse(`counts.${key} says ${said}, the package has ${found}`)
  }

  // Each group is in a category, lists items that exist, and each item is in exactly one group.
  const groupOf = new Map<string, string>()
  for (const group of pkg.groups) {
    if (group.item_ids.length === 0) refuse(`group ${group.id} has no items`)
    if (!categories.has(group.category_id)) {
      refuse(`group ${group.id} is in category ${group.category_id}, which does not exist`)
    }
    for (const itemId of group.item_ids) {
      const item = items.get(itemId)
      if (item === undefined) refuse(`group ${group.id} lists item ${itemId}, which does not exist`)
      const earlier = groupOf.get(itemId)
      if (earlier !== undefined) refuse(`item ${itemId} is in groups ${earlier} and ${group.id}`)
      groupOf.set(itemId, group.id)
      if (item.group_id !== group.id) refuse(`item ${itemId} says its group is ${item.group_id}`)
      if (item.category_id !== group.category_id) {
        refuse(`item ${itemId} says its category is ${item.category_id}`)
      }
    }
  }
  for (const category of pkg.categories) {
    if (!pkg.groups.some((group) => group.category_id === category.id)) {
      refuse(`category ${category.id} has no groups`)
    }
  }
  for (const item of pkg.items) {
    if (!groupOf.has(item.id)) refuse(`item ${item.id} is in no group`)
    if (item.price.currency !== 'EUR')
      refuse(`item ${item.id} is priced in a currency other than EUR`)
  }

  // Articles the package's own never replace: the base's part-payment article (#585) and its tip
  // article (the base's `tipAsLine` needs one).
  const kept = (input.base.articles ?? []).filter(
    (article) => article.partPayment === true || article.tip,
  )
  for (const article of kept) {
    if (items.has(article.id)) refuse(`item ${article.id} has the id of a base article`)
  }

  // --- the catalogue ----------------------------------------------------------------------------
  const catalogueItem = (item: (typeof pkg.items)[number]): CatalogueItem => {
    const variants = item.variants ?? []
    const optionGroups: OptionGroup[] =
      variants.length === 0
        ? []
        : [
            {
              id: VARIANT_GROUP_ID,
              name: { ...VARIANT_GROUP_NAME },
              min: 1,
              max: 1,
              options: variants.map((variant, index) => ({
                id: `v${index + 1}`,
                name: { bg_BG: variant.name },
                priceDeltaMinor: 0,
              })),
            },
          ]
    let image: CatalogueItem['image'] = null
    if (item.image !== null && item.image !== undefined) {
      if (!IMAGE_PATH.test(item.image.path))
        refuse(`item ${item.id} has an image path that is not allowed`)
      if (!files.has(item.image.path)) {
        refuse(`item ${item.id} has an image that is not in the folder`)
      }
      image = { path: item.image.path, alt: item.image.alt ?? '' }
    }
    return {
      id: item.id,
      name: item.name,
      description: item.description,
      priceMinor: item.price.amount_minor,
      article: item.id,
      optionGroups,
      image,
    }
  }

  const sections: CatalogueSection[] = pkg.categories.map((category) => {
    const own = pkg.groups.filter((group) => group.category_id === category.id)
    const made = own.map((group) => ({
      id: group.id,
      name: group.name,
      // The group's own order.
      items: group.item_ids.flatMap((id) => {
        const found = items.get(id)
        return found === undefined ? [] : [catalogueItem(found)]
      }),
    }))
    return own.length === 1
      ? { id: category.id, name: category.name, items: made[0]?.items ?? [], groups: [] }
      : { id: category.id, name: category.name, items: [], groups: made }
  })

  // --- the scenario -----------------------------------------------------------------------------
  const menu: ScenarioMenu = {
    sections: sections.map((section) => ({
      id: section.id,
      title: { bg_BG: section.name },
      items: [...section.items, ...section.groups.flatMap((group) => group.items)].map((item) => ({
        article: item.article,
        name: { bg_BG: item.name },
        ...(item.optionGroups.length === 0 ? {} : { optionGroups: [...item.optionGroups] }),
      })),
    })),
  }
  const candidate = {
    name: input.name,
    extends: input.base.name,
    description: `A test catalogue loaded from a menu import package: ${pkg.items.length} items in ${pkg.categories.length} categories (D190).`,
    // The base's open bills name base articles this scenario no longer sells.
    bills: [],
    articles: [
      ...kept,
      ...pkg.items.map((item) => ({
        id: item.id,
        name: item.name,
        priceMinor: item.price.amount_minor,
        tip: false,
      })),
    ],
    menu,
  }
  const scenario = ScenarioFileSchema.safeParse(candidate)
  if (!scenario.success) {
    const where = [...new Set(scenario.error.issues.map((issue) => pathOf(issue.path)))].slice(0, 5)
    return refuse(`the scenario does not check out (at ${where.join(', ')})`)
  }
  return {
    scenario: scenario.data,
    catalogue: { sections },
    counts: { products, bundles, total: pkg.items.length },
  }
}

function pathOf(path: readonly PropertyKey[]): string {
  return path.map((part) => (typeof part === 'number' ? `[${part}]` : String(part))).join('.')
}

/** Indexes records by id; a repeated id is refused by that id. */
function indexUnique<T extends { readonly id: string }>(
  records: readonly T[],
  kind: string,
): Map<string, T> {
  const index = new Map<string, T>()
  for (const record of records) {
    if (index.has(record.id)) refuse(`${kind} id ${record.id} appears twice`)
    index.set(record.id, record)
  }
  return index
}
