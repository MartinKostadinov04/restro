// The menu import package loader (#893, D190). Every package here is made up: "Test Bar", invented
// items and prices, and 1x1 PNGs written inside the test. No venue's data is in this file.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ManualClock } from './engine/clock'
import {
  loadMenuPackage,
  MENU_PACKAGE_BASE,
  MenuPackageError,
  type MenuPackageInput,
} from './menu-package'
import {
  buildEngine,
  readScenarioFile,
  resolveScenarioFile,
  ScenarioFileSchema,
} from './scenario-file'

// A 1x1 transparent PNG.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

interface RawItem {
  [key: string]: unknown
  id: string
  type: 'product' | 'bundle'
  name: string
  category_id: string
  group_id: string
  description: string
  price: { amount_minor: number; amount: number; currency: string }
  image: { path: string; alt: string; [key: string]: unknown } | null
  variants: { name: string }[]
}

const item = (id: string, over: Partial<RawItem> = {}): RawItem => ({
  id,
  type: 'product',
  name: `Test item ${id}`,
  category_id: 'drinks',
  group_id: 'soft',
  description: `About ${id}`,
  serving: '330 ml',
  price: { amount_minor: 450, amount: 4.5, currency: 'EUR' },
  image: { path: `images/${id}.png`, alt: `Picture of ${id}`, note: 'ignored' },
  variants: [],
  allergens: null,
  alcohol_by_volume_percent: null,
  source: { note: 'ignored' },
  ...over,
})

interface RawPackage {
  [key: string]: unknown
  categories: { id: string; name: string }[]
  groups: { id: string; category_id: string; name: string; item_ids: string[] }[]
  counts: { products: number; bundles: number; total: number }
  items: RawItem[]
}

function testBar(): RawPackage {
  return {
    schema_version: '1.0.0',
    dataset_type: 'menu_import_test',
    language: 'bg',
    currency: 'EUR',
    venue: { name: 'Test Bar' },
    source: { note: 'made up' },
    categories: [
      { id: 'drinks', name: 'Drinks' },
      { id: 'food', name: 'Food' },
    ],
    groups: [
      { id: 'soft', category_id: 'drinks', name: 'Soft', item_ids: ['cola', 'soda'] },
      { id: 'beer', category_id: 'drinks', name: 'Beer', item_ids: ['lager'] },
      { id: 'snacks', category_id: 'food', name: 'Snacks', item_ids: ['nuts', 'party-box'] },
    ],
    counts: { products: 4, bundles: 1, total: 5 },
    items: [
      item('cola'),
      item('soda', {
        price: { amount_minor: 500, amount: 5, currency: 'EUR' },
        variants: [{ name: 'Lime' }, { name: 'Ginger' }, { name: 'Plain' }],
      }),
      item('lager', { group_id: 'beer', price: { amount_minor: 600, amount: 6, currency: 'EUR' } }),
      item('nuts', { category_id: 'food', group_id: 'snacks', image: null }),
      item('party-box', {
        type: 'bundle',
        category_id: 'food',
        group_id: 'snacks',
        description: 'Three lagers and nuts',
        price: { amount_minor: 2500, amount: 25, currency: 'EUR' },
        components: [{ name: 'Lager' }],
        total_component_volume_ml: 1500,
      }),
    ],
  }
}

const FILES = [
  'menu.json',
  ...['cola', 'soda', 'lager', 'party-box'].map((id) => `images/${id}.png`),
]

const base = readScenarioFile(MENU_PACKAGE_BASE)

function load(pkg: RawPackage | string, over: Partial<MenuPackageInput> = {}) {
  return loadMenuPackage({
    menuJson: typeof pkg === 'string' ? pkg : JSON.stringify(pkg),
    files: FILES,
    name: 'test-bar',
    base,
    ...over,
  })
}

function refusal(pkg: RawPackage | string, over: Partial<MenuPackageInput> = {}): string {
  try {
    load(pkg, over)
  } catch (error) {
    expect(error).toBeInstanceOf(MenuPackageError)
    return (error as Error).message
  }
  throw new Error('the package was accepted')
}

describe('the menu import package loader', () => {
  it('turns a package into a scenario and a neutral catalogue', () => {
    const { scenario, catalogue, counts } = load(testBar())
    expect(counts).toEqual({ products: 4, bundles: 1, total: 5 })
    expect(scenario.name).toBe('test-bar')
    expect(scenario.extends).toBe('club-biad')
    // Items come in the package's order, with the article the item's own id.
    expect(scenario.articles?.filter((a) => !a.tip).map((a) => a.id)).toEqual([
      'cola',
      'soda',
      'lager',
      'nuts',
      'party-box',
    ])
    expect(scenario.articles?.find((a) => a.id === 'soda')).toEqual({
      id: 'soda',
      name: 'Test item soda',
      priceMinor: 500,
      tip: false,
    })
    // A category with two groups nests them; one with a single group holds its items directly.
    const [drinks, food] = catalogue.sections
    expect(drinks?.items).toEqual([])
    expect(drinks?.groups.map((g) => [g.id, g.items.map((i) => i.id)])).toEqual([
      ['soft', ['cola', 'soda']],
      ['beer', ['lager']],
    ])
    expect(food?.groups).toEqual([])
    expect(food?.items.map((i) => i.id)).toEqual(['nuts', 'party-box'])
    // The description is carried in the catalogue only; the picture is a path and alt text.
    const cola = drinks?.groups[0]?.items[0]
    expect(cola).toMatchObject({
      description: 'About cola',
      priceMinor: 450,
      image: { path: 'images/cola.png', alt: 'Picture of cola' },
    })
    expect(food?.items[0]?.image).toBeNull()
    expect(JSON.stringify(scenario)).not.toContain('About cola')
  })

  it('makes an item with variants one item with a required +0 choice group', () => {
    const { scenario, catalogue } = load(testBar())
    expect(scenario.articles?.filter((a) => a.name.startsWith('Test item soda'))).toHaveLength(1)
    const soda = catalogue.sections[0]?.groups[0]?.items[1]
    expect(soda?.optionGroups).toEqual([
      {
        id: 'choice',
        name: { bg_BG: 'Избор', en_US: 'Choice' },
        min: 1,
        max: 1,
        options: [
          { id: 'v1', name: { bg_BG: 'Lime' }, priceDeltaMinor: 0 },
          { id: 'v2', name: { bg_BG: 'Ginger' }, priceDeltaMinor: 0 },
          { id: 'v3', name: { bg_BG: 'Plain' }, priceDeltaMinor: 0 },
        ],
      },
    ])
    // The scenario's menu block carries the same group, so the simulator knows every option.
    const menuItem = scenario.menu?.sections[0]?.items.find((i) => i.article === 'soda')
    expect(menuItem?.optionGroups).toEqual(soda?.optionGroups)
    expect(scenario.menu?.sections[0]?.items.find((i) => i.article === 'cola')).not.toHaveProperty(
      'optionGroups',
    )
  })

  it('makes a bundle one item with its own article and price, its description kept', () => {
    const { scenario, catalogue } = load(testBar())
    const box = catalogue.sections[1]?.items[1]
    expect(box).toMatchObject({
      id: 'party-box',
      article: 'party-box',
      priceMinor: 2500,
      description: 'Three lagers and nuts',
      optionGroups: [],
    })
    expect(scenario.articles?.find((a) => a.id === 'party-box')?.priceMinor).toBe(2500)
    expect(scenario.articles?.some((a) => a.id === 'lager')).toBe(true)
    expect(JSON.stringify(catalogue)).not.toContain('component')
  })

  it('takes the price from amount_minor and ignores a decimal amount that disagrees', () => {
    const pkg = testBar()
    pkg.items[0] = item('cola', { price: { amount_minor: 450, amount: 9.99, currency: 'EUR' } })
    expect(load(pkg).catalogue.sections[0]?.groups[0]?.items[0]?.priceMinor).toBe(450)
    // A decimal alone is no price.
    const noMinor = testBar()
    noMinor.items[0] = item('cola', { price: { amount: 4.5, currency: 'EUR' } as never })
    expect(() => load(noMinor)).toThrow(MenuPackageError)
    for (const bad of [4.5, -1, '450']) {
      const pkg2 = testBar()
      pkg2.items[0] = item('cola', {
        price: { amount_minor: bad as number, amount: 4.5, currency: 'EUR' },
      })
      expect(() => load(pkg2)).toThrow(MenuPackageError)
    }
  })

  it('keeps the base part-payment and tip articles and drops its open bills', () => {
    const { scenario } = load(testBar())
    const baseKept = (base.articles ?? []).filter((a) => a.partPayment === true || a.tip)
    expect(baseKept.length).toBeGreaterThan(0)
    for (const article of baseKept) expect(scenario.articles).toContainEqual(article)
    expect(scenario.articles?.some((a) => a.id === '6101')).toBe(false)
    expect(scenario.bills).toEqual([])
    expect(scenario.bars).toBeUndefined()
  })

  it('passes ScenarioFileSchema and the checks loadScenarioFile makes, written under its name', () => {
    const { scenario } = load(testBar(), { name: 'test-bar' })
    // Through JSON, as a file written under the name would be read back.
    const file = ScenarioFileSchema.parse(JSON.parse(JSON.stringify(scenario)))
    expect(file.name).toBe('test-bar')
    const resolved = resolveScenarioFile('test-bar', file, base)
    expect(resolved.scenario.bars).toEqual(base.bars)
    expect(resolved.scenario.tables).toEqual(base.tables)
    expect(resolved.scenario.logins).toHaveLength(base.logins?.length ?? 0)
    expect(resolved.switches.tipAsLine).toBe(true)
    expect(resolved.menu?.sections).toHaveLength(2)
    expect(() => buildEngine(resolved, { clock: new ManualClock() })).not.toThrow()
  })
})

describe('what the loader refuses', () => {
  it.each([
    ['schema_version', { schema_version: '2.0.0' }, 'schema_version'],
    ['dataset_type', { dataset_type: 'menu_real' }, 'dataset_type'],
    ['language', { language: 'en' }, 'language'],
    ['currency', { currency: 'BGN' }, 'currency'],
  ])('refuses a wrong %s by name', (_what, over, word) => {
    expect(refusal({ ...testBar(), ...over })).toContain(word)
  })

  it('refuses text that is not JSON without quoting it', () => {
    const line = refusal('{"name": "Secret Venue", oops')
    expect(line).not.toContain('Secret')
    expect(refusal('{}')).toContain('menu.json')
  })

  it('refuses an item priced in another currency', () => {
    const pkg = testBar()
    pkg.items[1] = item('soda', { price: { amount_minor: 500, amount: 5, currency: 'USD' } })
    expect(refusal(pkg)).toContain('soda')
  })

  it('refuses a group that lists an item that does not exist', () => {
    const pkg = testBar()
    pkg.groups[0]?.item_ids.push('ghost')
    expect(refusal(pkg)).toContain('ghost')
  })

  it('refuses an item in no group, and one in two', () => {
    const lost = testBar()
    lost.groups[2]?.item_ids.pop()
    expect(refusal(lost)).toContain('party-box')
    const twice = testBar()
    twice.groups[1]?.item_ids.push('cola')
    expect(refusal(twice)).toContain('cola')
  })

  it('refuses an item whose group or category disagrees with the group that lists it', () => {
    const group = testBar()
    group.items[0] = item('cola', { group_id: 'beer' })
    expect(refusal(group)).toContain('cola')
    const category = testBar()
    category.items[0] = item('cola', { category_id: 'food' })
    expect(refusal(category)).toContain('cola')
  })

  it('refuses a group in a category that does not exist', () => {
    const pkg = testBar()
    pkg.groups[0] = { id: 'soft', category_id: 'nowhere', name: 'Soft', item_ids: ['cola', 'soda'] }
    expect(refusal(pkg)).toContain('soft')
  })

  it('refuses a repeated id by that id', () => {
    const pkg = testBar()
    pkg.items.push(item('cola'))
    pkg.counts = { products: 5, bundles: 1, total: 6 }
    expect(refusal(pkg)).toContain('cola')
    const cat = testBar()
    cat.categories.push({ id: 'food', name: 'Again' })
    expect(refusal(cat)).toContain('food')
  })

  it('refuses counts that do not match, with the counts', () => {
    const pkg = testBar()
    pkg.counts = { products: 4, bundles: 1, total: 6 }
    expect(refusal(pkg)).toMatch(/counts\.total says 6, the package has 5/)
    pkg.counts = { products: 3, bundles: 2, total: 5 }
    expect(refusal(pkg)).toContain('counts.products')
  })

  it('refuses a name longer than the scenario allows, never cutting it', () => {
    const pkg = testBar()
    pkg.items[0] = item('cola', { name: 'x'.repeat(201) })
    expect(() => load(pkg)).toThrow(MenuPackageError)
    const variant = testBar()
    variant.items[1] = item('soda', { variants: [{ name: 'y'.repeat(201) }] })
    expect(() => load(variant)).toThrow(MenuPackageError)
    const ok = testBar()
    ok.items[0] = item('cola', { name: 'x'.repeat(200) })
    expect(load(ok).scenario.articles?.find((a) => a.id === 'cola')?.name).toHaveLength(200)
  })

  it('refuses an item id that is not lowercase letters, digits and hyphens', () => {
    const pkg = testBar()
    pkg.items[0] = item('Cola_1')
    pkg.groups[0] = {
      id: 'soft',
      category_id: 'drinks',
      name: 'Soft',
      item_ids: ['Cola_1', 'soda'],
    }
    expect(() => load(pkg)).toThrow(MenuPackageError)
  })

  it('refuses an item with the id of a base article that is kept', () => {
    const keptId = (base.articles ?? []).find((a) => a.partPayment === true || a.tip)?.id ?? ''
    const pkg = testBar()
    pkg.items[0] = item(keptId)
    pkg.groups[0] = { id: 'soft', category_id: 'drinks', name: 'Soft', item_ids: [keptId, 'soda'] }
    expect(refusal(pkg)).toContain(keptId)
  })

  it('refuses a missing image file by its path', () => {
    const line = refusal(testBar(), { files: FILES.filter((f) => f !== 'images/soda.png') })
    expect(line).toContain('soda')
  })

  it.each([
    'images/../menu.json',
    '../images/cola.png',
    '/images/cola.png',
    'C:/images/cola.png',
    'images/sub/cola.png',
    'images/Cola.png',
    'images/cola.jpg',
    'other/cola.png',
    'images/cola.png/..',
  ])('refuses the image path %s', (path) => {
    const pkg = testBar()
    pkg.items[0] = item('cola', { image: { path, alt: 'x' } })
    // Even if the folder lists it, the path shape decides.
    expect(refusal(pkg, { files: [...FILES, path] })).toContain('cola')
  })

  it('refuses a name that is not a scenario name', () => {
    expect(() => load(testBar(), { name: '../x' })).toThrow(MenuPackageError)
  })

  it('names ids and counts only: no name, price or description in any refusal', () => {
    const pkg = testBar()
    pkg.items[0] = item('cola', {
      name: 'Secret Name',
      description: 'Secret Description',
      price: { amount_minor: 987654, amount: 1, currency: 'USD' },
    })
    const line = refusal(pkg)
    for (const word of ['Secret', '987654']) expect(line).not.toContain(word)
  })
})

describe('ids, empty records, order and size limits', () => {
  it('refuses an id that breaks the id rule and never quotes it', () => {
    const entry = 'Кола с лед'
    const group = testBar()
    group.groups[0]?.item_ids.push(entry)
    expect(refusal(group)).not.toContain('Кола')
    const category = testBar()
    category.categories[0] = { id: 'Напитки и т.н.', name: 'Drinks' }
    expect(refusal(category)).not.toContain('Напитки')
    const groupId = testBar()
    groupId.groups[0] = {
      id: 'Меки напитки',
      category_id: 'drinks',
      name: 'Soft',
      item_ids: ['cola', 'soda'],
    }
    expect(refusal(groupId)).not.toContain('Меки')
    const itemCat = testBar()
    itemCat.items[0] = item('cola', { category_id: 'Храна' })
    expect(refusal(itemCat)).not.toContain('Храна')
  })

  it('refuses an empty group and an empty category, naming the id', () => {
    const emptyGroup = testBar()
    emptyGroup.groups[1] = { id: 'beer', category_id: 'drinks', name: 'Beer', item_ids: [] }
    emptyGroup.items = emptyGroup.items.filter((i) => i.id !== 'lager')
    emptyGroup.counts = { products: 3, bundles: 1, total: 4 }
    expect(refusal(emptyGroup)).toBe('group beer has no items')
    const emptyCategory = testBar()
    emptyCategory.categories.push({ id: 'empty-cat', name: 'Nothing' })
    expect(refusal(emptyCategory)).toBe('category empty-cat has no groups')
  })

  it('orders items within a group by the group, not by the items list', () => {
    const pkg = testBar()
    const [group] = pkg.groups
    if (group !== undefined) group.item_ids = ['soda', 'cola']
    expect(load(pkg).catalogue.sections[0]?.groups[0]?.items.map((i) => i.id)).toEqual([
      'soda',
      'cola',
    ])
  })

  it('refuses a menu.json over 2 MiB', () => {
    const pkg = testBar()
    pkg.padding = 'x'.repeat(2 * 1024 * 1024)
    expect(refusal(pkg)).toContain('2 MiB')
  })

  it('refuses more than 1000 items', () => {
    const pkg = testBar()
    const extra = Array.from({ length: 996 }, (_, i) => item(`extra-${i}`, { image: null }))
    pkg.items.push(...extra)
    pkg.groups[0]?.item_ids.push(...extra.map((i) => i.id))
    pkg.counts = { products: 1000, bundles: 1, total: 1001 }
    expect(refusal(pkg)).toContain('1000 items')
  })

  it('refuses a description over 2000 characters, naming the item', () => {
    const pkg = testBar()
    pkg.items[0] = item('cola', { description: 'd'.repeat(2001) })
    expect(refusal(pkg)).toBe('item cola has a description over 2000 characters')
    const ok = testBar()
    ok.items[0] = item('cola', { description: 'd'.repeat(2000) })
    expect(() => load(ok)).not.toThrow()
  })

  it('refuses more than 200 categories or groups', () => {
    const cats = testBar()
    for (let i = 0; i < 200; i++) cats.categories.push({ id: `cat-${i}`, name: 'c' })
    expect(refusal(cats)).toContain('200 categories')
    const groups = testBar()
    for (let i = 0; i < 200; i++) {
      groups.groups.push({ id: `grp-${i}`, category_id: 'drinks', name: 'g', item_ids: [] })
    }
    expect(refusal(groups)).toContain('200 groups')
  })
})

describe('a package folder on disk', () => {
  let dir = ''
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('loads from the file list of a folder with 1x1 PNGs', () => {
    dir = mkdtempSync(join(tmpdir(), 'test-bar-'))
    mkdirSync(join(dir, 'images'))
    writeFileSync(join(dir, 'menu.json'), JSON.stringify(testBar()))
    for (const id of ['cola', 'soda', 'lager', 'party-box']) {
      writeFileSync(join(dir, 'images', `${id}.png`), PNG)
    }
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) =>
      f.replaceAll('\\', '/'),
    )
    const out = load(JSON.stringify(testBar()), { files })
    expect(out.counts.total).toBe(5)
  })
})
