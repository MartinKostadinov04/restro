import { venuePath } from '@restro/core'
import { Building2Icon } from 'lucide-react'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { AdminHeader } from '@/components/admin/admin-header'
import { NewVenueButton } from '@/components/admin/new-venue-dialog'
import { VenueCard } from '@/components/admin/venue-card'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { getPool } from '@/server/db'
import { canManageIntegration } from '@/server/roles'
import { requireTenant } from '@/server/session'
import { onSharedDevice } from '@/server/staff/shared-device'
import { staffLanding } from '@/server/tonight/landing'
import { venueScreensOf } from '@/server/venue-screen-rules'
import {
  reachesEveryVenue,
  type VenuePerson,
  venuePersonOf,
  venueViewerOf,
} from '@/server/venue-viewer'
import { getVenue, listVenueCards } from '@/server/venues'
import type { VenueCard as VenueCardData } from '@/server/venues-result'

export async function generateMetadata() {
  const t = await getTranslations('venues')
  return { title: t('title') }
}

/**
 * The organisation's venue cards this person opens a screen of (D157): every one for an owner, an
 * admin or Restro's team, else the venues where they hold a role. A card for any other would open
 * the 404 of no venue.
 */
async function openableVenueCards(person: VenuePerson): Promise<VenueCardData[]> {
  const cards = await listVenueCards(getPool(), person.tenantId)
  if (await reachesEveryVenue(person)) return cards
  const opens = await Promise.all(
    cards.map(async (card) => {
      const venue = await getVenue(person.tenantId, card.id)
      if (venue === null) return false
      return venueScreensOf(await venueViewerOf(person, venue, false, false)).length > 0
    }),
  )
  return cards.filter((_, index) => opens[index])
}

export default async function VenuesPage() {
  // The query runs inside withTenant: row-level security shows only this organisation's venues.
  const { organization, user, sessionId } = await requireTenant()
  // A staff-only sign-in lands on the first screen its role allows (D141, Martin 11-08):
  // Reservations at the door, else Tonight behind the bar, else the venue's own page.
  const landing = await staffLanding({
    tenantId: organization.id,
    role: organization.role,
    userId: user.id,
    sessionId,
  })
  if (landing !== null) {
    redirect(venuePath(landing.venueId, landing.tab ?? 'studio'))
  }
  const venues = await openableVenueCards(venuePersonOf({ organization, user, sessionId }))
  const t = await getTranslations('venues')
  // Owners and admins add and unpublish venues (the actions check the role again), on their own
  // sign-in: a shared device is not offered it (RR-85).
  const canCreate =
    canManageIntegration(organization.role) &&
    !(await onSharedDevice({ tenantId: organization.id, sessionId }))

  return (
    <>
      <AdminHeader current={t('title')} />
      <div className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{t('title')}</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('description', { organization: organization.name })}
            </p>
          </div>
          {canCreate ? <NewVenueButton testId="new-venue" /> : null}
        </div>
        {venues.length === 0 ? (
          <Empty data-testid="venues-empty">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Building2Icon aria-hidden />
              </EmptyMedia>
              <EmptyTitle>{t('empty.title')}</EmptyTitle>
              <EmptyDescription>
                {t(canCreate ? 'empty.description' : 'empty.descriptionReadOnly')}
              </EmptyDescription>
            </EmptyHeader>
            {canCreate ? (
              <EmptyContent>
                <NewVenueButton testId="new-venue-empty" />
              </EmptyContent>
            ) : null}
          </Empty>
        ) : (
          <ul className="grid grid-cols-1 gap-x-6 gap-y-8 md:grid-cols-2 xl:grid-cols-3">
            {venues.map((venue) => (
              <li key={venue.id}>
                <VenueCard venue={venue} canManage={canCreate} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}
