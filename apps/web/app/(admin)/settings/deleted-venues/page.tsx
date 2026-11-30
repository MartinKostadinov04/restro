import { VENUE_BIN_DAYS } from '@restro/core'
import { ArchiveRestoreIcon } from 'lucide-react'
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { DeletedVenuesList } from '@/components/admin/deleted-venues-list'
import { SETTINGS_SECTIONS, settingsSectionPath } from '@/components/admin/settings-sections'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { canDeleteVenue } from '@/server/roles'
import { organizationSettingsGuard } from '@/server/venue-page-guard'
import { listArchivedVenues } from '@/server/venues'

export async function generateMetadata() {
  const t = await getTranslations('settings')
  return { title: t('sections.deletedVenues') }
}

// Settings -> Deleted venues (D76, D83): the venues an owner deleted, each with the day it was
// deleted, the day the bin erases it, a Restore button and "Delete permanently". Owners only: anyone
// else lands on General, the first section, with the address saying so, as a venue's Settings
// section they may not open does (S26). Restoring brings a venue back unpublished, with its till
// linked again when that is still free.
export default async function SettingsDeletedVenuesPage() {
  const tenant = await organizationSettingsGuard()
  // A shared device: the Settings frame says what it takes instead (RR-85).
  if (tenant === null) return null
  const { organization } = tenant
  if (!canDeleteVenue(organization.role)) redirect(settingsSectionPath(SETTINGS_SECTIONS[0]))
  const t = await getTranslations('settings')
  const archived = await listArchivedVenues(organization.id)

  return (
    <section aria-labelledby="settings-deleted-venues-heading" className="space-y-4">
      <div>
        <h2 id="settings-deleted-venues-heading" className="text-lg font-semibold tracking-tight">
          {t('sections.deletedVenues')}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('deletedVenues.description', { days: VENUE_BIN_DAYS })}
        </p>
      </div>
      {archived.length === 0 ? (
        <Empty data-testid="deleted-venues-empty">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ArchiveRestoreIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{t('deletedVenues.empty.title')}</EmptyTitle>
            <EmptyDescription>{t('deletedVenues.empty.description')}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <DeletedVenuesList
          venues={archived.flatMap((venue) =>
            venue.archivedAt === null
              ? []
              : [{ id: venue.id, name: venue.name, deletedAt: venue.archivedAt.toISOString() }],
          )}
        />
      )}
    </section>
  )
}
