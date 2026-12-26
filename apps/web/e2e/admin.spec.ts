import { expect, test } from '@playwright/test'

import { leaveRoomForSignIn, noteSignIn, signInAs } from './sign-in'
import { ADMIN_EMAIL, ADMIN_PASSWORD, openSettingsList, VENUE_NAME } from './support'

// The whole admin frame on a production build, in Bulgarian (the default language) and English:
// sign in, venue grid, venue workspace with its URL-mirrored tabs, language switch, sign out.
// The tests share one demo owner, so they run in order.
test.describe.configure({ mode: 'serial' })

test('an unauthenticated visitor is sent to the sign-in page, which offers no sign-up', async ({
  page,
}) => {
  await page.goto('/venues')
  await expect(page).toHaveURL(/\/login\?next=%2Fvenues$/)
  await expect(page.getByRole('heading', { name: 'Вход' })).toBeVisible()
  // No sign-up: the page offers no registration, only a note that access is by invitation.
  await expect(page.getByText('Достъпът е само с покана.')).toBeVisible()
  await expect(page.getByRole('link', { name: /регистр|sign up/i })).toHaveCount(0)
})

test('a wrong password is refused with a message and stays on the sign-in page', async ({
  page,
}) => {
  await page.goto('/login')
  await page.getByLabel('Имейл').fill(ADMIN_EMAIL)
  await page.getByLabel('Парола').fill(`${ADMIN_PASSWORD}-wrong`)
  // The form is filled by hand, because the refusal is what this test is about; the limiter counts
  // a refused password like any other sign-in, and a fourth one would be answered with 429 and a
  // different message, so it waits for room and is counted like the helper's.
  await leaveRoomForSignIn(page)
  noteSignIn()
  await page.getByRole('button', { name: 'Вход' }).click()
  await expect(page.getByTestId('login-error')).toHaveText('Имейлът или паролата не са верни.')
  await expect(page).toHaveURL(/\/login/)
})

test('sign in, open a venue, switch tabs (the URL follows), switch language, sign out', async ({
  page,
}) => {
  // --- sign in ----------------------------------------------------------------------------
  // Through the form, not with a session kept from an earlier spec: signing in is what this covers.
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/, fresh: true })

  // --- venue grid: only this organisation's venue -------------------------------------------
  await expect(page.getByRole('heading', { name: 'Заведения', level: 1 })).toBeVisible()
  const cards = page.getByTestId('venue-card')
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText(VENUE_NAME)
  // The card names the guest address (the organisation's and the venue's address names, D84), the
  // venue's state (the global setup publishes the demo menu), where its menu comes from (this
  // venue has no till) and a Preview menu that opens the guest address in a new tab (D86).
  await expect(cards.first().getByTestId('venue-card-address')).toHaveText('/m/demo-club/demo-club')
  await expect(cards.first().getByTestId('venue-card-state')).toHaveText('На живо')
  await expect(cards.first().getByTestId('venue-card-source')).toHaveText('На ръка')
  const preview = cards.first().getByRole('link', { name: 'Преглед на менюто' })
  await expect(preview).toHaveAttribute('href', '/m/demo-club/demo-club')
  await expect(preview).toHaveAttribute('target', '_blank')

  // --- open the venue ------------------------------------------------------------------------
  await cards.first().getByRole('link', { name: 'Отвори' }).click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/studio$/)
  // The sidebar names the venue (its switcher) and lists its places (D161, D217); the page's
  // heading names the screen. The Studio is open by default (its own spec tests it in depth).
  await expect(page.getByTestId('venue-switcher')).toContainText(VENUE_NAME)
  await expect(page.getByRole('heading', { name: 'Студио', level: 1 })).toBeVisible()
  await expect(page.locator('[data-nav="studio"]')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByTestId('composer')).toBeVisible()

  // --- screens live in the URL ---------------------------------------------------------------
  await page.getByRole('link', { name: 'Управление на масите', exact: true }).click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/tables$/)
  await expect(page.getByRole('heading', { name: 'Управление на масите', level: 1 })).toBeVisible()
  // No Publishing screen (D97): the Publish button heads every screen (its own spec tests it).
  await expect(page.getByRole('link', { name: 'Публикуване', exact: true })).toHaveCount(0)
  await expect(page.getByTestId('publish-button')).toBeVisible()

  await openSettingsList(page)
  await page.locator('[data-nav="settings-venue"]').click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/settings$/)
  await expect(page.getByText('Europe/Sofia')).toBeVisible()
  await expect(page.getByText('07:00')).toBeVisible()

  // A reload keeps the screen; an address that names the first section is sent to the one
  // address, which names none (C9).
  await page.goto(`${new URL(page.url()).pathname}?section=general`)
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/settings$/)
  await page.reload()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/settings$/)
  // A full load shows the nav's streamed fallback until React swaps it in: wait for one copy (#620).
  await expect(page.locator('[data-nav="settings-venue"]')).toHaveCount(1)
  await expect(page.locator('[data-nav="settings-venue"]')).toHaveAttribute('aria-current', 'page')
  await expect(page.getByText('Europe/Sofia')).toBeVisible()

  // --- language: the user menu switches it, the cookie keeps it -------------------------------
  await page.getByTestId('user-menu').click()
  await page.getByRole('menuitemradio', { name: 'English' }).click()
  await expect(page.getByRole('link', { name: 'Venue', exact: true })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Venue settings', level: 1 })).toBeVisible()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\/settings$/)

  // --- sign out ------------------------------------------------------------------------------
  await page.getByTestId('user-menu').click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login/)
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible()
  // The session is gone: the admin is closed again.
  await page.goto('/venues')
  await expect(page).toHaveURL(/\/login\?next=%2Fvenues$/)
})

test('the development-only field preview does not exist in a production build', async ({
  request,
}) => {
  const response = await request.get('/dev/fields')
  expect(response.status()).toBe(404)
})
