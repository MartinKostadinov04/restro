// @vitest-environment jsdom
// The "No organisation yet" page names a contact for an invite only when SUPPORT_EMAIL is set
// (#474, lane 5 S28); otherwise it reads as it did before.
import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { renderWithIntl } from '@/test-utils'

import { NoOrganizationNotice } from './no-organization-notice'

const EMAIL = 'new.person@example.test'
const SUPPORT = 'support@example.invalid'

describe('NoOrganizationNotice', () => {
  it('names the contact as a mail link when SUPPORT_EMAIL is set', () => {
    const { container } = renderWithIntl(
      <NoOrganizationNotice email={EMAIL} supportEmail={SUPPORT} />,
    )
    const link = screen.getByRole('link', { name: SUPPORT })
    expect(link.getAttribute('href')).toBe(`mailto:${SUPPORT}`)
    expect(link.className).toContain('phone:min-h-11')
    expect(container.textContent).toBe(
      `${EMAIL} is not a member of any organisation. Ask the Restro team for an invite: ${SUPPORT}.`,
    )
  })

  it('says it in Bulgarian too', () => {
    const { container } = renderWithIntl(
      <NoOrganizationNotice email={EMAIL} supportEmail={SUPPORT} />,
      { locale: 'bg' },
    )
    expect(container.textContent).toContain(`Поискайте покана от екипа на Restro: ${SUPPORT}.`)
  })

  it('hides the contact line when SUPPORT_EMAIL is not set', () => {
    const { container } = renderWithIntl(
      <NoOrganizationNotice email={EMAIL} supportEmail={undefined} />,
    )
    expect(screen.queryByRole('link')).toBeNull()
    expect(container.textContent).toBe(
      `${EMAIL} is not a member of any organisation. Ask the Restro team to invite you.`,
    )
  })
})
