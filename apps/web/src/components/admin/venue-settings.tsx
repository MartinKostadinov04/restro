import { organizationAddress } from '@restro/core/apply'
import type { Venue } from '@restro/db'
import { getTranslations } from 'next-intl/server'
import { FormSection } from '@/components/ui/form-section'
import { venueToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { canManageIntegration } from '@/server/roles'

import { VenueAddress } from './venue-address'
import { VenueName } from './venue-name'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 sm:grid-cols-3 sm:gap-4">
      <dt className="text-sm font-medium text-foreground">{label}</dt>
      <dd className="text-sm text-muted-foreground sm:col-span-2">{children}</dd>
    </div>
  )
}

/**
 * The venue's settings. The name (CF-18, D76) and the menu address (D84: the organisation's address
 * name as a fixed prefix, the venue's own as the field) can be changed by an owner or admin; the
 * rest is read-only: editing it arrives with the composer (Stage 2).
 */
export async function VenueSettings({ venue, role }: { venue: Venue; role: string }) {
  const t = await getTranslations('workspace.settings')
  const organization = await organizationAddress(getPool(), await venueToShow(venue.id))

  return (
    <FormSection title={t('title')} description={t('description')}>
      <dl className="grid grid-cols-1 gap-4">
        <Row label={t('name')}>
          {/* A new key when the name changes elsewhere, so the field starts from the saved name. */}
          <VenueName
            key={venue.name}
            venueId={venue.id}
            name={venue.name}
            canEdit={canManageIntegration(role)}
          />
        </Row>
        <Row label={t('address')}>
          <VenueAddress
            venueId={venue.id}
            venueName={venue.name}
            slug={venue.slug}
            organizationSlug={organization?.slug ?? null}
            canEdit={canManageIntegration(role)}
          />
        </Row>
        <Row label={t('timezone')}>{venue.timezone}</Row>
        <Row label={t('serviceDayEnd')}>{venue.serviceDayEndsAt.slice(0, 5)}</Row>
        <Row label={t('currency')}>{venue.currency}</Row>
      </dl>
      <p className="text-xs text-muted-foreground">{t('readOnly')}</p>
    </FormSection>
  )
}
