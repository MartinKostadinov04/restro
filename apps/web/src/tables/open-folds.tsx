// For the tables' tests: draws the screen, then opens every folded list of tables, as a person
// would tap each "Show N tables" (nothing opens by itself, #1172).
import { fireEvent, screen } from '@testing-library/react'
import type { ReactElement } from 'react'

import { renderWithIntl } from '@/test-utils'

export function openFolds() {
  for (const toggle of screen.queryAllByTestId('fold-toggle')) {
    if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle)
  }
}

export function renderOpen(ui: ReactElement, options?: Parameters<typeof renderWithIntl>[1]) {
  const result = renderWithIntl(ui, options)
  openFolds()
  return result
}
