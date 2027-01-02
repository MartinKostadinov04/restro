import { expect, type Locator, type Page } from '@playwright/test'

// What the e2e tests share: the demo owner that `pnpm db:seed:dev` creates. The values come from
// the environment (.env.local) and default to the ones in .env.example, which are local-only.
export const ADMIN_EMAIL = process.env.DEV_ADMIN_EMAIL ?? 'owner@demo-club.test'
export const ADMIN_PASSWORD = process.env.DEV_ADMIN_PASSWORD ?? 'local-only-not-a-secret'
export const VENUE_NAME = 'Demo Club Sofia'
// The barsy-linked item that `scripts/seed-item-sheet.ts` puts in the demo venue (Bulgarian name).
export const ITEM_SHEET_ITEM = 'Негрони (e2e)'

// The Integration tab's test (scripts/seed-integration-e2e.ts): its own organisation, venue and two
// people with the demo password, one owner and one plain member.
export const INTEGRATION_OWNER_EMAIL = 'integration-owner@demo-club.test'
export const INTEGRATION_MEMBER_EMAIL = 'integration-member@demo-club.test'
export const INTEGRATION_VENUE_NAME = 'Integration Club Sofia'

// The Publish tab's test (scripts/seed-publish-e2e.ts): its own organisation and venue, an owner and
// a plain member with the demo password, and the real worker running beside the web server.
export const PUBLISH_OWNER_EMAIL = 'publish-owner@demo-club.test'
export const PUBLISH_MEMBER_EMAIL = 'publish-member@demo-club.test'
export const PUBLISH_SLUG = 'publish-club'

// The guest page's test (scripts/seed-guest-e2e.ts publishes these): the demo venue's menu at
// /m/demo-club-<its code> in the brand colour below (the code is random and made when the venue is
// created: specs read it with `addressOfVenue`, e2e/menu-path.ts), a table code, and a second,
// tagged menu at /m/tag-fixture-<TAG_PUBLIC_ID>. The tagged menu is a fixture with no venue row, so
// its public code is a fixed one.
export const GUEST_SLUG = 'demo-club'
export const GUEST_BRAND = '#2563eb'
export const GUEST_TABLE_TOKEN = 'tb_e2eGuestTable000001'
export const GUEST_TABLE_LABEL = '12'
export const TAG_SLUG = 'tag-fixture'
export const TAG_PUBLIC_ID = 'tagfixture01'
// A third published menu, for the look a snapshot names (SH-04): the tagged fixture again, drawn in
// Editorial with a forced dark scheme and Playfair Display. Like the tagged menu it has no venue
// row, so its public code is a fixed one.
export const LOOK_SLUG = 'look-fixture'
export const LOOK_PUBLIC_ID = 'lookfixture1'
// The order venue's spot for the location check (#76): the phones stand on it, or across town.
export const ORDER_SPOT = { lat: 42.6977, lng: 23.3219 }

// The Tonight screen's test (scripts/seed-tonight-e2e.ts): its own organisation and venue, an owner,
// a waiter with a phone and a bar tablet's account (all with the demo password), and two people with
// PINs: Maria (Staff, 1234) and Georgi (Manager, 4321). The pepper is the test servers' (the PIN
// check uses it; playwright.config.ts gives it to them).
export const TONIGHT_OWNER_EMAIL = 'tonight-owner@demo-club.test'
export const TONIGHT_WAITER_EMAIL = 'tonight-waiter@demo-club.test'
export const TONIGHT_TABLET_EMAIL = 'tonight-tablet@demo-club.test'
export const TONIGHT_VENUE_NAME = 'Tonight Club Sofia'
export const TONIGHT_PIN_PEPPER = 'e2e-only-pin-pepper-not-used-anywhere-else-0123456789'
/** The guest link's key (#579) of the test servers: the spec works a booking's token out with it. */
export const E2E_GUEST_LINK_KEY = 'e2e-only-guest-link-key-not-used-anywhere-else-0123456789'

/**
 * Booking Club's own website (#609): a made-up `https://` origin on this machine, on a port of its
 * own (the test servers' port + 5, moving with E2E_PORT). The booking fixture names it in the
 * venue's settings every time it runs, so every booking spec publishes the same booking file;
 * booking-embed.spec.ts serves a page on it over https and frames the booking page from there.
 */
export function e2eVenueWebsite(port = Number(process.env.E2E_PORT ?? 3100)): string {
  return `https://127.0.0.1:${port + 5}`
}

/**
 * Waits until React has hydrated a server-rendered control, so that a click on it runs its handler.
 * The page's HTML is clickable long before that (more so under `next dev`), and a click that lands
 * in the gap does nothing: no menu opens, no action is sent. React puts its props on the element
 * only once it has hydrated it.
 */
export async function expectHydrated(control: Locator) {
  await expect
    .poll(() =>
      control.evaluate((element) =>
        Object.keys(element).some((key) => key.startsWith('__reactProps$')),
      ),
    )
    .toBe(true)
}

/**
 * Waits until no menu, popover or dialog is left on the page, the closing ones included, before a
 * test opens a dialog and presses Escape in it (#1120). A Radix menu or dialog stays on the page
 * for its closing animation, and while it is there it keeps hearing Escape: a dialog opened in
 * that time takes Escape over one render after focus has already moved into it, so an Escape in
 * between goes to the closing menu and the dialog stays open. The same goes for pressing a menu's
 * button again while that menu is still closing: the closing menu takes the press as one outside
 * it and closes the menu just opened (#1235).
 */
export async function expectLayersClosed(page: Page) {
  await expect(
    page.locator('[data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"]'),
  ).toHaveCount(0)
}

/**
 * Opens the side menu's one "Settings" (D217) where it is shut, so its pages can be read and
 * opened. On a phone, inside the menu's sheet, which must be open. Retried: a tap before the page
 * has hydrated does nothing.
 */
export async function openSettingsList(scope: Page | Locator): Promise<void> {
  const toggle = scope.getByTestId('nav-settings-toggle')
  await expect(toggle).toHaveCount(1)
  await expect(async () => {
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'true', { timeout: 1_000 })
  }).toPass()
}

/** The web server a passkey can belong to: a name, where the others are an IP address (#1280). */
export const PASSKEY_ORIGIN = `http://localhost:${Number(process.env.E2E_PORT ?? 3100) + 6}`
