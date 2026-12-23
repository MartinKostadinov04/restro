// A module's Settings, or the venue's own (D156), each a screen of its own (#460): what the person
// holds there decides the sections they see (#87), and every command checks it again. Only the open
// section reads its data; the others are skeletons until chosen (`?section=`, D97).

import { hoursConfigured, readOrderingSettings } from '@restro/core'
import { Suspense } from 'react'

import { VenueSettingsGeneral } from '@/components/admin/venue-settings-general'
import { AlertsSection } from '@/ordering/settings/alerts-section'
import { OrderingSection } from '@/ordering/settings/ordering-section'
import { PayingSection } from '@/ordering/settings/paying-section'
import {
  PublishSettingsSection,
  SettingsSectionSkeleton,
  VersioningSection,
} from '@/publish/settings-sections'
import { ReservationsSection } from '@/reservations/settings/reservations-section'
import { canManageIntegration } from '@/server/roles'
import { loadSettingsAccess, type SettingsAccess } from '@/server/settings/access'
import { payingOffered } from '@/server/settings/paying-offer'
import { keepScreenAddress, type VenuePageContext } from '@/server/venue-page-guard'
import { venueHasTill } from '@/server/venues'
import { SongsSection } from '@/songs/settings/songs-section'
import { StaffSection } from '@/venue-settings/staff-section'

import { VenueScreenFrame } from './venue-screen-frame'
import {
  type SettingsModule,
  type SettingsRights,
  type SettingsSectionValue,
  type SettingsVenueScreen,
  settingsModuleOfScreen,
  settingsSectionAt,
  type VenueQuery,
} from './workspace-tab-defs'
import { SettingsSections } from './workspace-tabs'

/** What a Settings screen was opened with. */
export interface SettingsScreen {
  readonly module: SettingsModule
  readonly section: SettingsSectionValue
  readonly hasTill: boolean
  readonly held: SettingsAccess['held']
  readonly rights: SettingsRights
}

/**
 * Reads what the person holds at the venue, and sends an address that is not the one it means to
 * that one (a section of another module, one not offered, another screen's parameters). The page
 * calls it after `venuePageGuard`, before anything is drawn.
 */
export async function openSettingsScreen(
  context: VenuePageContext,
  screen: SettingsVenueScreen,
  query: VenueQuery,
): Promise<SettingsScreen> {
  const module = settingsModuleOfScreen(screen)
  if (module === null) throw new TypeError(`${screen} is not a Settings screen`)
  const { organization, venue, user, sessionId } = context
  // All three reads go out together. Paying is listed only where a POS serving the venue can take
  // card payments (D122 §3, #116).
  const [hasTill, access, payingHere] = await Promise.all([
    venueHasTill(organization.id, venue.id),
    loadSettingsAccess({
      tenantId: organization.id,
      venueId: venue.id,
      userId: user.id,
      sessionId,
    }),
    payingOffered(organization.id, venue.id),
  ])
  const held = access.held
  const rights: SettingsRights = {
    roles: held.includes('settings.roles'),
    alerts: held.includes('settings.alerts'),
    paying: !access.sharedDevice && payingHere,
    // Where Hours is shown follows the modules that are on (D155, #461).
    modules: context.viewer.modules,
    // Hours are optional: with no day opened, Ordering's Settings opens on Ordering (#1137).
    hoursOpened: hoursConfigured(readOrderingSettings(venue.settings).serviceHours),
  }
  // One address per screen (C9): an unoffered section lands on its module's first, an unknown one
  // on this screen's first, with the address saying so (lane 5 S26).
  keepScreenAddress(context, screen, query, { hasTill, rights })
  return {
    module,
    section: settingsSectionAt(module, query.section, { hasTill, rights }),
    hasTill,
    held,
    rights,
  }
}

export function VenueSettingsScreen({
  context,
  screen,
  settings,
  query,
}: {
  context: VenuePageContext
  screen: SettingsVenueScreen
  settings: SettingsScreen
  query: VenueQuery
}) {
  const { organization, venue, user, sessionId, restroTeam } = context
  const { module, section, hasTill, held, rights } = settings
  const open = (one: SettingsSectionValue) => section === one
  const skeleton = <SettingsSectionSkeleton />

  return (
    <VenueScreenFrame context={context} screen={screen}>
      <SettingsSections
        hasTill={hasTill}
        rights={rights}
        module={module}
        contents={{
          general: open('general') ? (
            <Suspense fallback={skeleton}>
              <VenueSettingsGeneral
                tenantId={organization.id}
                role={organization.role}
                email={user.email}
                venue={venue}
                hasTill={hasTill}
                restroTeam={restroTeam}
              />
            </Suspense>
          ) : (
            skeleton
          ),
          hours: open('hours') ? (
            <Suspense fallback={skeleton}>
              <OrderingSection
                tenantId={organization.id}
                venue={venue}
                part="hours"
                hasPos={hasTill}
                canChange={held.includes('settings.guards')}
                canEditLegal={held.includes('settings.connect_payments')}
                canEditGuests={canManageIntegration(organization.role)}
                email={user.email}
              />
            </Suspense>
          ) : (
            skeleton
          ),
          ordering: open('ordering') ? (
            <Suspense fallback={skeleton}>
              <OrderingSection
                tenantId={organization.id}
                venue={venue}
                part="ordering"
                hasPos={hasTill}
                canChange={held.includes('settings.guards')}
                canEditLegal={held.includes('settings.connect_payments')}
                canEditGuests={canManageIntegration(organization.role)}
                email={user.email}
              />
            </Suspense>
          ) : (
            skeleton
          ),
          reservations: open('reservations') ? (
            <Suspense fallback={skeleton}>
              <ReservationsSection
                tenantId={organization.id}
                venue={venue}
                canChange={held.includes('settings.reservations')}
                email={user.email}
              />
            </Suspense>
          ) : (
            skeleton
          ),
          ...(rights.modules?.song_requests === true
            ? {
                songs: open('songs') ? (
                  <Suspense fallback={skeleton}>
                    <SongsSection
                      tenantId={organization.id}
                      venue={venue}
                      canChange={held.includes('settings.songs')}
                      email={user.email}
                    />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          ...(rights.paying === true
            ? {
                paying: open('paying') ? (
                  <Suspense fallback={skeleton}>
                    <PayingSection
                      tenantId={organization.id}
                      venue={venue}
                      canConnect={held.includes('settings.connect_payments')}
                      email={user.email}
                      connection={
                        query.connection === 'return' || query.connection === 'refresh'
                          ? query.connection
                          : undefined
                      }
                    />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          ...(rights.alerts
            ? {
                alerts: open('alerts') ? (
                  <Suspense fallback={skeleton}>
                    <AlertsSection
                      tenantId={organization.id}
                      venue={venue}
                      email={user.email}
                      canUnlinkPerson={rights.roles}
                      viewer={context.viewer}
                    />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          ...(rights.roles
            ? {
                staff: open('staff') ? (
                  <Suspense fallback={skeleton}>
                    <StaffSection
                      tenantId={organization.id}
                      venue={venue}
                      userId={user.id}
                      sessionId={sessionId}
                      email={user.email}
                      held={held}
                      role={organization.role}
                    />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          ...(hasTill
            ? {
                publish: open('publish') ? (
                  <Suspense fallback={skeleton}>
                    <PublishSettingsSection
                      tenantId={organization.id}
                      role={organization.role}
                      venue={venue}
                    />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          versioning: open('versioning') ? (
            <Suspense fallback={skeleton}>
              <VersioningSection
                tenantId={organization.id}
                role={organization.role}
                venue={venue}
              />
            </Suspense>
          ) : (
            skeleton
          ),
        }}
      />
    </VenueScreenFrame>
  )
}
