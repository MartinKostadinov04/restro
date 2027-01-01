// The Studio's Tags view, the server half (D217): the venue's tags and the items of its menus.
import { readGuestFeatures } from '@restro/core'
import type { Venue } from '@restro/db'

import { menuKeysToShow } from '@/server/composer/access'
import { canManageIntegration } from '@/server/roles'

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
  const held = await menuKeysToShow(venue.id)
  return (
    <TagsView
      venueId={venue.id}
      menuId={menuId}
      data={data}
      locales={locales}
      shownLocales={shownLocales}
      canEdit={held.includes('menu.tags_edit')}
      canAssign={held.includes('menu.item_tags')}
      features={readGuestFeatures(venue.settings)}
      canSwitchFilter={canManageIntegration(role)}
    />
  )
}
