// The Studio's Tags view, the server half (D217): the venue's tags and the items of its menus.
import { readGuestFeatures } from '@restro/core'
import type { Venue } from '@restro/db'

import { canEditMenu, canManageIntegration } from '@/server/roles'

import { loadTagsData } from './tags-reads'
import { TagsView } from './tags-view'

export async function TagsSubtab({
  tenantId,
  role,
  venue,
  menu,
}: {
  tenantId: string
  role: string | null | undefined
  venue: Venue
  menu?: unknown
}) {
  const { data, menuId, locales, shownLocales } = await loadTagsData(tenantId, venue, menu)
  return (
    <TagsView
      venueId={venue.id}
      menuId={menuId}
      data={data}
      locales={locales}
      shownLocales={shownLocales}
      canEdit={canEditMenu(role)}
      features={readGuestFeatures(venue.settings)}
      canSwitchFilter={canManageIntegration(role)}
    />
  )
}
