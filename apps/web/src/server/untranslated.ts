// What each language of a venue still lacks, for the list in its settings (#1374): items, sections
// and tags over all its menus, counted by the rule of the Studio's "To finish" line
// (`composer/untranslated.ts`). Reads only, and each menu once for every language together. The
// address of "Translate" goes only to a person who may edit the menu.
import {
  type Locale,
  liveEditions,
  type NodeId,
  resolve,
  serviceDate,
  VENUE_MENU_TEMPLATE,
  venueLanguages,
} from '@restro/core'
import { listTags } from '@restro/core/apply'
import { type Venue, withTenant } from '@restro/db'

import { studioDocument, studioMenus } from '@/composer/studio-reads'
import { landingHref, untranslatedIn } from '@/composer/untranslated'
import { buildComposerView } from '@/composer/view-model'
import { readNameFallbackNodeIds } from '@/connectors/sync-reads'

import { menuKeysToShow, menuToShow } from './composer/access'
import { getPool } from './db'
import { logError } from './log'
import { requireTenant } from './session'

export interface UntranslatedRow {
  readonly items: number
  readonly sections: number
  readonly tags: number
  /** Where "Translate" leads; null with nothing missing, or without the right to edit the menu. */
  readonly href: string | null
}

/** Per listed language of the venue. */
export type UntranslatedRows = Readonly<Partial<Record<Locale, UntranslatedRow>>>

async function count(tenantId: string, venue: Venue): Promise<UntranslatedRows> {
  const pool = getPool()
  const see = await menuToShow(venue.id)
  const [{ menus }, tags, nameFallbackIds] = await Promise.all([
    studioMenus(see, undefined),
    listTags(pool, see),
    withTenant(pool, tenantId, (tx) => readNameFallbackNodeIds(tx)),
  ])
  const locales = venueLanguages(venue).listed
  const now = new Date()
  const views = await Promise.all(
    menus.map(async (menu) => {
      const doc = await studioDocument(tenantId, menu.id as NodeId)
      const resolved = resolve(VENUE_MENU_TEMPLATE, doc, {
        venueScope: `venue:${venue.id}`,
        edition: liveEditions(venue.id, serviceDate(now, venue.timezone, venue.serviceDayEndsAt)),
        locales,
        now: now.toISOString(),
      })
      const view = buildComposerView({
        doc,
        resolved,
        displayLocale: locales[0] ?? 'bg_BG',
        nameFallbackIds,
        venueScope: `venue:${venue.id}`,
      })
      return { menuId: menu.id as NodeId, view }
    }),
  )
  return Object.fromEntries(
    locales.map((locale) => {
      const { landing, ...counts } = untranslatedIn(views, tags, locale)
      return [locale, { ...counts, href: landing && landingHref(venue.id, landing, locale) }]
    }),
  )
}

/** Null when the count fails: the list of languages works without it. */
export async function readUntranslated(venue: Venue): Promise<UntranslatedRows | null> {
  const { organization } = await requireTenant()
  try {
    const rows = await count(organization.id, venue)
    // "Translate" leads somewhere only for who may write that language's texts.
    const held = await menuKeysToShow(venue.id)
    const main = venueLanguages(venue).main
    const writes = (locale: string) =>
      locale === main
        ? held.includes('menu.item_name') || held.includes('menu.item_text')
        : held.includes('menu.item_translate')
    return Object.fromEntries(
      Object.entries(rows).map(([locale, row]) => [
        locale,
        writes(locale) ? row : { ...row, href: null },
      ]),
    )
  } catch (error) {
    logError('untranslated_read_failed', error)
    return null
  }
}
