// The Studio's Tags view, the server half (D217): the venue's tags and the items of its menus,
// and under them the venue's attributes and the headings of options from its POS (#1447).
import { readGuestFeatures } from '@restro/core'
import type { Venue } from '@restro/db'

import { menuKeysToShow } from '@/server/composer/access'
import { venueKeysShown } from '@/server/settings/rights'

import { AttributesSection } from './attributes-section'
import { HeadingsSection } from './headings-section'
import { loadTagsData } from './tags-reads'
import { TagsView } from './tags-view'

export async function TagsSubtab({
  tenantId,
  venue,
  menu,
}: {
  tenantId: string
  venue: Venue
  menu?: unknown
}) {
  const { data, attributes, headings, menuId, locales, shownLocales } = await loadTagsData(
    tenantId,
    venue,
    menu,
  )
  const held = await menuKeysToShow(venue.id)
  const venueHeld = await venueKeysShown(venue.id, ['venue.features'])
  return (
    <div className="grid min-w-0 gap-8">
      <TagsView
        venueId={venue.id}
        menuId={menuId}
        data={data}
        locales={locales}
        shownLocales={shownLocales}
        canEdit={held.includes('menu.tags_edit')}
        canAssign={held.includes('menu.item_tags')}
        features={readGuestFeatures(venue.settings)}
        canSwitchFilter={venueHeld.includes('venue.features')}
      />
      <AttributesSection
        venueId={venue.id}
        attributes={attributes}
        locales={locales}
        shownLocales={shownLocales}
        canEdit={held.includes('menu.attributes_edit')}
      />
      <HeadingsSection
        venueId={venue.id}
        source={headings.source}
        headings={headings.rows}
        locales={locales}
        shownLocales={shownLocales}
        canMain={held.includes('menu.item_options')}
        canOthers={held.includes('menu.item_translate')}
      />
    </div>
  )
}
