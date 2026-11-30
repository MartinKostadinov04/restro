import { useTranslations } from 'next-intl'

/**
 * What the "No organisation yet" page says to a signed-in person who belongs to no organisation:
 * who they are signed in as and where to ask for an invite (#474). With a support address
 * (`SUPPORT_EMAIL`) the ask names it as a mail link, 44 px tall on a phone; without one the page
 * reads as it did before, with no contact.
 */
export function NoOrganizationNotice({
  email,
  supportEmail,
}: {
  email: string
  supportEmail: string | undefined
}) {
  const t = useTranslations('noOrganization')

  if (supportEmail === undefined) return <>{t('description', { email })}</>

  return (
    <>
      {t.rich('descriptionWithContact', {
        email,
        address: supportEmail,
        // The message wraps {address} in <contact>…</contact>, so the link text is the address itself.
        // Everything else on the card is quiet text, so the link takes the foreground colour and
        // an underline rather than a second accent (D107, D123).
        contact: (chunks) => (
          <a
            href={`mailto:${supportEmail}`}
            className="inline-flex items-center font-medium text-foreground underline underline-offset-4 phone:min-h-11"
          >
            {chunks}
          </a>
        ),
      })}
    </>
  )
}
