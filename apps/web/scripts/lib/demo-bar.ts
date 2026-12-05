// Demo Bar for `pnpm db:seed:dev` (#71; test-POS design §6): the third seed venue, on a `sim`
// instance. Its menu is what the venue's POS would have given: it is read from the SAME scenario
// file the simulator loads (`packages/connectors/sim-pos/scenarios/`), so the menu and the POS's
// catalogue can never drift apart, and written through `apply()` with POS provenance (till-layer
// values citing a source record), exactly as a barsy pull would be. Pure: the seed script
// (`seed-demo-bar.ts` here) does the database work, this file only reads the scenario and describes
// the change set.
//
// The web app never imports a connector package (dependency-cruiser), so the scenario is read from
// disk as plain JSON and checked with a schema of this file's own that holds only what the seed
// needs: the catalogue (names, prices), the tables' numbers and payment marks, and the menu.
//
// What the scenario's menu holds that no field carries yet: a pay-first mark on three bottle
// items. Part 2 (paying in the app) adds the payment-mode field; until then the mark stays in the
// scenario file and the items are written as ordinary ones.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  type ChangeSet,
  connectorLabel,
  type NodeId,
  SIM_CATALOGUE_MAPPING_VERSION,
  type SimCatalogue,
  type SimCatalogueExternalType,
  type SimCatalogueRecord,
  simCataloguePullChangeSet,
  simCatalogueSourceRecords,
  simGroupKey,
  simOptionKey,
  simRecordKey,
} from '@restro/core'
import { z } from 'zod'

/** The scenario the seed starts from (the one `pnpm sim:serve` starts from too). */
export const DEMO_BAR_SCENARIO = 'quiet-night'

/** The venue and its organisation's instance. */
export const DEMO_BAR_VENUE = { name: 'Demo Bar', slug: 'demo-bar' } as const
export const DEMO_BAR_INSTANCE_NAME = connectorLabel('sim')

/** Where `pnpm sim:serve` listens by default (`packages/connectors/sim-pos/src/control/server.ts`). */
export const DEMO_BAR_HOST = 'localhost:4010'

/** The till venue (`bid`) Demo Bar serves on its instance. */
export const DEMO_BAR_BID = 1

const SCENARIOS_DIR = fileURLToPath(
  new URL('../../../../packages/connectors/sim-pos/scenarios/', import.meta.url),
)

const Localized = z.object({ bg_BG: z.string().min(1), en_US: z.string().min(1).optional() })
const Option = z.object({
  id: z.string().min(1),
  name: Localized,
  priceDeltaMinor: z.int().nonnegative(),
})
const OptionGroup = z.object({
  id: z.string().min(1),
  name: Localized,
  min: z.int().nonnegative(),
  max: z.int().positive(),
  options: z.array(Option).min(1),
})
const MenuItem = z.object({
  article: z.string().min(1),
  name: Localized,
  soldOut: z.boolean().optional(),
  payment: z.enum(['on_the_bill', 'pay_first']).optional(),
  optionGroups: z.array(OptionGroup).optional(),
})
const MenuSection = z.object({ id: z.string().min(1), title: Localized, items: z.array(MenuItem) })

/** The parts of a scenario file the seed reads (it ignores the engine's switches and faults). */
const ScenarioPart = z.object({
  name: z.string(),
  extends: z.string().optional(),
  articles: z
    .array(z.object({ id: z.string(), name: z.string(), priceMinor: z.int(), tip: z.boolean() }))
    .optional(),
  tables: z
    .array(z.object({ id: z.string(), number: z.string(), payment: z.boolean() }))
    .optional(),
  menu: z.object({ sections: z.array(MenuSection).min(1) }).optional(),
})

/** What the seed takes from a scenario, base applied. */
export interface DemoBarScenario {
  readonly name: string
  readonly articles: ReadonlyMap<string, { readonly name: string; readonly priceMinor: number }>
  /** The POS's names of the payment tables: the venue's floor source marks them when they appear. */
  readonly paymentTableNames: readonly string[]
  readonly sections: readonly z.output<typeof MenuSection>[]
}

function readPart(name: string): z.output<typeof ScenarioPart> {
  if (!/^[a-z][a-z0-9-]{0,40}$/.test(name)) throw new Error(`"${name}" is not a scenario name`)
  const text = readFileSync(`${SCENARIOS_DIR}${name}.json`, 'utf8')
  return ScenarioPart.parse(JSON.parse(text))
}

/** Reads a scenario file (and the base it extends) from disk. */
export function loadDemoBarScenario(name: string = DEMO_BAR_SCENARIO): DemoBarScenario {
  const file = readPart(name)
  const base = file.extends === undefined ? null : readPart(file.extends)
  const articles = file.articles ?? base?.articles
  const tables = file.tables ?? base?.tables
  const menu = file.menu ?? base?.menu
  if (articles === undefined || tables === undefined || menu === undefined) {
    throw new Error(`scenario ${name} has no catalogue, floor or menu to seed`)
  }
  const known = new Map(articles.map((a) => [a.id, { name: a.name, priceMinor: a.priceMinor }]))
  for (const section of menu.sections) {
    for (const item of section.items) {
      if (!known.has(item.article)) {
        throw new Error(`the menu sells article ${item.article}, which the catalogue lacks`)
      }
    }
  }
  return {
    name,
    articles: known,
    paymentTableNames: tables.filter((t) => t.payment).map((t) => t.number),
    sections: menu.sections,
  }
}

// --- the records and the change set ---------------------------------------------------------------
// The pure part lives in core (`simCatalogueSourceRecords`, `simCataloguePullChangeSet`), where the
// worker's test-catalogue upload reaches it too (#895); this file only turns a scenario into that
// catalogue.

export type DemoBarExternalType = SimCatalogueExternalType

/** The mapping version the demo's POS values record. */
export const DEMO_BAR_MAPPING_VERSION = SIM_CATALOGUE_MAPPING_VERSION

/** The external id of an option group and of an option (the article's own id is the article's). */
export const groupKey = simGroupKey
export const optionKey = simOptionKey

/** The key `DemoBarPullInput.records` is keyed by. */
export const recordKey = simRecordKey

/** The scenario's menu as the catalogue one read of the simulated POS returns. */
export function demoBarCatalogue(scenario: DemoBarScenario): SimCatalogue {
  return {
    sections: scenario.sections.map((section) => ({
      id: section.id,
      title: section.title,
      items: section.items.map((item) => {
        const article = scenario.articles.get(item.article)
        if (article === undefined) throw new Error(`no article ${item.article}`)
        return {
          article: item.article,
          articleName: article.name,
          name: item.name,
          priceMinor: article.priceMinor,
          ...(item.soldOut === undefined ? {} : { soldOut: item.soldOut }),
          ...(item.optionGroups === undefined ? {} : { optionGroups: item.optionGroups }),
        }
      }),
    })),
  }
}

/** The tier-1 records the seed cites: one per category, article, option group and option. */
export function demoBarSourceRecords(scenario: DemoBarScenario): SimCatalogueRecord[] {
  return simCatalogueSourceRecords(demoBarCatalogue(scenario))
}

/** Inputs of `demoBarPullChangeSet`. */
export interface DemoBarPullInput {
  readonly scenario: DemoBarScenario
  readonly integrationId: string
  readonly venueId: string
  readonly menuId: NodeId
  /** `sr_` id of each record, by `<external type>:<external id>`. */
  readonly records: ReadonlyMap<string, string>
  readonly observedAt?: string
}

/**
 * What a read of the simulated POS's catalogue produces: the sections, items, option groups and
 * options with their links, the till-layer values (price and for-sale for this venue) and the
 * placements at the end of each section. A second run collapses onto the nodes that exist.
 */
export function demoBarPullChangeSet(input: DemoBarPullInput): ChangeSet {
  const { scenario, ...rest } = input
  return simCataloguePullChangeSet({ ...rest, catalogue: demoBarCatalogue(scenario) })
}
