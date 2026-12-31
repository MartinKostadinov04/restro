// The Studio tab, a server component (U4), with its views (D92, D129, D217):
//
// - Structure: the menu the URL names (`?menu=`, else the live one; one of the venue's several,
//   D88; the menu's name in the title switches menu, #1367). It reads the
//   menu document and the items that sit in no section (core/apply, read side), resolves it for this
//   venue and hands the client component a plain view.
// - Design: a page of its own (`/venues/<id>/design`), which reads its own data; the subtab only
//   leads there.
// - Tags: the venue's tags and the guests' filter (./tags-subtab.tsx).
//
// Nothing here writes: the writes are the server actions in ./actions.ts, `@/server/menus-actions`
// and the filter switch's own.
import {
  CurrencySchema,
  liveEditions,
  type NodeId,
  resolve,
  serviceDate,
  VENUE_MENU_TEMPLATE,
  venueLanguages,
} from '@restro/core'
import { listTags, loadHeldNewItemIds } from '@restro/core/apply'
import { type Venue, withTenant } from '@restro/db'
import { getLocale } from 'next-intl/server'
import { Suspense } from 'react'
import { readNameFallbackNodeIds } from '@/connectors/sync-reads'
import { isAdminLocale, toDataLocale } from '@/i18n/locales'
import { menuToShow } from '@/server/composer/access'
import { readItemPayFirstDefault } from '@/server/composer/pay-first'
import { getPool } from '@/server/db'
import { canEditMenu, canManageIntegration } from '@/server/roles'
import { tillLabelOfVenue } from '@/server/tables/service'
import { loadTillLabels, tillLabelOf } from '@/server/till-label'
import { venueHasTill } from '@/server/venues'

import { Composer } from './composer'
import { ComposerSkeleton } from './composer-skeleton'
import { ComposerSubtabs } from './composer-subtabs'
import { NoMenu } from './no-menu'
import { studioDocument, studioMenus } from './studio-reads'
import type { ComposerPageView } from './subtabs'
import { TagsSubtab } from './tags-subtab'
import { buildComposerView } from './view-model'

interface ComposerTabProps {
  readonly tenantId: string
  /** The person's role in the organisation: who may change what. */
  readonly role: string | null | undefined
  /** They mark items sold out here (`marksSoldOutInStudio`), a manager who edits no menu too. */
  readonly canMarkSoldOut: boolean
  readonly venue: Venue
  /** `?menu=`: the menu to open (else the live one). */
  readonly menu?: unknown
}

export function ComposerTab({
  view,
  ...props
}: ComposerTabProps & { readonly view: ComposerPageView }) {
  const Subtab = view === 'tags' ? TagsSubtab : StructureSubtab
  return (
    <ComposerSubtabs
      venueId={props.venue.id}
      view={view}
      content={
        <Suspense key={view} fallback={<ComposerSkeleton />}>
          <Subtab {...props} />
        </Suspense>
      }
    />
  )
}

/** Structure: the section tree and the items. */
async function StructureSubtab({
  tenantId,
  role,
  canMarkSoldOut,
  venue,
  menu: requested,
}: ComposerTabProps) {
  const see = await menuToShow(venue.id)
  const { current } = await studioMenus(see, requested)
  const manager = canManageIntegration(role)
  if (current === null) {
    // The POS's name, for the refusal that says the menus come from it (`{source}`, D82).
    const source = (await tillLabelOfVenue(getPool(), tenantId, venue.id)) ?? ''
    return <NoMenu venueId={venue.id} canCreate={manager} source={source} />
  }
  const menuId = current.id as NodeId

  const pool = getPool()
  const [merged, heldNewIds, tags, hasTill, tillLabels, nameFallbackIds, payFirstDefault] =
    await Promise.all([
      studioDocument(tenantId, menuId),
      // New items the sync hid for review (publish.new_items = hold): they get a badge.
      loadHeldNewItemIds(pool, tenantId),
      // The venue's tags in order, archived ones too (the Tags view lists them to restore).
      listTags(pool, see, { includeArchived: true }),
      // A venue with a till gets its items from the till only (D66): no "New item" there.
      venueHasTill(tenantId, venue.id),
      // The name of the till, for "From {source}" and the like (brief CF-03).
      loadTillLabels(pool, tenantId),
      // Names that are the till's own, standing in for a missing public one: they get a warning (D75).
      withTenant(pool, tenantId, (tx) => readNameFallbackNodeIds(tx)),
      // Where pay first can take effect, an item's payment mode is set here (D122 §8, #218).
      readItemPayFirstDefault(pool, tenantId, venue),
    ])

  const languages = venueLanguages(venue)
  // Euro is the only currency there is (D10); a venue row with another one is not shown a wrong label.
  const parsedCurrency = CurrencySchema.safeParse(venue.currency)
  const currency = parsedCurrency.success ? parsedCurrency.data : 'EUR'
  const now = new Date()
  const resolved = resolve(VENUE_MENU_TEMPLATE, merged, {
    venueScope: `venue:${venue.id}`,
    // Tonight's sold-out marks count, and no earlier evening's (D46): the editions of the live menu.
    edition: liveEditions(venue.id, serviceDate(now, venue.timezone, venue.serviceDayEndsAt)),
    // Every listed language is read, so "Translate" can narrow by one guests do not see (#1374);
    // what is said of a missing text stays with those they do (D218, `shownLocales` below).
    locales: languages.listed,
    now: now.toISOString(),
  })

  const uiLocale = await getLocale()
  // One read gives the view, its badges and the "Overrides to review" of each item (V12).
  const view = buildComposerView({
    doc: merged,
    resolved,
    displayLocale: toDataLocale(isAdminLocale(uiLocale) ? uiLocale : 'bg'),
    heldNewIds,
    tags,
    tillLabel: tillLabelOf(merged.links, tillLabels),
    nameFallbackIds,
    venueScope: `venue:${venue.id}`,
    shownLocales: languages.shown,
  })

  return (
    <Composer
      // Another menu is another document: nothing of the last one's screen state carries over.
      key={`composer:${menuId}`}
      venueId={venue.id}
      menuId={menuId}
      view={view}
      defaultLocale={languages.main}
      enabledLocales={languages.listed}
      shownLocales={languages.shown}
      currency={currency}
      // A plain member reads the menu and changes nothing (RR-70): Studio draws no edit control.
      canEdit={canEditMenu(role)}
      // A POS venue marks too (D147): marking sold out only makes the menu more cautious.
      canMarkSoldOut={canMarkSoldOut}
      canCreateItem={manager}
      hasTill={hasTill}
      canDelete={manager}
      payFirstDefault={payFirstDefault}
    />
  )
}
