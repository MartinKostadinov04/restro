'use client'

// The slot the face draws the song card step's form into (#524; D127, D145): the host's own, made
// from the values the server gave for the open payment, and mounted only through the connectors'
// registry (`connectors/card-forms`), as the booking page's prepayment is. The face loads no
// provider library and decides no outcome: the screen follows the server's own reading of the hold
// (D72). A new payment (new values) is a new slot, so the face mounts the form again for it.

import type { PayFormSlot } from '@restro/shell'
import { useMemo, useRef } from 'react'
import type { CardFormLook } from '@/connectors/card-form-types'
import { cardFormFor, cardReturnUrl } from '@/connectors/card-forms'
import type { Songs } from './use-songs'

export function useSongPayForm(songs: Songs, look: CardFormLook | null): PayFormSlot | undefined {
  const form = songs.payment?.reply?.form ?? null
  const latest = useRef({
    look,
    cardReturned: songs.cardReturned,
    markRedirect: songs.markRedirect,
  })
  latest.current = { look, cardReturned: songs.cardReturned, markRedirect: songs.markRedirect }
  const provider = form?.provider ?? null
  const values = form === null ? null : JSON.stringify(form.values)

  // biome-ignore lint/correctness/useExhaustiveDependencies: the form's identity is its provider and values; the rest is read from `latest`
  return useMemo<PayFormSlot | undefined>(() => {
    if (provider === null || values === null) return undefined
    const card = cardFormFor(provider)
    const parsed = JSON.parse(values) as Record<string, string>
    return {
      mount(target, props) {
        if (card === null) return { update: () => {}, unmount: () => {} }
        return card.mount(target as HTMLElement, props, {
          look: latest.current.look,
          values: parsed,
          returnUrl: cardReturnUrl(window.location.href),
          onReturned: () => latest.current.cardReturned(),
          markRedirect: (on) => latest.current.markRedirect(on),
        })
      },
    }
  }, [provider, values])
}
