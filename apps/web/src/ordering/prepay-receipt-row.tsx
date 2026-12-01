'use client'

// The till to-do of a booking's prepayment (#585, D175): the POS did not issue its receipt, so the
// till does and staff type its number back. Closing it is two taps and the number: the field, then
// Save. A role that may not answer Needs you sees the row and no field. The same on every venue.
import { useTranslations } from 'next-intl'
import { useCallback, useId, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { WRAPS_WIDE } from '@/lib/wrapping'
import { prepaymentReceiptNumberAction } from '@/server/tonight/actions'
import type { ActionRow } from '@/server/tonight/view'

import { useMoney } from '@/service/money'
import { useTonightRun } from './run'

type PrepayReceipt = NonNullable<ActionRow['prepayReceipt']>

/**
 * The row's title: whose prepayment, how much, and from when the receipt is due. Where the POS may
 * already hold the sale, staff are sent to find it in `source`, never to ring it up again.
 */
export function usePrepayReceiptTitle() {
  const t = useTranslations('tonight')
  const money = useMoney()
  return useCallback(
    (todo: PrepayReceipt, source: string) => {
      const values = { amount: money(todo.amountMinor, todo.currency), time: todo.due }
      if (todo.saleMaybeMade) {
        return todo.name === null
          ? t('pr_t_find_noname', { ...values, source })
          : t('pr_t_find', { ...values, source, name: todo.name })
      }
      return todo.name === null
        ? t('pr_t_noname', values)
        : t('pr_t', { ...values, name: todo.name })
    },
    [t, money],
  )
}

/** The receipt's number as the till printed it, and Save. */
export function PrepayReceiptAnswer({
  venueId,
  todo,
  primary,
}: {
  venueId: string
  todo: PrepayReceipt
  primary: boolean
}) {
  const t = useTranslations('tonight')
  const { run, busy } = useTonightRun()
  const [number, setNumber] = useState('')
  const field = useId()
  const typed = number.trim()
  return (
    <form
      className="flex w-full flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        if (typed === '') return
        run({
          id: `prepay_receipt:${todo.paymentId}`,
          act: () =>
            prepaymentReceiptNumberAction({
              venueId,
              paymentId: todo.paymentId,
              receiptNumber: typed,
            }),
          done: t('pr_toast'),
        })
      }}
    >
      <div className="min-w-0 flex-1 basis-40 space-y-1">
        <label htmlFor={field} className="text-sm font-medium">
          {t('pr_number')}
        </label>
        <Input
          id={field}
          value={number}
          onChange={(event) => setNumber(event.target.value)}
          inputMode="text"
          autoComplete="off"
          maxLength={64}
          data-testid="prepay-receipt-number"
        />
      </div>
      <Button
        type="submit"
        variant={primary ? 'default' : 'outline'}
        className={WRAPS_WIDE}
        disabled={busy || typed === ''}
      >
        {t('pr_save')}
      </Button>
    </form>
  )
}
