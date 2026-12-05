// A read of the simulated POS's catalogue, as a change set (#71, #895; D190). Two callers write a
// sim venue's menu from a catalogue the simulator also serves: the dev seed (Demo Bar and the demo
// club, from a shipped scenario) and the worker's `catalogue-upload` job (from an operator's test
// `menu.json`). Both describe the catalogue in this file's neutral shape and get the same records
// and the same change set: POS provenance (till-layer values citing a source record), exactly as a
// barsy pull would write them, so a second read collapses onto the nodes that exist.
//
// Pure: no I/O and no connector import (the web app's seed and the worker both reach it).

import { type ChangeSet, type ChangeSetOp, type SourceLink, tillSource } from '../change-set'
import { type NodeId, newId } from '../ids'
import type { LocalizedText } from '../locales'

/** The mapping version the simulated POS's values record. */
export const SIM_CATALOGUE_MAPPING_VERSION = 1

/** The external types of the simulated POS's records (`TILL_LINK_TYPES.sim`). */
export type SimCatalogueExternalType = 'category' | 'article' | 'option_group' | 'option'

/** A text in the catalogue: Bulgarian always, English when the POS has one. */
export interface SimCatalogueText {
  readonly bg_BG: string
  readonly en_US?: string
}

export interface SimCatalogueOption {
  readonly id: string
  readonly name: SimCatalogueText
  readonly priceDeltaMinor: number
}

export interface SimCatalogueOptionGroup {
  readonly id: string
  readonly name: SimCatalogueText
  readonly min: number
  readonly max: number
  readonly options: readonly SimCatalogueOption[]
}

/** One item of a section: the article it sells, at the article's price. */
export interface SimCatalogueItem {
  /** The POS's article id. */
  readonly article: string
  /** The article's own name in the POS (its record). */
  readonly articleName: string
  /** The name the menu shows. */
  readonly name: SimCatalogueText
  readonly priceMinor: number
  /** The POS's own sold-out mark: not for sale at the venue. */
  readonly soldOut?: boolean
  readonly optionGroups?: readonly SimCatalogueOptionGroup[]
}

export interface SimCatalogueSection {
  readonly id: string
  readonly title: SimCatalogueText
  readonly items: readonly SimCatalogueItem[]
}

/** The catalogue as one read of the simulated POS returns it, in its order. */
export interface SimCatalogue {
  readonly sections: readonly SimCatalogueSection[]
}

/** The external id of an option group and of an option (the article's own id is the article's). */
export const simGroupKey = (article: string, group: string) => `${article}:${group}`
export const simOptionKey = (article: string, group: string, option: string) =>
  `${article}:${group}:${option}`

/** The key `SimCataloguePullInput.records` is keyed by. */
export const simRecordKey = (type: SimCatalogueExternalType, externalId: string) =>
  `${type}:${externalId}`

/** One tier-1 record of the read, in the shape `appendSourceRecords` takes. */
export interface SimCatalogueRecord {
  readonly externalType: SimCatalogueExternalType
  readonly externalId: string
  readonly raw: string
  readonly payload: unknown
}

/** The tier-1 records a read cites: one per category, article, option group and option. */
export function simCatalogueSourceRecords(catalogue: SimCatalogue): SimCatalogueRecord[] {
  const records: SimCatalogueRecord[] = []
  const add = (externalType: SimCatalogueExternalType, externalId: string, payload: object) =>
    records.push({ externalType, externalId, raw: JSON.stringify(payload), payload })
  for (const section of catalogue.sections) {
    add('category', section.id, { simulated: true, id: section.id, name: section.title.bg_BG })
    for (const item of section.items) {
      add('article', item.article, {
        simulated: true,
        id: item.article,
        name: item.articleName,
        price_minor: item.priceMinor,
      })
      for (const group of item.optionGroups ?? []) {
        add('option_group', simGroupKey(item.article, group.id), {
          simulated: true,
          id: group.id,
          min: group.min,
          max: group.max,
        })
        for (const option of group.options) {
          add('option', simOptionKey(item.article, group.id, option.id), {
            simulated: true,
            id: option.id,
            price_delta_minor: option.priceDeltaMinor,
          })
        }
      }
    }
  }
  return records
}

/** Inputs of `simCataloguePullChangeSet`. */
export interface SimCataloguePullInput {
  readonly catalogue: SimCatalogue
  readonly integrationId: string
  readonly venueId: string
  readonly menuId: NodeId
  /** `sr_` id of each record, by `simRecordKey(type, external id)`. */
  readonly records: ReadonlyMap<string, string>
  readonly observedAt?: string
  /** The job run the change set belongs to; a fresh `jb_` id when the caller keeps none. */
  readonly jobId?: string
  /**
   * Place an item only when it has no placement in the menu yet (`onlyIfUnplaced`, as a till
   * connector's sync does): a later read never puts back an item a person moved. The worker's
   * upload sets it; the dev seed, which writes a fresh menu, leaves it out.
   */
  readonly onlyIfUnplaced?: boolean
}

const eur = (amountMinor: number) => ({ amount_minor: amountMinor, currency: 'EUR' })
const text = (value: SimCatalogueText): LocalizedText =>
  value.en_US === undefined ? { bg_BG: value.bg_BG } : { bg_BG: value.bg_BG, en_US: value.en_US }

/**
 * What a read of the simulated POS's catalogue produces: the sections, items, option groups and
 * options with their links, the till-layer values (price and for-sale for this venue) and the
 * placements at the end of each section. A second run collapses onto the nodes that exist. Only
 * till-layer values: nothing of the manual layer (no picture, no description) is written.
 */
export function simCataloguePullChangeSet(input: SimCataloguePullInput): ChangeSet {
  const { integrationId, venueId, menuId, catalogue } = input
  const link = (externalType: SimCatalogueExternalType, externalId: string): SourceLink => ({
    integration: integrationId,
    externalType,
    externalId,
  })
  const venueScope = `venue:${venueId}` as const
  const record = (type: SimCatalogueExternalType, externalId: string) =>
    input.records.get(simRecordKey(type, externalId)) ?? ''
  const ops: ChangeSetOp[] = []

  const till = (
    type: SimCatalogueExternalType,
    externalId: string,
    fieldKey: string,
    value: unknown,
    scope: 'master' | `venue:${string}` = 'master',
  ): ChangeSetOp => ({
    op: 'setField',
    node: { link: link(type, externalId) },
    fieldKey,
    layer: 'till',
    scope,
    value: value as never,
    sourceRecordId: record(type, externalId),
    mappingVersion: SIM_CATALOGUE_MAPPING_VERSION,
  })

  for (const section of catalogue.sections) {
    const sectionLink = link('category', section.id)
    const sectionId = newId('nd')
    ops.push(
      {
        op: 'createNode',
        id: sectionId,
        nodeType: 'section',
        parent: { id: menuId },
        status: 'active',
        sortKey: 'end',
      },
      { op: 'linkSource', node: { id: sectionId }, link: sectionLink },
      till('category', section.id, 'title', text(section.title)),
    )
    for (const item of section.items) {
      const itemLink = link('article', item.article)
      const itemId = newId('nd')
      ops.push(
        { op: 'createNode', id: itemId, nodeType: 'item', parent: null, status: 'active' },
        { op: 'linkSource', node: { id: itemId }, link: itemLink },
        till('article', item.article, 'name', text(item.name)),
        till('article', item.article, 'price', eur(item.priceMinor), venueScope),
        // A sold-out article is the POS's own mark: not for sale at this venue (rule 5 only ever
        // makes it more cautious).
        till('article', item.article, 'for_sale', item.soldOut !== true, venueScope),
        till('article', item.article, 'visible', true),
        {
          op: 'setPlacement',
          item: { link: itemLink },
          section: { link: sectionLink },
          sortKey: 'end',
          ...(input.onlyIfUnplaced === true ? { onlyIfUnplaced: true } : {}),
        },
      )
      for (const group of item.optionGroups ?? []) {
        const key = simGroupKey(item.article, group.id)
        const groupLink = link('option_group', key)
        const groupId = newId('nd')
        ops.push(
          {
            op: 'createNode',
            id: groupId,
            nodeType: 'modifier_group',
            parent: { link: itemLink },
            status: 'active',
            sortKey: 'end',
          },
          { op: 'linkSource', node: { id: groupId }, link: groupLink },
          till('option_group', key, 'name', text(group.name)),
          till('option_group', key, 'min', group.min),
          till('option_group', key, 'max', group.max),
        )
        for (const option of group.options) {
          const optKey = simOptionKey(item.article, group.id, option.id)
          const optionId = newId('nd')
          ops.push(
            {
              op: 'createNode',
              id: optionId,
              nodeType: 'option',
              parent: { link: groupLink },
              status: 'active',
              sortKey: 'end',
            },
            { op: 'linkSource', node: { id: optionId }, link: link('option', optKey) },
            till('option', optKey, 'name', text(option.name)),
            till('option', optKey, 'price_delta', eur(option.priceDeltaMinor)),
          )
        }
      }
    }
  }

  return {
    id: newId('cs'),
    source: tillSource(integrationId),
    jobId: input.jobId ?? newId('jb'),
    actor: `integration:${integrationId}`,
    observedAt: input.observedAt ?? new Date().toISOString(),
    ops,
  }
}
