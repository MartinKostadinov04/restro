// Settings › General of a venue (D97), a server component composing what exists: the venue's
// settings (name, address), the languages of its menus (D218), its menus with their bin (D88, D91),
// the Menu source card (S1), the venue's Modules (D155, #461) and, for an owner, the danger zone at
// the end. Nothing here writes; the cards' actions do.
import { MENU_BIN_DAYS, type PermissionKey } from '@restro/core'
import { listMenus, readModulesView } from '@restro/core/apply'
import type { Venue } from '@restro/db'
import { Suspense } from 'react'

import { MenuSourceSkeleton } from '@/integration/menu-source-skeleton'
import { MenuSourceTab } from '@/integration/menu-source-tab'
import { menuKeysToShow, menuToShow, standingToShow, venueToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { heldAt } from '@/server/held-keys'
import { readLanguagesCard } from '@/server/languages'
import { tillLabelOfVenue } from '@/server/tables/service'
import { readUntranslated } from '@/server/untranslated'

import { LanguagesCard } from './languages-card'
import { type MenuRow, MenusCard } from './menus-card'
import { ModulesCard } from './modules-card'
import { VenueDangerZone } from './venue-danger-zone'
import { VenueSettings } from './venue-settings'

export async function VenueSettingsGeneral({
  tenantId,
  shown,
  email,
  venue,
  hasTill,
  restroTeam,
}: {
  tenantId: string
  /** The keys whose controls are drawn for this person. */
  shown: ReadonlySet<PermissionKey>
  /** The signed-in person's email: the Modules card asks for the password again with it. */
  email: string
  venue: Venue
  hasTill: boolean
  /** A sign-in of Restro's team, which gives a venue access to a module (D210). */
  restroTeam: boolean
}) {
  // A card of something the person may not see is left out.
  const seesVenue = shown.has('venue.see')
  const seesMenus = shown.has('menu.see')
  const seesSource = shown.has('venue_pos.see')
  const [all, source, modules, languages, menuKeys] = await Promise.all([
    seesMenus
      ? menuToShow(venue.id).then((see) => listMenus(getPool(), see, { includeDeleted: true }))
      : [],
    hasTill ? tillLabelOfVenue(getPool(), tenantId, venue.id) : null,
    seesVenue ? venueToShow(venue.id).then((see) => readModulesView(getPool(), see)) : null,
    seesVenue ? readLanguagesCard(venue) : null,
    Promise.all([
      menuKeysToShow(venue.id),
      standingToShow().then((standing) => heldAt(standing, venue.id, ['publish.now'])),
    ]).then(([menu, publish]) => [...menu, ...publish]),
  ])
  // Not awaited: the list of languages shows first and the counts follow in their place (#1374).
  const untranslated = seesVenue ? readUntranslated(venue) : null
  const row = (menu: (typeof all)[number]): MenuRow => ({
    id: menu.id,
    name: menu.name,
    live: menu.live,
    deletedAt: menu.deletedAt,
  })
  const inUse = all.filter((menu) => menu.deletedAt === null).map(row)
  const deleted = all
    .filter((menu) => menu.deletedAt !== null)
    .sort((a, b) => ((a.deletedAt ?? '') < (b.deletedAt ?? '') ? 1 : -1))
    .map(row)

  return (
    <div className="grid grid-cols-1 gap-8" data-testid="settings-general">
      {seesVenue ? <VenueSettings venue={venue} canRename={shown.has('venue.name')} /> : null}
      {languages === null || untranslated === null ? null : (
        <LanguagesCard
          venueId={venue.id}
          rows={languages.rows}
          untranslated={untranslated}
          till={source ?? ''}
          canChange={languages.canChange}
        />
      )}
      {seesMenus ? (
        <MenusCard
          venueId={venue.id}
          venueName={venue.name}
          hasTill={hasTill}
          source={source ?? ''}
          held={menuKeys}
          menus={inUse}
          deleted={deleted}
          binDays={MENU_BIN_DAYS}
          timeZone={venue.timezone}
        />
      ) : null}
      {seesSource ? (
        <Suspense fallback={<MenuSourceSkeleton />}>
          <MenuSourceTab
            tenantId={tenantId}
            canRules={shown.has('venue_pos.rules')}
            canSync={shown.has('venue_pos.now')}
            venue={venue}
          />
        </Suspense>
      ) : null}
      {modules === null ? null : (
        <ModulesCard
          venueId={venue.id}
          email={email}
          modules={modules.modules}
          opened={modules.opened}
          takesOrders={modules.takesOrders}
          canSwitch={shown.has('venue.modules')}
          restroTeam={restroTeam}
        />
      )}
      {/* The end of the tab (D76): deleting the venue; the action checks again. */}
      {shown.has('owner.venue_delete') ? (
        <VenueDangerZone venueId={venue.id} venueName={venue.name} hasTill={hasTill} />
      ) : null}
    </div>
  )
}
