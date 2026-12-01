'use client'

// The provider's card form on the song screen (#524; D127, D145), mounted only through the
// connectors' registry: the Payment Element carries Apple Pay and Google Pay as other tabs of the
// same form (row 1.25), and no card is kept anywhere. The form decides no outcome: the screen
// follows the server's own reading of the hold (D72).

import type { PayFormHandle, SongPaymentReply } from '@restro/shell'
import { useEffect, useRef } from 'react'
import type { CardFormLook } from '@/connectors/card-form-types'
import { cardFormFor, cardReturnUrl } from '@/connectors/card-forms'

export function SongCardForm({
  form,
  look,
  locale,
  label,
  failedText,
  onReturned,
  markRedirect,
}: {
  readonly form: NonNullable<SongPaymentReply['form']>
  readonly look: CardFormLook | null
  /** The form's own language: "bg" or "en". */
  readonly locale: string
  /** The pay button's text ("Confirm 5,00 EUR"). */
  readonly label: string
  readonly failedText: string
  readonly onReturned: () => void
  readonly markRedirect: (on: boolean) => void
}) {
  const target = useRef<HTMLDivElement>(null)
  const handle = useRef<PayFormHandle | null>(null)
  const latest = useRef({ look, onReturned, markRedirect, label, locale, failedText })
  latest.current = { look, onReturned, markRedirect, label, locale, failedText }
  const values = JSON.stringify(form.values)

  // The form is mounted once for its values; a changed label only updates it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `values` is the form's identity; the rest is read from `latest`
  useEffect(() => {
    const element = target.current
    const card = cardFormFor(form.provider)
    if (element === null || card === null) return
    const now = latest.current
    handle.current = card.mount(
      element,
      {
        label: now.label,
        buttonClass: 'song-pay-button',
        locale: now.locale,
        failedText: now.failedText,
      },
      {
        look: now.look,
        values: form.values,
        returnUrl: cardReturnUrl(window.location.href),
        onReturned: () => latest.current.onReturned(),
        markRedirect: (on) => latest.current.markRedirect(on),
      },
    )
    return () => {
      handle.current?.unmount()
      handle.current = null
    }
  }, [form.provider, values])

  useEffect(() => {
    handle.current?.update({
      label,
      buttonClass: 'song-pay-button',
      locale,
      failedText,
    })
  }, [label, locale, failedText])

  return <div ref={target} data-testid="song-card-form" className="mt-3" />
}
