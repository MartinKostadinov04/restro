import { venuePath } from '@restro/core'
import { Building2Icon } from 'lucide-react'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { AdminHeader } from '@/components/admin/admin-header'
import { NewVenueButton } from '@/components/admin/new-venue-dialog'
import { VenueCard } from '@/components/admin/venue-card'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { venueListFor } from '@/server/opening-venue'
import { requireTenant } from '@/server/session'
import { organizationKeysShown, venueKeysShown } from '@/server/settings/rights'
import { tabletOfSignIn } from '@/server/staff/facts'
import { staffLanding } from '@/server/tonight/landing'
import { venuePersonOf } from '@/server/venue-viewer'
import { getVenue } from '@/server/venues'

export async function generateMetadata() {
  const t = await getTranslations('venues')
  return { title: t('title') }
}

export default async function VenuesPage() {
  // The query runs inside withTenant: row-level security shows only this organisation's venues.
  const tenant = await requireTenant()
  const { organization } = tenant
  const person = venuePersonOf(tenant)
  // A shared device has its own venue and no list of the organisation's (D122 §7, #467): the
  // venue's own address opens its first screen. Where that venue was deleted, its address is a 404
  // that leads back here, so the page says there is no venue to open instead.
  const device = await tabletOfSignIn(person)
  if (device !== null && (await getVenue(organization.id, device.venueId)) !== null) {
    redirect(venuePath(device.venueId))
  }
  // A staff-only sign-in lands on the first screen its role allows (D141, Martin 11-08):
  // Reservations at the door, else Tonight behind the bar, else the venue's own page.
  const landing = device === null ? await staffLanding(person) : null
  if (landing !== null) {
    redirect(venuePath(landing.venueId, landing.tab ?? 'studio'))
  }
  const { cards: venues, empty } = await venueListFor(person)
  const t = await getTranslations('venues')
  // Each button for its own permission (the actions ask it again).
  const canCreate = (await organizationKeysShown(['venues.create'])).length > 0
  const offline = new Set<string>()
  for (const venue of venues) {
    const held = await venueKeysShown(venue.id, ['venue.offline'])
    if (held.length > 0) offline.add(venue.id)
  }
  // Whoever opens no venue of an organisation that has some is told why (#1305): their roles open
  // nothing, or they have none.
  const nothing =
    empty === 'nothing-opens' || empty === 'no-access'
      ? await getTranslations(
          empty === 'nothing-opens' ? 'venues.nothingAtVenues' : 'venues.noAccess',
        )
      : null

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
        {nothing !== null ? (
          <Empty data-testid={`venues-${empty}`}>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Building2Icon aria-hidden />
              </EmptyMedia>
              <EmptyTitle>{nothing('title')}</EmptyTitle>
              <EmptyDescription>{nothing('description')}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button asChild>
                {/* A plain link: the whole page loads anew, sidebar and all. */}
                <a href="/venues">{nothing('checkAgain')}</a>
              </Button>
            </EmptyContent>
          </Empty>
        ) : empty === 'no-venue' ? (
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
                <VenueCard venue={venue} canManage={offline.has(venue.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  )
}
