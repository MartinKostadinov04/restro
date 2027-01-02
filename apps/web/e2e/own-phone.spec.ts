import { type Browser, type CDPSession, expect, type Page, test } from '@playwright/test'

import { endpointFor, rowOf, stubPush } from './push-stub'
import { signInAs } from './sign-in'
import { ADMIN_EMAIL, expectHydrated, PASSKEY_ORIGIN, VENUE_NAME } from './support'

// A person's own phone (#1280) on a production build, in Bulgarian, as the demo owner and the person:
//
//   The owner adds a person, opens their sheet and gets a code for a phone; the phone types it on
//   /phone, its lock is used, and it is signed in; the owner's dialog says so by itself
//   The phone signs out and in again with its lock, and no email
//   The code works once; a phone whose lock isn't used gets nothing, and the code stays good
//   The owner removes the phone: it is out at its next page and can't sign in again
//   Alerts stay with their person: whoever takes the phone over, or signs in on it next, gets none
//   Somebody with an email adds a passkey from their name menu, signs in with it, and removes it
//   Where a phone can't be set up, the page names the shared tablet
//
// A passkey belongs to a name, never to an IP address, so these pages are served on `localhost`
// (`PASSKEY_ORIGIN`, a web server of its own). The phone's lock is Chromium's own stand-in, which the
// DevTools protocol gives (`WebAuthn.addVirtualAuthenticator`): the signature, the challenge and the
// "was the lock used" mark are real, and our server checks them as on a phone.
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

// A name of this run's own: an earlier run's person may still be in a reused database.
const PERSON = `Тест Телефон ${Date.now()}`

/** The first screen the person's role opens; its address takes a few steps to settle on. */
const INSIDE = /\/venues\/vn_[^/?]+\//

interface Phone {
  readonly page: Page
  /** Whether whoever holds the phone uses its lock when it asks. */
  readonly lockIsUsed: (used: boolean) => Promise<void>
  readonly close: () => Promise<void>
}

/** A phone: a browser of its own at a phone's size, with a screen lock; `alertsAt` is its push address. */
async function phone(browser: Browser, alertsAt?: string): Promise<Phone> {
  const context = await browser.newContext({
    baseURL: PASSKEY_ORIGIN,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  })
  if (alertsAt !== undefined) {
    await stubPush(context, { permission: 'granted', endpoint: alertsAt })
  }
  const page = await context.newPage()
  const devtools: CDPSession = await context.newCDPSession(page)
  await devtools.send('WebAuthn.enable')
  const { authenticatorId } = await devtools.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  return {
    page,
    lockIsUsed: async (isUserVerified) => {
      await devtools.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified })
    },
    close: () => context.close(),
  }
}

async function typeCode(page: Page, code: string) {
  await page.goto('/phone')
  const field = page.getByLabel('Код')
  await expectHydrated(field)
  await field.fill(code)
  await page.getByRole('button', { name: 'Настрой този телефон' }).click()
}

const noSidewaysScroll = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )

let owner: Page
let theirs: Phone
let inside = ''
let venue = ''

test.beforeAll(async ({ browser }) => {
  test.setTimeout(180_000)
  const context = await browser.newContext({
    baseURL: PASSKEY_ORIGIN,
    viewport: { width: 1280, height: 900 },
  })
  owner = await context.newPage()
  // Through the form: a session kept from another spec is another address's.
  await signInAs(owner, ADMIN_EMAIL, { lands: /\/venues$/, fresh: true })
  await owner
    .getByRole('link', { name: new RegExp(VENUE_NAME) })
    .first()
    .click()
  await expect(owner).toHaveURL(/\/venues\/vn_[^/?]+/)
  const venueId = new URL(owner.url()).pathname.split('/')[2] ?? ''
  venue = `/venues/${venueId}`
  await owner.goto(`${venue}/settings?section=staff`)
  await owner.getByRole('button', { name: 'Добави човек' }).first().click()
  await owner.getByLabel('Име').fill(PERSON)
  await owner.getByRole('button', { name: 'Добави', exact: true }).click()
  await expect(owner.getByTestId('pin-result')).toBeVisible()
  await owner.getByRole('button', { name: 'Готово' }).click()
  await owner.getByRole('button', { name: `Какво може да прави ${PERSON}` }).click()
  await expect(owner.getByTestId('person-phones')).toContainText('Още няма телефони.')
  theirs = await phone(browser)
})
test.afterAll(async () => {
  await theirs?.close()
  await owner?.context().close()
})

const dialog = () => owner.getByRole('dialog', { name: `Код за ${PERSON}` })

test('sets a phone up with a code, and the owner sees it come in', async () => {
  await owner.getByRole('button', { name: 'Добави телефон' }).click()
  const shown = dialog().getByTestId('person-phone-code')
  await expect(shown).toHaveText(/^[0-9A-Z]{3}-[0-9A-Z]{3}-[0-9A-Z]{3}$/)
  const code = (await shown.textContent()) ?? ''
  await expect(dialog()).toContainText(`${PASSKEY_ORIGIN}/phone`)
  const { page } = theirs

  // The lock isn't used: nothing is set up, and the code is still good.
  await theirs.lockIsUsed(false)
  await typeCode(page, code)
  await expect(page.getByTestId('phone-error')).toBeVisible()
  await noSidewaysScroll(page)
  await theirs.lockIsUsed(true)

  // Typed the way people type: small letters, spaces.
  await typeCode(page, code.toLowerCase().replaceAll('-', ' '))
  await expect(page).toHaveURL(INSIDE, { timeout: 30_000 })
  inside = page.url()
  // The address made for their account is nobody's business, theirs included.
  await expect(page.locator('body')).not.toContainText('@')

  await expect(dialog().getByRole('status')).toHaveText('Телефонът е добавен.')
  await dialog().getByRole('button', { name: 'Готово' }).click()
  await expect(owner.getByTestId('person-phones').getByRole('listitem')).toHaveCount(1)

  // It worked once.
  await typeCode(page, code)
  await expect(page.getByTestId('phone-error')).toHaveText('Кодът вече не важи. Поискайте нов.')
})

test('signs out, and in again with the lock alone', async () => {
  const { page } = theirs
  await page.goto('/login')
  // Still signed in: the failed code took nothing away.
  await expect(page).not.toHaveURL(/\/login/)
  await page.context().clearCookies()
  await page.goto('/login')
  await noSidewaysScroll(page)
  await page.getByRole('button', { name: 'Влез без парола' }).click()
  await expect(page).toHaveURL(INSIDE, { timeout: 30_000 })
})

test('ends at once when the owner removes the phone', async () => {
  const section = owner.getByTestId('person-phones')
  await section.getByRole('button', { name: /^Премахни: / }).click()
  await owner.getByRole('button', { name: 'Премахни телефона' }).click()
  await expect(owner.getByText('Телефонът е премахнат.')).toBeVisible()
  await expect(section.getByRole('listitem')).toHaveCount(0)

  const { page } = theirs
  await page.goto(inside)
  await expect(page).toHaveURL(/\/login/)
  await page.getByRole('button', { name: 'Влез без парола' }).click()
  await expect(page.getByTestId('login-error')).toHaveText(
    'Това устройство вече не може да влиза. Поискайте нов код или влезте с имейл.',
  )
  await expect(page).toHaveURL(/\/login/)
})

test('alerts stay with their person, whoever has the phone next', async ({ browser }) => {
  const alertsAt = endpointFor('taken-over')
  const taken = await phone(browser, alertsAt)
  const { page } = taken
  const held = () => page.evaluate(() => sessionStorage.getItem('push.held'))
  const live = async () => (await rowOf(alertsAt)).filter((row) => row.revoked_at === null)
  const turnOn = async () => {
    await page.goto(`${venue}/tonight`)
    await page.getByTestId('push-control').getByRole('button', { name: 'Включи' }).click()
    await expect(page.getByTestId('push-control')).toHaveAttribute('data-state', 'on')
    await expect.poll(held).toBe('1')
  }

  // The owner's alerts are on, and then the phone is somebody else's.
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/, fresh: true })
  await turnOn()
  expect(await live()).toMatchObject([{ email: ADMIN_EMAIL }])
  await owner.getByRole('button', { name: 'Добави телефон' }).click()
  await typeCode(page, (await dialog().getByTestId('person-phone-code').textContent()) ?? '')
  await expect(page).toHaveURL(INSIDE, { timeout: 30_000 })
  expect(await held()).toBe('0')
  expect(await live()).toEqual([])

  // Theirs are on. Their sign-in runs out: signing in again keeps them, and somebody else ends them.
  await turnOn()
  await page.context().clearCookies()
  await page.goto('/login')
  await page.getByRole('button', { name: 'Влез без парола' }).click()
  await expect(page).toHaveURL(INSIDE, { timeout: 30_000 })
  expect(await held()).toBe('1')
  expect(await live()).toHaveLength(1)
  await page.context().clearCookies()
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/, fresh: true })
  expect(await held()).toBe('0')

  // Signing out ends them on both sides.
  await turnOn()
  expect(await live()).toMatchObject([{ email: ADMIN_EMAIL }])
  await page.getByRole('button', { name: 'Отвори менюто' }).click()
  await page.getByTestId('user-menu').click()
  await page.getByTestId('sign-out').click()
  await expect(page).toHaveURL(/\/login/)
  expect(await held()).toBe('0')
  expect(await live()).toEqual([])
  await taken.close()
})

test('somebody with an email adds their own, signs in with it, and removes it', async ({
  browser,
}) => {
  const mine = await phone(browser)
  const { page } = mine
  const open = async () => {
    await page.getByRole('button', { name: 'Отвори менюто' }).click()
    await page.getByTestId('user-menu').click()
    await page.getByTestId('passkeys').click()
  }
  const passkeys = page.getByTestId('passkeys-dialog')
  await signInAs(page, ADMIN_EMAIL, { lands: /\/venues$/, fresh: true })
  await open()
  await expect(passkeys).toContainText('Още няма ключове за достъп.')

  // The lock isn't used: none is made.
  await mine.lockIsUsed(false)
  await passkeys.getByRole('button', { name: 'Добави ключ за достъп' }).click()
  await expect(page.getByText('Нищо не е настроено. Опитайте отново.')).toBeVisible()
  await expect(passkeys.getByRole('listitem')).toHaveCount(0)
  await mine.lockIsUsed(true)
  await passkeys.getByRole('button', { name: 'Добави ключ за достъп' }).click()
  await expect(page.getByText('Ключът за достъп е добавен.')).toBeVisible()
  await expect(passkeys.getByRole('listitem')).toHaveCount(1)
  await noSidewaysScroll(page)

  // A second one is not made where there is one.
  await passkeys.getByRole('button', { name: 'Добави ключ за достъп' }).click()
  await expect(page.getByText('На това устройство вече има ваш ключ за достъп.')).toBeVisible()

  await page.context().clearCookies()
  await page.goto('/login')
  await page.getByRole('button', { name: 'Влез без парола' }).click()
  await expect(page).not.toHaveURL(/\/login/, { timeout: 30_000 })

  // Removing the one this sign-in was made with ends the sign-in.
  await page.goto('/venues')
  await open()
  await passkeys.getByRole('button', { name: /^Премахни: / }).click()
  await page.getByRole('button', { name: 'Премахни ключа' }).click()
  await expect(page).toHaveURL(/\/login/, { timeout: 30_000 })
  await page.getByRole('button', { name: 'Влез без парола' }).click()
  await expect(page.getByTestId('login-error')).toBeVisible()
  await mine.close()
})

test('names the shared tablet where a phone can’t be set up', async ({ page }) => {
  // The other web server's address is an IP address, which can have no passkey.
  await page.goto('/phone')
  await expect(page.getByTestId('phone-error')).toHaveText(
    'На този телефон не може да се влиза така. Използвайте своя ПИН на общия таблет.',
  )
  await page.goto('/login')
  await expect(page.getByLabel('Имейл')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Влез без парола' })).toHaveCount(0)
})
