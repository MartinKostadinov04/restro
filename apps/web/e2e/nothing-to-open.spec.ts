import { type Browser, expect, type Page, test } from '@playwright/test'

import { runScript } from './global-setup'
import { signInAs } from './sign-in'

// The pages of somebody with nothing to open (#1305) on a production build, on a phone: the venue's
// one small page, and the two ways the venues list is empty in an organisation that has venues. A
// DJ's page of the same address is in songs.spec.ts (#1265).
test.describe.configure({ mode: 'serial' })
test.setTimeout(240_000)

const WAITER = 'quiet-waiter@demo-club.test'
const FLOATER = 'quiet-floater@demo-club.test'
const MEMBER = 'quiet-member@demo-club.test'

const PHONE = { width: 390, height: 844 }

let venueId = ''

test.beforeAll(() => {
  const printed =
    runScript('./scripts/seed-nothing-e2e.ts', 'seed').trim().split('\n').at(-1) ?? '{}'
  venueId = (JSON.parse(printed) as { venueId: string }).venueId
  expect(venueId).toMatch(/^vn_/)
})

async function open(browser: Browser, email: string, lands: RegExp) {
  const context = await browser.newContext({ viewport: PHONE })
  const page = await context.newPage()
  await signInAs(page, email, { lands })
  await context.addCookies([{ name: 'NEXT_LOCALE', value: 'en', url: new URL(page.url()).origin }])
  return { context, page }
}

/** The words, a "Check again" that loads the whole page anew and ends where it began, no overflow. */
async function says(page: Page, testId: string, title: string, text: string) {
  const state = page.getByTestId(testId)
  await expect(state).toContainText(title)
  await expect(state).toContainText(text)
  const checkAgain = state.getByRole('link', { name: 'Check again' })
  await expect(checkAgain).toBeInViewport()
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  )
  expect(overflow).toBeLessThanOrEqual(0)
  const address = page.url()
  const loaded = page.waitForEvent('load')
  await checkAgain.click()
  await loaded
  await expect(page).toHaveURL(address)
  await expect(state).toBeVisible()
}

test('a waiter whose venue has nothing on is told so, from the venue and from the list', async ({
  browser,
}) => {
  const offPage = new RegExp(`/venues/${venueId}/songs/off$`)
  const { context, page } = await open(browser, WAITER, offPage)
  for (const address of ['/venues', `/venues/${venueId}`, `/venues/${venueId}/tonight`]) {
    await page.goto(address)
    await expect(page, address).toHaveURL(offPage)
  }
  await says(
    page,
    'nothing-to-open',
    'This account has nothing to open at this venue',
    'What you can open depends on your role and on the parts of Restro the venue uses. Ask someone who can change roles or switch modules on.',
  )
  await context.close()
})

test('with roles at two venues that open nothing, the list says so', async ({ browser }) => {
  const { context, page } = await open(browser, FLOATER, /\/venues$/)
  await page.goto('/venues')
  await says(
    page,
    'venues-nothing-opens',
    'You have nothing to open at your venues',
    'What you can open depends on your role and on the parts of Restro each venue uses. Ask someone who can change roles or switch modules on.',
  )
  await context.close()
})

test('with no role at any venue, the list says there is no access', async ({ browser }) => {
  const { context, page } = await open(browser, MEMBER, /\/venues$/)
  await page.goto('/venues')
  await says(
    page,
    'venues-no-access',
    'You have no access to any venue',
    'Ask someone who can give roles to give you one at a venue.',
  )
  await expect(page.getByTestId('venues-empty')).toHaveCount(0)
  await context.close()
})
