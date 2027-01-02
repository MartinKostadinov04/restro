import type { Metadata } from 'next'
import { cookies } from 'next/headers'
import { type ReactNode, Suspense } from 'react'

import { AdminFrameProvider } from '@/components/admin/admin-frame'
import { AppSidebar } from '@/components/admin/app-sidebar'
import { DrawnOrganization } from '@/components/admin/drawn-organization'
import { TeamBar } from '@/components/admin/team-bar'
import { VenueBottomBar } from '@/components/admin/venue-bottom-bar'
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar'
import { shownEmail } from '@/lib/shown-email'
import { reservationsOfferedAt } from '@/server/reservations/load'
import { requireTenant } from '@/server/session'
import { organizationKeysShown } from '@/server/settings/rights'
import { tabletOfSignIn } from '@/server/staff/facts'
import { staffLandingVenue } from '@/server/tonight/landing'
import { opensOrganizationSettings, venueScreensOf } from '@/server/venue-screen-rules'
import {
  ofOrganization,
  organizationViewerOf,
  reachesEveryVenue,
  venuePersonOf,
  venueViewerOf,
} from '@/server/venue-viewer'
import { listVenues } from '@/server/venues'

// Staff install the panel like an app from here (D120, RR-86). Set on this layout, never on the
// root's or through `app/manifest.ts`, which would link it from the guest's pages too.
export const metadata: Metadata = {
  manifest: '/manifest.webmanifest',
  icons: { apple: '/icons/icon-180.png' },
}

// The frame of every signed-in admin page. Pages still check the session themselves: a layout
// does not re-render when the person moves between its pages, so this is not the guard, and what
// it reads for the sidebar (the screens each venue opens to this person, by the guard's own rule,
// D157) is a convenience the page asks again. The venue's sidebar is drawn here, not by a venue
// layout, because this is where the sidebar is; a change of rights shows after a reload.
export default async function AdminLayout({ children }: { children: ReactNode }) {
  const tenant = await requireTenant()
  const { user, organization, organizations, restroTeam } = tenant
  const person = venuePersonOf(tenant)
  const device = await tabletOfSignIn(person)
  // The sidebar keeps its open/collapsed state in a cookie (see components/ui/sidebar.tsx). The
  // page's frame is min-w-0: a wide row inside (a long label) scrolls in its own box instead of
  // widening the page past the screen (WCAG 1.4.10, lane 5 S3, N1).
  const defaultOpen = (await cookies()).get('sidebar_state')?.value !== 'false'

  // A shared device works its venue's night and nothing else (D122 §7): no sidebar, so no venue
  // list, no organisation switcher and no organisation Settings (lane 6 step 0, S1, S3, C2). Its
  // top bar carries its name, which opens the language, theme and sign-out (D161).
  if (device !== null) {
    return (
      <AdminFrameProvider value={{ device: { name: device.name }, staffOnly: true }}>
        <DrawnOrganization key={organization.id} id={organization.id}>
          <SidebarProvider defaultOpen={false}>
            <SidebarInset className="min-w-0">{children}</SidebarInset>
          </SidebarProvider>
        </DrawnOrganization>
      </AdminFrameProvider>
    )
  }

  const everyVenue = await reachesEveryVenue(person)
  const [venues, landing] = await Promise.all([
    listVenues(organization.id).then(async (all) => {
      // One read of who works tonight's reservations at which venue, not one per venue (#467).
      const offered = await reservationsOfferedAt({
        ...person,
        venueIds: all.map((venue) => venue.id),
      })
      return Promise.all(
        all.map(async (venue) => {
          const viewer = await venueViewerOf(person, venue, null, everyVenue, offered)
          return {
            id: venue.id,
            name: venue.name,
            venueRole: viewer.venueRole,
            menu: viewer.menu,
            tables: viewer.tables,
            settings: viewer.settings,
            reservations: viewer.reservations,
            modules: viewer.modules,
            screens: venueScreensOf(viewer),
          }
        }),
      )
    }),
    staffLandingVenue(person),
  ])
  const staffOnly = landing !== null
  // The organisation's page in "Settings", listed only for whoever they open for (D157), read from the
  // venues already read above.
  const organizationSettings = opensOrganizationSettings(
    organizationViewerOf(await ofOrganization(person), venues),
  )

  return (
    <AdminFrameProvider value={{ device: null, staffOnly }}>
      <DrawnOrganization key={organization.id} id={organization.id}>
        <SidebarProvider defaultOpen={defaultOpen}>
          <AppSidebar
            // A venue where the person opens no screen (no role there, D157) is not listed: its
            // address would answer the 404 of no venue, or say there is nothing to open
            // there (#1265, #1305).
            venues={venues.filter((venue) => venue.screens.length > 0)}
            organizations={organizations.map(({ id, name }) => ({ id, name }))}
            activeOrganizationId={organization.id}
            restroTeam={restroTeam}
            // The button to add a venue, for its own permission (the action asks it again).
            canCreateVenue={(await organizationKeysShown(['venues.create'])).length > 0}
            staffOnly={staffOnly}
            organizationSettings={organizationSettings}
            user={{ name: user.name, email: shownEmail(user.email) }}
          />
          <SidebarInset className="min-w-0">
            {restroTeam ? <TeamBar organization={organization.name} /> : null}
            {children}
            {/* Below 768 px, the venue's places at the foot of the page (#464); a shared device keeps
              its own row of screens instead. */}
            <Suspense fallback={null}>
              <VenueBottomBar venues={venues.map(({ id, screens }) => ({ id, screens }))} />
            </Suspense>
          </SidebarInset>
        </SidebarProvider>
      </DrawnOrganization>
    </AdminFrameProvider>
  )
}
