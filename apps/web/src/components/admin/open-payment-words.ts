'use client'

// The one card payment, or refund, that holds back a venue's deletion or a Disconnect (#1290), as
// both sentences name it. One set of words, because it is one rule (`openVenuePayment` in core).
import { useTranslations } from 'next-intl'
import { useCallback } from 'react'
import { z } from 'zod'

import { useTablesCalled } from '@/reservations/plan-words'
import type { DeleteVenueResult } from '@/server/venues-result'

type OpenCardPayment = Extract<DeleteVenueResult, { readonly error: 'card_payment_open' }>['open']

/** What a refused Disconnect says is open: a payment, never a refund, which doesn't hold it back. */
export const OpenVenuePaymentSchema = z.discriminatedUnion('what', [
  z.object({
    what: z.literal('table'),
    label: z.string(),
    numbered: z.boolean(),
    releasing: z.boolean(),
  }),
  z.object({ what: z.literal('prepayment') }),
  z.object({ what: z.literal('song_request') }),
])

/** Names the open thing for the middle of a sentence. */
export function useOpenPaymentWords() {
  const t = useTranslations('workspace.settings.danger.dialog.openPayment')
  const tablesCalled = useTablesCalled()
  return useCallback(
    (open: OpenCardPayment): string => {
      if (open.what !== 'table') return t(open.what)
      const table = tablesCalled([open])
      return open.releasing ? t('releasing', { table }) : table
    },
    [t, tablesCalled],
  )
}
