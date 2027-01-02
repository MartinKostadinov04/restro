// @vitest-environment jsdom
// Which pages the side menu of a venue leads each person to (#1372): the list the menu's
// rearranging had to keep equal, written on the old menu first. A role is what a person's
// permissions say, never its name, so the rows are the default roles' permission sets, the
// organisation's owner and a role holding one permission only. It lives beside the page guard's
// rules, which say what each of them opens: only server code reads the permissions.

import { type VenueModules, venuePath } from '@restro/core'
import {
  DEFAULT_ROLE_PERMISSIONS,
  newPermissionsOfRole,
  PERMISSIONS,
  type Permission,
} from '@restro/core/role-rows-testing'
import { cleanup, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AppSidebar } from '@/components/admin/app-sidebar'
import { SidebarProvider } from '@/components/ui/sidebar'
import { renderWithIntl } from '@/test-utils'
import {
  opensBesideTheNight,
  opensOrganizationSettings,
  SETTINGS_SEES,
  type SettingsScreenWithSees,
  type VenueViewer,
  venueScreensOf,
} from './venue-screen-rules'

const navigation = vi.hoisted(() => ({ pathname: '/venues/vn_1/studio' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/server/actions', () => ({ switchOrganization: vi.fn() }))
vi.mock('@/server/venues-actions', () => ({
  createVenueAction: vi.fn(),
  loadNewVenueSourcesAction: vi.fn(),
}))
vi.mock('@/i18n/actions', () => ({ setAdminLocale: vi.fn() }))
vi.mock('@/lib/auth-client', () => ({ authClient: { signOut: vi.fn() } }))

const ALL_ON: VenueModules = { ordering: true, reservations: true, song_requests: true }

function viewerOf(held: readonly Permission[]): VenueViewer {
  const keys = newPermissionsOfRole(held)
  const has = (key: (typeof keys)[number]) => keys.includes(key)
  return {
    sharedDevice: false,
    venueRole: keys.length > 0,
    menu: has('menu.see'),
    design: has('menu.see') && has('design.see'),
    tables: has('tables.see'),
    tonight: has('tonight.see'),
    reservations: has('bookings.see') || has('guests.see'),
    songs: has('songs.see'),
    settings: new Set(
      (Object.keys(SETTINGS_SEES) as SettingsScreenWithSees[]).filter((screen) =>
        SETTINGS_SEES[screen].some(has),
      ),
    ),
    songsHeld: has('songs.see'),
    modules: ALL_ON,
  }
}

/** The addresses the side menu leads to, everything that opens in place opened. */
async function reach(held: readonly Permission[], everyVenue = false, pathname?: string) {
  const viewer = viewerOf(held)
  // Only somebody with no role for the whole organisation and nothing beyond the night.
  const nightOnly = !everyVenue && viewer.venueRole && !opensBesideTheNight(viewer)
  const screens = venueScreensOf(viewer)
  const organizationSettings = opensOrganizationSettings({
    sharedDevice: false,
    ofOrganization: everyVenue,
    serviceOnlyAt: viewer.venueRole ? [!opensBesideTheNight(viewer)] : [],
  })
  navigation.pathname = pathname ?? venuePath('vn_1', 'studio')
  renderWithIntl(
    <SidebarProvider>
      <AppSidebar
        // As the layout does: a venue with no screen to open is not listed.
        venues={
          screens.length > 0
            ? [
                {
                  id: 'vn_1',
                  name: 'Club',
                  reservations: viewer.reservations,
                  modules: ALL_ON,
                  screens,
                },
              ]
            : []
        }
        organizations={[{ id: 'tn_1', name: 'Group' }]}
        activeOrganizationId="tn_1"
        canCreateVenue={everyVenue}
        staffOnly={nightOnly}
        organizationSettings={organizationSettings}
        user={{ name: 'Maria', email: 'maria@example.com' }}
      />
    </SidebarProvider>,
  )
  const toggle = screen.queryByTestId('nav-settings-toggle')
  if (toggle && toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle)
  const paths = [...document.querySelectorAll('[data-sidebar="sidebar"] a[href]')]
    .map((link) => link.getAttribute('href') ?? '')
    .sort()
  cleanup()
  return paths.join(' ')
}

afterEach(cleanup)

describe('the pages the side menu reaches', () => {
  it('for the organisation’s owner and each default role', async () => {
    const rows = {
      organisationOwner: await reach(DEFAULT_ROLE_PERMISSIONS.owner, true),
      owner: await reach(DEFAULT_ROLE_PERMISSIONS.owner),
      manager: await reach(DEFAULT_ROLE_PERMISSIONS.manager),
      staff: await reach(DEFAULT_ROLE_PERMISSIONS.staff),
      noRole: await reach([]),
    }
    expect(rows).toMatchInlineSnapshot(`
      {
        "manager": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "noRole": "/venues /venues",
        "organisationOwner": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "owner": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "staff": "/venues/vn_1/reservations /venues/vn_1/tonight",
      }
    `)
  })

  it('for a role holding one permission only', async () => {
    const rows: Record<string, string> = {}
    for (const permission of PERMISSIONS) rows[permission] = await reach([permission])
    expect(rows).toMatchInlineSnapshot(`
      {
        "alerts.answer": "/venues/vn_1/tonight",
        "log.view": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "money.follow_up": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "night.view": "/venues/vn_1/tonight",
        "night.view_full": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "ordering.lift": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "ordering.pause": "/venues/vn_1/tonight",
        "reservations.block": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "reservations.edit_past": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "reservations.end_night": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "reservations.manage": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "reservations.pay_rule": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "reservations.tonight": "/venues/vn_1/reservations /venues/vn_1/tonight",
        "settings.alerts": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.codes": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.connect_payments": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.guards": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.guests": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.payment_tables": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.reservations": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.roles": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "settings.songs": "/settings /venues/vn_1/ordering/settings /venues/vn_1/reservations/settings /venues/vn_1/settings /venues/vn_1/songs/settings /venues/vn_1/studio /venues/vn_1/tables /venues/vn_1/tonight",
        "sold_out": "/venues/vn_1/tonight",
        "songs.queue": "/venues/vn_1/songs",
        "tables.open_close": "/venues/vn_1/tonight",
        "tables.resume": "/venues/vn_1/tonight",
      }
    `)
  })

  it('on the organisation’s own Settings, for an owner', async () => {
    expect(
      await reach(DEFAULT_ROLE_PERMISSIONS.owner, true, '/settings/general'),
    ).toMatchInlineSnapshot(`"/settings /venues /venues /venues/vn_1/studio"`)
  })
})
