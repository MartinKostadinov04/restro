// Opens the folded lists of the Table manager, as a person would with a tap each (nothing opens by
// itself, #1172): every area's "Show N tables" and every Not assigned group. The payment group
// stays as it is: the specs that need it open it themselves.
import { expect, type Page } from '@playwright/test'

export async function openTableFolds(page: Page) {
  await expect(page.getByTestId('tables-tab')).toBeVisible()
  const closed = page.locator(
    '[data-testid="fold-toggle"][aria-expanded="false"], [data-testid="group-not-assigned"] [data-testid="group-trigger"][data-state="closed"]',
  )
  // A tap before React has hydrated the page does nothing, so tap again until none is left closed.
  await expect(async () => {
    for (const toggle of await closed.all()) await toggle.click()
    await expect(closed).toHaveCount(0, { timeout: 1000 })
  }).toPass()
}
