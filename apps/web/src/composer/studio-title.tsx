// The Studio's title as the venue frame draws it (#1367, D217): the menu's name is a menu. A server
// component: it reads the venue's menus and the open one's items, and streams in under the title.
import type { NodeId } from '@restro/core'
import { getTranslations } from 'next-intl/server'
import { Suspense } from 'react'

import { Skeleton } from '@/components/ui/skeleton'
import { fillHrefOf } from '@/fill/entry'
import { menuKeysToShow, menuToShow } from '@/server/composer/access'

import { MenuName } from './menu-bar'
import { StudioHeading } from './studio-heading'
import { itemCountOf, studioDocument, studioMenus } from './studio-reads'

interface StudioTitleProps {
  readonly tenantId: string
  /** The two fields the title needs: never the venue's row, which carries its settings. */
  readonly venueId: string
  readonly venueName: string
  /** `?menu=`: the menu that is open (else the live one). */
  readonly menu: string | undefined
  /** False on a view that is about the venue, not one menu (Tags, D217): the screen's name alone. */
  readonly namesMenu?: boolean
}

export async function StudioTitle(props: StudioTitleProps) {
  const title = (await getTranslations('workspace.tabs'))('studio')
  if (props.namesMenu === false) return <StudioHeading title={title} />
  return (
    <Suspense
      fallback={
        <StudioHeading title={title}>
          <Skeleton className="h-9 w-32 max-w-full" />
        </StudioHeading>
      }
    >
      <NamedTitle {...props} title={title} />
    </Suspense>
  )
}

async function NamedTitle({
  tenantId,
  venueId,
  venueName,
  menu,
  title,
}: StudioTitleProps & { title: string }) {
  const { menus, current } = await studioMenus(await menuToShow(venueId), menu)
  const held = await menuKeysToShow(venueId)
  if (current === null) return <StudioHeading title={title} />
  const document = await studioDocument(tenantId, current.id as NodeId)
  return (
    <StudioHeading title={title}>
      <MenuName
        venueId={venueId}
        venueName={venueName}
        menus={menus.map(({ id, name, live }) => ({ id, name, live }))}
        currentId={current.id}
        fillHref={fillHrefOf(
          held.includes('menu.fill_from_file'),
          venueId,
          current.id,
          itemCountOf(document),
        )}
      />
    </StudioHeading>
  )
}
