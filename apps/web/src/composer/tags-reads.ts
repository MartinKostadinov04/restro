// The Tags view's reads (D217), server side: the venue's tags and every menu in use, each read and
// resolved as Structure reads it, so the items and their names are the same ones.
import {
  type Locale,
  liveEditions,
  type NodeId,
  resolve,
  serviceDate,
  VENUE_MENU_TEMPLATE,
  venueLanguages,
} from '@restro/core'
import { attributesWaiting, listAttributes, listOptionHeadings, listTags } from '@restro/core/apply'
import type { Venue } from '@restro/db'
import { getLocale, getTranslations } from 'next-intl/server'

import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import { menuToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { loadTillLabels, tillLabelOf } from '@/server/till-label'

import { type AttributeRow, buildAttributeRows } from './attributes-data'
import { buildHeadingRows, type HeadingRow } from './headings-data'
import { studioDocument, studioMenus } from './studio-reads'
import { buildTagsData, type TagsData } from './tags-data'
import { buildComposerView } from './view-model'

export async function loadTagsData(
  tenantId: string,
  venue: Venue,
  requested: unknown,
): Promise<{
  data: TagsData
  /** The venue's attributes, which stand under its tags (#1447). */
  attributes: readonly AttributeRow[]
  /** The headings of options its POS sends, which stand under those. */
  headings: { readonly source: string; readonly rows: readonly HeadingRow[] }
  menuId: NodeId | null
  locales: readonly Locale[]
  /** The ones guests see: a tag without a name in one of them is hidden there (D220). */
  shownLocales: readonly Locale[]
}> {
  const pool = getPool()
  const see = await menuToShow(venue.id)
  const [{ menus, current }, tags, attributes, waiting, translations, tillLabels, uiLocale, t] =
    await Promise.all([
      studioMenus(see, requested),
      listTags(pool, see, { includeArchived: true }),
      listAttributes(pool, see),
      attributesWaiting(pool, see),
      listOptionHeadings(pool, see),
      loadTillLabels(pool, tenantId),
      getLocale(),
      getTranslations('composer'),
    ])
  // Every listed language, also one guests do not see yet (D218 point 8); the main one first.
  const { listed: locales, shown: shownLocales } = venueLanguages(venue)
  const now = new Date()
  const displayLocale = toDataLocale(isAdminLocale(uiLocale) ? uiLocale : 'bg')
  const views = await Promise.all(
    menus.map(async (menu) => {
      const doc = await studioDocument(tenantId, menu.id as NodeId)
      const resolved = resolve(VENUE_MENU_TEMPLATE, doc, {
        venueScope: `venue:${venue.id}`,
        edition: liveEditions(venue.id, serviceDate(now, venue.timezone, venue.serviceDayEndsAt)),
        locales,
        now: now.toISOString(),
      })
      return {
        doc,
        resolved,
        name: menu.name ?? venue.name,
        view: buildComposerView({
          doc,
          resolved,
          displayLocale,
          heldNewIds: [],
          tags,
          tillLabel: tillLabelOf(doc.links, tillLabels),
          nameFallbackIds: [],
          venueScope: `venue:${venue.id}`,
        }),
      }
    }),
  )
  const rows = tags.map((tag) => ({
    id: tag.id,
    label: tag.label,
    color: tag.color,
    archived: tag.archived,
  }))
  const data = buildTagsData(views, rows, {
    unnamedItem: t('unnamedItem'),
    untitledSection: t('untitledSection'),
    unsorted: t('unsorted'),
  })
  const listed = new Set(Object.keys(data.items) as NodeId[])
  return {
    data,
    attributes: buildAttributeRows(
      attributes,
      views.map(({ doc }) => doc),
      listed,
      waiting,
    ),
    headings: {
      source: views.map(({ doc }) => tillLabelOf(doc.links, tillLabels)).find(Boolean) ?? '',
      rows: buildHeadingRows(views, translations, listed, locales),
    },
    menuId: (current?.id as NodeId | undefined) ?? null,
    locales,
    shownLocales,
  }
}
