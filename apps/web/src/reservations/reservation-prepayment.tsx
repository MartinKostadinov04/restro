'use client'

// The Prepayment line of a reservation's sheet (#582; spec #322, Implementation Decisions 4; D136):
// how the booking's prepayment stands — asked (the guest's card not held yet), held, taken, let go,
// or not taken — and, while the request waits for its answer, the amount Confirm takes (from the
// answer on it never changes). The amount is typed in
// place and saved on Enter or when the field is left, with Undo on the toast; it is at most what the
// card holds (a hold is never raised) and at least the smallest amount the venue's payment account
// takes. A role without `reservations.pay_rule` reads the line as text and one line saying who may;
// on a shared device the field is there and the PIN sheet names the person (D141).
import { decimalToMinor, MoneyError, minorToDecimal } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useState } from 'react'

import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { setPrepaymentAmountAction } from '@/server/reservations/actions'
import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import { useMoney } from '@/tonight/money'

import type { PartyName } from './booking-actions'
import type { RvRunSpec } from './use-reservation-run'

/** One change of the amount, as the sheet asks for it. */
export interface PrepaymentAmountChange {
  readonly reservationId: string
  readonly party: PartyName
  readonly amountMinor: number
  readonly previousMinor: number
  readonly currency: string
  /** The write is over, whatever the answer: the sheet reads again. */
  readonly settled: () => void
}

/** The amount's write, through the plan's runner (its toast, its Undo and its PIN sheet). */
export function usePrepaymentAmount({
  frame,
  run,
  onChanged,
}: {
  frame: RvFrame
  run: (spec: RvRunSpec) => void
  onChanged: () => void
}) {
  const t = useTranslations('reservations')
  const money = useMoney()
  const venueId = frame.venueId
  return useCallback(
    ({
      reservationId,
      party,
      amountMinor,
      previousMinor,
      currency,
      settled,
    }: PrepaymentAmountChange) =>
      run({
        id: `rv-prepay-amount:${reservationId}`,
        done: t('pp_done', { amount: money(amountMinor, currency) }),
        pin: { title: t('pp_pin', { party }), body: t('bk_pin_b') },
        act: (pin) =>
          setPrepaymentAmountAction({
            venueId,
            reservationId,
            amountMinor,
            ...(pin === undefined ? {} : { pin }),
          }),
        again: {
          label: t('p_undo'),
          done: t('pp_done', { amount: money(previousMinor, currency) }),
          act: (pin?: string) =>
            setPrepaymentAmountAction({
              venueId,
              reservationId,
              amountMinor: previousMinor,
              ...(pin === undefined ? {} : { pin }),
            }),
        },
        refusal: (error, details) => {
          if (error === 'below_minimum' && typeof details?.minimumMinor === 'number') {
            return t('pp_min', { min: money(details.minimumMinor, currency) })
          }
          if (error === 'above_held' && typeof details?.heldMinor === 'number') {
            return t('pp_above', { held: money(details.heldMinor, currency) })
          }
          if (error === 'prepayment_settled') return t('pp_settled')
          if (error === 'prepayment_answered') return t('pp_answered')
          return null
        },
        after: () => {
          settled()
          onChanged()
        },
      }),
    [money, onChanged, run, t, venueId],
  )
}

/** The words of each state, with the amount where it has one. */
const STATE_WORDS = {
  asked: 'pp_asked',
  held: 'pp_held',
  taken: 'pp_taken',
  released: 'pp_released',
  not_taken: 'pp_not_taken',
} as const

export function PrepaymentSection({
  detail,
  frame,
  busy,
  onAmount,
}: {
  detail: RvDetailView
  frame: RvFrame
  busy: boolean
  /** Absent where the screen offers no change of the amount: the line is read-only. */
  onAmount: ((change: PrepaymentAmountChange) => void) | undefined
}) {
  const t = useTranslations('reservations')
  const money = useMoney()
  const prepayment = detail.prepayment
  const savedText = prepayment === null ? '' : minorToDecimal(prepayment.amountMinor)
  const [text, setText] = useState(savedText)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => {
    setText(savedText)
    setProblem(null)
  }, [savedText])
  if (prepayment === null) return null

  const amount = money(prepayment.amountMinor, prepayment.currency)
  // The amount changes while the request waits for its answer: Confirm asks for the capture.
  const answered = detail.row.status !== 'requested'
  const open = !answered && (prepayment.state === 'asked' || prepayment.state === 'held')
  const words =
    answered && prepayment.state === 'held' ? 'pp_held_answered' : STATE_WORDS[prepayment.state]
  // On a shared device the field is drawn and the PIN sheet names the person (D141).
  const may = (frame.can.payRule || frame.device) && onAmount !== undefined
  const party: PartyName = detail.row.name ?? t('no_name')

  function save() {
    if (prepayment === null || onAmount === undefined) return
    const typed = text.trim()
    if (typed === savedText) {
      setProblem(null)
      return
    }
    let minor: number
    try {
      minor = decimalToMinor(typed.replace(',', '.'))
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error
      setProblem(t('pp_bad'))
      return
    }
    if (minor < 1) {
      setProblem(t('pp_bad'))
      return
    }
    if (minor > prepayment.heldMinor) {
      setProblem(t('pp_above', { held: money(prepayment.heldMinor, prepayment.currency) }))
      return
    }
    setProblem(null)
    onAmount({
      reservationId: detail.row.id,
      party,
      amountMinor: minor,
      previousMinor: prepayment.amountMinor,
      currency: prepayment.currency,
      settled: () => setText(savedText),
    })
  }

  return (
    <section className="space-y-2" data-testid="rv-prepay">
      <h3 className="font-medium">{t('pp_title')}</h3>
      <p className="[overflow-wrap:anywhere]" data-testid="rv-prepay-state">
        {t(words, { amount })}
      </p>
      {open && may ? (
        <div className="grid gap-1">
          <label htmlFor={`rv-prepay-amount-${detail.row.id}`} className="text-muted-foreground">
            {t('pp_amount')}
          </label>
          <div className="flex items-center gap-2">
            <Input
              id={`rv-prepay-amount-${detail.row.id}`}
              inputMode="decimal"
              className="w-28 max-w-full"
              value={text}
              disabled={busy}
              aria-invalid={problem === null ? undefined : true}
              aria-describedby={problem === null ? undefined : `rv-prepay-problem-${detail.row.id}`}
              data-testid="rv-prepay-amount"
              onChange={(event) => {
                setText(event.target.value)
                setProblem(null)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') save()
                if (event.key === 'Escape') {
                  setText(savedText)
                  setProblem(null)
                }
              }}
              onBlur={save}
            />
            <span className="text-muted-foreground">{prepayment.currency}</span>
          </div>
          <p className="text-muted-foreground">
            {t('pp_amount_d', { held: money(prepayment.heldMinor, prepayment.currency) })}
          </p>
          {/* The shared error line (#450): it takes its room once the press that left the field is over. */}
          <FieldError id={`rv-prepay-problem-${detail.row.id}`}>{problem}</FieldError>
        </div>
      ) : null}
      {open && onAmount !== undefined && !may ? (
        <p className="text-muted-foreground" data-testid="rv-prepay-cant">
          {t('pp_cant')}
        </p>
      ) : null}
    </section>
  )
}
