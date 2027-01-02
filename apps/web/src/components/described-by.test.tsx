// @vitest-environment jsdom
// The shared controls that name a line drawn outside them (#1005): each takes the line's id and
// puts it on the element a screen reader reads.
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { RenameField } from '@/composer/rename-field'
import { Segmented } from '@/design/segmented'
import { MinutesSelect } from '@/ordering/settings/hours-panel'
import { renderWithIntl } from '@/test-utils'

const nothing = () => undefined

describe('a shared control names the line it is given', () => {
  it('the rename field', () => {
    renderWithIntl(
      <RenameField
        initial="Bar"
        label="Venue name"
        describedBy="help"
        onSave={nothing}
        onCancel={nothing}
      />,
    )
    expect(screen.getByRole('textbox').getAttribute('aria-describedby')).toBe('help')
  })

  it('the segmented choice', () => {
    renderWithIntl(
      <Segmented
        label="Layout"
        value="a"
        options={[{ value: 'a', label: 'A' }]}
        describedBy="help"
        onChange={nothing}
      />,
    )
    expect(screen.getByRole('group').getAttribute('aria-describedby')).toBe('help')
  })

  it('the minutes choice', () => {
    renderWithIntl(
      <MinutesSelect
        id="call"
        label=""
        value={5}
        choices={[5]}
        describedBy="help"
        onChange={nothing}
      />,
    )
    expect(screen.getByRole('combobox').getAttribute('aria-describedby')).toBe('help')
  })
})
