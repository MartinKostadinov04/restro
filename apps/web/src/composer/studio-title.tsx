// The Studio's title as the venue frame draws it (#1367, D217): the menu's name is a menu. A server
// component: it reads the venue's menus and the open one's items, and streams in under the title.
import type { NodeId } from '@restro/core'
import type { Venue } from '@restro/db'
import { getTranslations } from 'next-intl/server'
import { Suspense } from 'react'

import { Skeleton } from '@/components/ui/skeleton'
import { fillHrefOf } from '@/fill/entry'

import { MenuName } from './menu-bar'
import { StudioHeading } from './studio-heading'
import { itemCountOf, studioDocument, studioMenus } from './studio-reads'

interface StudioTitleProps {
  readonly tenantId: string
  readonly role: string | null | undefined
  readonly venue: Venue
  /** `?menu=`: the menu that is open (else the live one). */
  readonly menu: string | undefined
}

export async function StudioTitle(props: StudioTitleProps) {
  const title = (await getTranslations('workspace.tabs'))('studio')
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
  role,
  venue,
  menu,
  title,
}: StudioTitleProps & { title: string }) {
  const { menus, current } = await studioMenus(tenantId, venue.id, menu)
  if (current === null) return <StudioHeading title={title} />
  const document = await studioDocument(tenantId, current.id as NodeId)
  return (
    <StudioHeading title={title}>
      <MenuName
        venueId={venue.id}
        venueName={venue.name}
        menus={menus.map(({ id, name, live }) => ({ id, name, live }))}
        currentId={current.id}
        fillHref={fillHrefOf(role, venue.id, current.id, itemCountOf(document))}
      />
    </StudioHeading>
  )
}
