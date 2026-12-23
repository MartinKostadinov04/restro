import { expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { signInAs } from './sign-in'

// Restro's team in an organisation it does not belong to (D211, #1226), on a production build:
// it starts at the list of organisations, enters one, changes something there, reads both in the
// venue's Log, and leaves; after that the organisation's pages are closed to it. An owner has
// neither the list nor the bar. The fixture is scripts/seed-team-e2e.ts.
test.describe.configure({ mode: 'serial' })
test.setTimeout(90_000)

const TEAM_EMAIL = 'restro-team@demo-club.test'
const OWNER_EMAIL = 'door-owner@demo-club.test'
const LIST = /\/organizations$/

test.beforeAll(() => {
  runScript('./scripts/seed-team-e2e.ts', 'seed')
})

async function inEnglish(page: Page) {
  await page
    .context()
    .addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  await page.reload()
}

test('the team enters an organisation, changes its name, sees both in the Log, and leaves', async ({
  page,
}) => {
  await signInAs(page, TEAM_EMAIL, { lands: LIST })
  await inEnglish(page)
  await expect(page.getByRole('heading', { name: 'Organisations', level: 1 })).toBeVisible()
  await expect(page.getByTestId('team-bar')).toHaveCount(0)

  // Enter: the search narrows the list to one, and its venues open under the bar.
  await page.getByTestId('organizations-search').fill('door club')
  await expect(page.getByTestId('organizations-list').getByRole('listitem')).toHaveCount(1)
  await page.getByRole('button', { name: 'Enter Door Club' }).click()
  await expect(page).toHaveURL(/\/venues$/)
  await expect(page.getByTestId('team-bar')).toContainText("You are in Door Club as Restro's team.")

  // Change: what an owner may change, the team may.
  await page.goto('/settings/general')
  const name = page.getByTestId('general-name-field-input')
  for (const next of ['Door Club Group', 'Door Club']) {
    await page.getByTestId('general-name-edit').click()
    await name.fill(next)
    await name.press('Enter')
    await expect(page.getByTestId('general-name-text')).toHaveText(next)
  }

  // The Log of the venue names the entry and the change, both as Restro's team.
  await page.goto('/venues')
  await page.getByTestId('venue-card').getByRole('link', { name: 'Open' }).click()
  await expect(page).toHaveURL(/\/venues\/vn_[0-9A-Za-z]{22}\//)
  const venue = new URL(page.url()).pathname.split('/').slice(0, 3).join('/')
  await page.goto(`${venue}/tonight?view=log`)
  const log = page.getByTestId('log-list')
  await expect(log).toContainText("Restro's team entered the organisation")
  await expect(log).toContainText("Restro's team changed:")
  await expect(page.getByTestId('team-bar')).toBeVisible()

  // Leave: back at the list, and the venue's address leads there too.
  await page.getByTestId('team-bar-leave').click()
  await expect(page).toHaveURL(LIST)
  await expect(page.getByTestId('team-bar')).toHaveCount(0)
  await page.goto(`${venue}/studio`)
  await expect(page).toHaveURL(LIST)
})

test('an owner has no list of organisations and no bar', async ({ page }) => {
  await signInAs(page, OWNER_EMAIL)
  await page.goto('/organizations')
  await expect(page).toHaveURL(/\/venues/)
  await expect(page.getByTestId('team-bar')).toHaveCount(0)
  await expect(page.getByTestId('nav-all-organizations')).toHaveCount(0)
})
