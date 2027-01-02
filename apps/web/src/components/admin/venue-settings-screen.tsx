// A module's Settings, or the venue's own (D156), each a screen of its own (#460): what the person
// holds there decides the sections they see (#87), and every command checks it again. Only the open
// section reads its data; the others are skeletons until chosen (`?section=`, D97).

import { hoursConfigured, type PermissionKey, readOrderingSettings } from '@restro/core'
import { notFound } from 'next/navigation'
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
import { loadSettingsAccess } from '@/server/settings/access'
import { payingOffered } from '@/server/settings/paying-offer'
import { organizationKeysShown, venueKeysShown } from '@/server/settings/rights'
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
  settingsSectionsOf,
  unreadableSections,
  type VenueQuery,
} from './workspace-tab-defs'
import { SettingsSections } from './workspace-tabs'

/** The keys of a venue these screens draw a control for. */
const CONTROLS = [
  'people.see',
  'people.edit',
  'roles.see',
  'devices.see',
  'account.see',
  'account.connect',
  'account.legal',
  'account.minimum',
  'account.pay_first',
  'venue.alerts',
  'venue.telegram',
  'venue.order_rules',
  'venue.hours',
  'venue.features',
  'venue.name',
  'venue.modules',
  'venue_pos.rules',
  'venue_pos.now',
  'publish.see',
  'venue.see',
  'menu.see',
  'venue_pos.see',
  'booking_settings.see',
] as const satisfies readonly PermissionKey[]

/** What a Settings screen was opened with. */
export interface SettingsScreen {
  readonly module: SettingsModule
  readonly section: SettingsSectionValue
  readonly hasTill: boolean
  readonly rights: SettingsRights
  /** The keys whose controls are drawn for this person (`server/settings/rights`). */
  readonly shown: ReadonlySet<PermissionKey>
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
  const [hasTill, access, payingHere, here, whole] = await Promise.all([
    venueHasTill(organization.id, venue.id),
    loadSettingsAccess({
      tenantId: organization.id,
      venueId: venue.id,
      userId: user.id,
      sessionId,
    }),
    payingOffered(organization.id, venue.id),
    venueKeysShown(venue.id, CONTROLS),
    organizationKeysShown(['owner.venue_delete']),
  ])
  const shown = new Set<PermissionKey>([...here, ...whole])
  const rights: SettingsRights = {
    roles: shown.has('people.see') || shown.has('roles.see') || shown.has('devices.see'),
    alerts: shown.has('venue.alerts') || shown.has('venue.telegram'),
    versions: shown.has('publish.see'),
    paying: !access.sharedDevice && payingHere && shown.has('account.see'),
    // Where Hours is shown follows the modules that are on (D155, #461).
    modules: context.viewer.modules,
    // Hours are optional: with no day opened, Ordering's Settings opens on Ordering (#1137).
    hoursOpened: hoursConfigured(readOrderingSettings(venue.settings).serviceHours),
    unreadable: unreadableSections((key) => shown.has(key), hasTill),
  }
  // The address of a section they may not read is a 404, not a move to another one. One the
  // venue doesn't offer anyway, its module off, moves as any other does.
  const unread = settingsSectionsOf(hasTill, { ...rights, unreadable: new Set() }).filter((one) =>
    rights.unreadable?.has(one),
  )
  if (unread.some((one) => one === query.section)) notFound()
  // One address per screen (C9): an unoffered section lands on its module's first, an unknown one
  // on this screen's first, with the address saying so (lane 5 S26).
  keepScreenAddress(context, screen, query, { hasTill, rights })
  return {
    module,
    section: settingsSectionAt(module, query.section, { hasTill, rights }),
    hasTill,
    rights,
    shown,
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
  const { module, section, hasTill, rights, shown } = settings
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
                shown={shown}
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
                canChange={shown.has('venue.hours')}
                canEditLegal={shown.has('account.legal')}
                canEditGuests={shown.has('venue.features')}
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
                canChange={shown.has('venue.order_rules')}
                canEditLegal={shown.has('account.legal')}
                canEditGuests={shown.has('venue.features')}
                email={user.email}
              />
            </Suspense>
          ) : (
            skeleton
          ),
          reservations: open('reservations') ? (
            <Suspense fallback={skeleton}>
              <ReservationsSection tenantId={organization.id} venue={venue} email={user.email} />
            </Suspense>
          ) : (
            skeleton
          ),
          ...(rights.modules?.song_requests === true
            ? {
                songs: open('songs') ? (
                  <Suspense fallback={skeleton}>
                    <SongsSection tenantId={organization.id} venue={venue} email={user.email} />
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
                      canConnect={shown.has('account.connect')}
                      canMinimum={shown.has('account.minimum')}
                      canLegal={shown.has('account.legal')}
                      canPayFirst={shown.has('account.pay_first')}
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
                      canUnlinkPerson={shown.has('people.edit')}
                      canRecipients={shown.has('venue.alerts')}
                      canTelegram={shown.has('venue.telegram')}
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
                    />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          ...(hasTill && rights.versions === true
            ? {
                publish: open('publish') ? (
                  <Suspense fallback={skeleton}>
                    <PublishSettingsSection venue={venue} />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
          ...(rights.versions === true
            ? {
                versioning: open('versioning') ? (
                  <Suspense fallback={skeleton}>
                    <VersioningSection venue={venue} />
                  </Suspense>
                ) : (
                  skeleton
                ),
              }
            : {}),
        }}
      />
    </VenueScreenFrame>
  )
}
