'use client'

// The Money line of a reservation's sheet (#584; spec #322 stories 21–23 and 25; D136): the one
// record of money on a booking — how much, how it came (cash, card, bank transfer, or online), and
// whether it was given back. "Record money…" fills it in by hand; a prepayment taken online marks it
// by itself, and a refund made in the provider's dashboard marks it given back. Money that came
// online keeps its amount and method: the dialog asks only what became of it.
//
// Cancel and Delete ask "what happens to the money?" inside their own dialog when the booking has
// money nobody answered for (`MoneyQuestion`, a radio group in the ConfirmDialog: never a disabled
// control instead), naming what is still held. A prepayment Confirm made due counts before its
// capture lands ("being taken"), and a part refund shows on the line. A role without
// `booking_money.record` reads the line and one line saying who may; on a shared device the button
// is there and the PIN sheet names the person (D141). The dialog itself now lives in
// `@/service/reservation-money-dialog` (#719), where Tonight's "Needs you" opens it too, answer only,
// for a cancelled or deleted booking whose money nobody answered for. On a closed
// booking whose prepayment is still pending, "Record money…" is offered and ends it (#669).
//
// A card dispute on money taken online (#656) shows under the line: while open, where and by when
// the venue answers it (Restro doesn't answer disputes); then won or lost. It changes nothing of the
// record: what became of the money stays the person's to say.
import { useTranslations } from 'next-intl'
import { useCallback, useState } from 'react'

import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field-error'
import { WRAPS } from '@/lib/wrapping'
import { recordReservationMoneyAction } from '@/server/reservations/actions'
import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import { useDateText } from '@/service/day-picker'
import { useMoney } from '@/service/money'
import {
  ANSWER_WORDS,
  ANSWERS,
  Choice,
  heldMinor,
  METHOD_WORDS,
  type MoneyAnswer,
  type MoneyRead,
  type MoneyRecordChange,
  RecordMoneyDialog,
} from '@/service/reservation-money-dialog'

import type { RvRunSpec } from './use-reservation-run'

export type { MoneyAnswer, MoneyRecordChange }

/** "Record money…"'s write, through the plan's runner (its toast and its PIN sheet). */
export function useRecordMoney({
  frame,
  run,
  onChanged,
}: {
  frame: RvFrame
  run: (spec: RvRunSpec) => void
  onChanged: () => void
}) {
  const t = useTranslations('reservations')
  const venueId = frame.venueId
  return useCallback(
    ({ reservationId, party, typed, returned, settled, done }: MoneyRecordChange) =>
      run({
        id: `rv-money:${reservationId}`,
        done: t('mn_done'),
        pin: { title: t('mn_pin', { party }), body: t('bk_pin_b') },
        act: (pin) =>
          recordReservationMoneyAction({
            venueId,
            reservationId,
            ...(typed === undefined ? {} : typed),
            returned,
            ...(pin === undefined ? {} : { pin }),
          }),
        onDone: done,
        after: () => {
          settled()
          onChanged()
        },
      }),
    [onChanged, run, t, venueId],
  )
}

/**
 * What the line says of money going back. "Given back" only once the provider made the refund: while
 * it holds one (#1398), all of the money or part of it is "being given back". With one refund made
 * and another held, both are said, the made one first (#1412). Nothing is said here of a refund whose
 * end nobody knows: Tonight asks about it.
 */
function backWords(money: MoneyRead): {
  readonly parts: readonly {
    readonly key: 'mn_part' | 'mn_part_held' | 'mn_being_given_back'
    readonly givenMinor: number
  }[]
  /** None of it is left with the club: nothing of what was recorded about it is left to say. */
  readonly underWay: boolean
} {
  const madeMinor = money.refundedMinor - money.refundHeldMinor
  const onItsWayMinor = money.refundHeldMinor - money.refundNotKnownMinor
  const parts: ReturnType<typeof backWords>['parts'][number][] = []
  if (madeMinor > 0 && madeMinor < money.amountMinor) {
    parts.push({ key: 'mn_part', givenMinor: madeMinor })
  }
  if (onItsWayMinor > 0) {
    const all = onItsWayMinor >= money.amountMinor
    parts.push({ key: all ? 'mn_being_given_back' : 'mn_part_held', givenMinor: onItsWayMinor })
  }
  return { parts, underWay: money.refundHeldMinor > 0 && heldMinor(money) === 0 }
}

/**
 * The line itself: "€30.00 · Cash · Given back", "€50.00 · Online · €20.00 of €50.00 given back"
 * for a part refund, "Being given back" while the provider holds the refund, "Being taken" before a
 * due capture lands, and a sentence while it is to be given back.
 */
function MoneyLine({ money }: { money: MoneyRead }) {
  const t = useTranslations('reservations')
  const format = useMoney()
  const parts = [format(money.amountMinor, money.currency), t(METHOD_WORDS[money.method])]
  if (money.taking) parts.push(t('mn_taking'))
  const { parts: back, underWay } = backWords(money)
  for (const { key, givenMinor } of back) {
    parts.push(
      t(key, {
        given: format(givenMinor, money.currency),
        amount: format(money.amountMinor, money.currency),
      }),
    )
  }
  if (!underWay) {
    if (money.returned === 'kept') parts.push(t('mn_kept'))
    if (money.returned === 'given_back') parts.push(t('mn_given_back'))
  }
  return (
    <>
      <p className="[overflow-wrap:anywhere]" data-testid="rv-money-line">
        {parts.join(' · ')}
      </p>
      {money.returned === 'to_give_back' && !underWay ? (
        <p className="text-muted-foreground" data-testid="rv-money-to-give-back">
          {t('mn_to_give_back')}
        </p>
      ) : null}
      {money.dispute === null ? null : <DisputeLine dispute={money.dispute} />}
    </>
  )
}

/** A card dispute on the money (#656): where and by when to answer it, then won or lost. */
function DisputeLine({ dispute }: { dispute: NonNullable<MoneyRead['dispute']> }) {
  const t = useTranslations('reservations')
  const dateText = useDateText()
  const provider = dispute.provider ?? t('mn_provider_none')
  const text =
    dispute.state === 'won'
      ? t('mn_dispute_won')
      : dispute.state === 'lost'
        ? t('mn_dispute_lost')
        : dispute.due === null
          ? t('mn_dispute_open_no_date', { provider })
          : t('mn_dispute_open', { provider, date: dateText(dispute.due.date) })
  return (
    <p
      className={`[overflow-wrap:anywhere] ${dispute.state === 'open' ? 'font-medium' : 'text-muted-foreground'}`}
      data-testid="rv-money-dispute"
    >
      {text}
    </p>
  )
}

/**
 * The money question inside Cancel's and Delete's dialog (story 22): what happens to the amount
 * paid. Nothing is chosen at first, so the answer is always the person's; Do without one says so.
 */
export function MoneyQuestion({
  money,
  reservationId,
  answer,
  problem,
  busy,
  onAnswer,
}: {
  money: MoneyRead
  reservationId: string
  answer: MoneyAnswer | null
  /** Do was pressed with no answer chosen. */
  problem: boolean
  busy: boolean
  onAnswer: (answer: MoneyAnswer) => void
}) {
  const t = useTranslations('reservations')
  const format = useMoney()
  // The amount still held: what the provider already gave back is not asked about again.
  const question = t('mn_q', { amount: format(heldMinor(money), money.currency) })
  return (
    <div className="grid gap-2 text-sm" data-testid="rv-money-question">
      <p className="font-medium [overflow-wrap:anywhere]" id={`rv-money-q-${reservationId}`}>
        {question}
      </p>
      <div
        role="radiogroup"
        aria-labelledby={`rv-money-q-${reservationId}`}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `rv-money-q-problem-${reservationId}` : undefined}
        className="grid gap-2"
      >
        {ANSWERS.map((one) => (
          <Choice
            key={one}
            name={`rv-money-answer-${reservationId}`}
            value={one}
            chosen={answer === one}
            busy={busy}
            testId={`rv-money-answer-${one}`}
            label={t(ANSWER_WORDS[one])}
            onPick={() => onAnswer(one)}
          />
        ))}
      </div>
      <FieldError id={`rv-money-q-problem-${reservationId}`}>
        {problem ? t('mn_q_pick') : null}
      </FieldError>
    </div>
  )
}

function mayRecordMoney(frame: RvFrame): boolean {
  return frame.can.record || frame.device
}

/** Whether the sheet offers this person "Record money…": the booking allows it, and so may they. */
export function offersRecordMoney(detail: RvDetailView, frame: RvFrame): boolean {
  return detail.prepaymentOffers.record && mayRecordMoney(frame)
}

export function MoneySection({
  detail,
  frame,
  busy,
  onRecord,
}: {
  detail: RvDetailView
  frame: RvFrame
  busy: boolean
  /** Absent where the screen offers no change of the record: the line is read-only. */
  onRecord: ((change: MoneyRecordChange) => void) | undefined
}) {
  const t = useTranslations('reservations')
  const [open, setOpen] = useState(false)
  const money = detail.money
  const may = mayRecordMoney(frame) && onRecord !== undefined
  // A card still holding the money is the provider's to settle, and money still wanted is recorded
  // through "Paid in cash" while the party is to come; once the booking is closed it is recorded
  // here, which ends the pending prepayment (#669). The booking's read decides (`record`).
  const settling = !detail.prepaymentOffers.record
  // A role that may not, on a booking with no money, has nothing to read here.
  if (money === null && !may) return null
  if (money === null && settling) return null

  return (
    <section className="space-y-2" data-testid="rv-money">
      <h3 className="font-medium">{t('mn_title')}</h3>
      {money === null ? (
        <p className="text-muted-foreground" data-testid="rv-money-none">
          {t('mn_none')}
        </p>
      ) : (
        <MoneyLine money={money} />
      )}
      {may && !settling ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-money-record"
          onClick={() => setOpen(true)}
        >
          {t('mn_record')}
        </Button>
      ) : null}
      {onRecord !== undefined && !may ? (
        <p className="text-muted-foreground" data-testid="rv-money-cant">
          {t('mn_cant')}
        </p>
      ) : null}
      {open && onRecord !== undefined ? (
        <RecordMoneyDialog
          reservationId={detail.row.id}
          party={detail.row.name ?? t('no_name')}
          money={money}
          busy={busy}
          onRecord={onRecord}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </section>
  )
}
