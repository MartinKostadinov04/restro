// Demo Lounge for `pnpm db:seed:dev` (#26): a till venue on the seed's made-up barsy instance
// (`dev-seed.test`), beside the hand-made Demo Club Sofia, so the composer, Tables & QR and the
// settings behave as for a barsy venue on a fresh local database (the adjustments_01 acceptance
// guide's Pair A and Pair C). Demo Bar is a till venue too, but on the simulated POS, which has
// no settings and no Menu source part of its own; this one shows barsy's.
//
// Pure: the seed (`seed-demo-till.ts` here) does the database work, this file only describes the
// venue. Its menu is what a barsy pull would have written (the demo menu's pull, ./demo-menu.ts,
// over its own made-up catalogue, so its items are its own and Demo Club Sofia's stay as they
// are), and two name overrides: one the till's text still matches, and one the till's text has
// moved on from since it was written ("Overrides to review"). No real POS, no credentials: the
// instance is never connected, so the worker never syncs it.
import {
  type ChangeSet,
  type ChangeSetOp,
  type LocalizedText,
  type NodeId,
  newId,
} from '@restro/core'

import type { DemoCatalogue } from './demo-menu'

/** The venue, and the till venue (`bid`) its instance serves it from. */
export const DEMO_TILL_VENUE = { name: 'Demo Lounge', slug: 'demo-lounge' } as const
export const DEMO_TILL_BID = 1

/**
 * The instance's till venues: Demo Lounge's, and one no venue of ours uses yet, so "New venue ›
 * from an instance's venue" has one to pick.
 */
export const DEMO_TILL_VENUES: readonly { readonly bid: number; readonly name: string }[] = [
  { bid: DEMO_TILL_BID, name: DEMO_TILL_VENUE.name },
  { bid: 2, name: 'Demo Terrace' },
]

/** Its made-up catalogue: ids of their own (72xx, 56xxx), apart from the demo menu's. */
export const DEMO_TILL_CATALOGUE: DemoCatalogue = {
  sections: [
    { externalId: '7201', title: { bg_BG: 'Коктейли', en_US: 'Cocktails' } },
    { externalId: '7202', title: { bg_BG: 'Вино', en_US: 'Wine' } },
    { externalId: '7203', title: { bg_BG: 'Закуски', en_US: 'Snacks' } },
  ],
  items: [
    { externalId: '56001', section: 0, bg: 'Мохито', en: 'Mojito', priceMinor: 1200 },
    { externalId: '56002', section: 0, bg: 'Апероль шприц', en: 'Aperol Spritz', priceMinor: 1300 },
    { externalId: '56003', section: 1, bg: 'Бяло вино, чаша', priceMinor: 700 },
    { externalId: '56004', section: 1, bg: 'Червено вино, чаша', priceMinor: 700 },
    { externalId: '56005', section: 1, bg: 'Розе, бутилка', priceMinor: 3200, hiddenByBarsy: true },
    {
      externalId: '56006',
      section: 2,
      bg: 'Солени бадеми',
      en: 'Salted almonds',
      priceMinor: 600,
      allergens: ['nuts'],
    },
    { externalId: '56007', section: 2, bg: 'Плато сирена', en: 'Cheese board', priceMinor: 1800 },
    // In no category: it shows in Unsorted.
    { externalId: '56008', section: null, bg: 'Начос', en: 'Nachos', priceMinor: 1100 },
  ],
}

/** A name of ours over the till's, and the till's text it was written over (its basis). */
export interface DemoTillOverride {
  readonly externalId: string
  readonly value: LocalizedText
  readonly basis: LocalizedText
}

/**
 * The two name overrides: the Mojito's basis is the till's text today, so it is simply ours; the
 * Aperol Spritz's was written when the till still said "Апероль", so it waits for review.
 */
export const DEMO_TILL_OVERRIDES: readonly DemoTillOverride[] = [
  {
    externalId: '56001',
    value: { bg_BG: 'Мохито с мента', en_US: 'Mint Mojito' },
    basis: { bg_BG: 'Мохито', en_US: 'Mojito' },
  },
  {
    externalId: '56002',
    value: { bg_BG: 'Апероль с портокал', en_US: 'Aperol with orange' },
    basis: { bg_BG: 'Апероль' },
  },
]

/**
 * The overrides as one change set of the owner's (a person's change names its nodes by id), for
 * the items the pull made, by their article id; an override whose item is not there is left out.
 */
export function demoTillOverrideChangeSet(input: {
  readonly nodeIdByArticle: ReadonlyMap<string, NodeId>
  readonly userId: string
  readonly overrides?: readonly DemoTillOverride[]
  readonly observedAt?: string
}): ChangeSet {
  const ops: ChangeSetOp[] = (input.overrides ?? DEMO_TILL_OVERRIDES).flatMap((override) => {
    const id = input.nodeIdByArticle.get(override.externalId)
    if (id === undefined) return []
    return {
      op: 'setField',
      node: { id },
      fieldKey: 'name',
      layer: 'override',
      scope: 'master',
      value: override.value,
      basis: override.basis,
    }
  })
  return {
    id: newId('cs'),
    source: 'manual',
    jobId: newId('jb'),
    actor: `user:${input.userId}`,
    observedAt: input.observedAt ?? new Date().toISOString(),
    ops,
  }
}
