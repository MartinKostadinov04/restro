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
// `reservations.pay_rule` reads the line and one line saying who may; on a shared device the button
// is there and the PIN sheet names the person (D141). Tonight's "Needs you" opens the same dialog,
// answer only, for a cancelled or deleted booking whose money nobody answered for. On a closed
// booking whose prepayment is still pending, "Record money…" is offered and ends it (#669).
//
// A card dispute on money taken online (#656) shows under the line: while open, where and by when
// the venue answers it (Restro doesn't answer disputes); then won or lost. It changes nothing of the
// record: what became of the money stays the person's to say.
import { decimalToMinor, MoneyError, minorToDecimal } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useCallback, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { WRAPS } from '@/lib/wrapping'
import { recordReservationMoneyAction } from '@/server/reservations/actions'
import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import { useDateText } from '@/tonight/day-picker'
import { useMoney } from '@/tonight/money'

import type { MoneyAnswer, PartyName } from './booking-actions'
import type { RvRunSpec } from './use-reservation-run'

type MoneyRead = NonNullable<RvDetailView['money']>

export type { MoneyAnswer }

/** The answers to the money question, in the order the dialog offers them. */
const ANSWERS = ['kept', 'to_give_back', 'given_back'] as const satisfies readonly MoneyAnswer[]

/** How money typed in by hand came; `online` is the provider's to mark. */
const METHODS_BY_HAND = ['cash', 'card', 'bank_transfer'] as const satisfies readonly Exclude<
  MoneyRead['method'],
  'online'
>[]

const METHOD_WORDS = {
  cash: 'mn_cash',
  card: 'mn_card',
  bank_transfer: 'mn_bank_transfer',
  online: 'mn_online',
} as const

const ANSWER_WORDS = {
  none: 'mn_a_none',
  kept: 'mn_a_kept',
  to_give_back: 'mn_a_to_give_back',
  given_back: 'mn_a_given_back',
} as const

/** One write of the record, as the sheet asks for it. */
export interface MoneyRecordChange {
  readonly reservationId: string
  readonly party: PartyName
  /** An amount and how it came, typed by hand; absent for money that came online. */
  readonly typed?: {
    readonly amountMinor: number
    readonly method: (typeof METHODS_BY_HAND)[number]
  }
  readonly returned: MoneyRead['returned']
  /** The write is over, whatever the answer: the sheet reads again. */
  readonly settled: () => void
  /** It worked: the dialog closes. */
  readonly done: () => void
}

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

/** What of the money is still with the club: the amount less what the provider gave back. */
function heldMinor(money: Pick<MoneyRead, 'amountMinor' | 'refundedMinor'>): number {
  return Math.max(0, money.amountMinor - money.refundedMinor)
}

/**
 * The line itself: "€30.00 · Cash · Given back", "€50.00 · Online · €20.00 of €50.00 given back"
 * for a part refund, "Being taken" before a due capture lands, and a sentence while it is to be
 * given back.
 */
function MoneyLine({ money }: { money: MoneyRead }) {
  const t = useTranslations('reservations')
  const format = useMoney()
  const parts = [format(money.amountMinor, money.currency), t(METHOD_WORDS[money.method])]
  if (money.taking) parts.push(t('mn_taking'))
  const part = money.refundedMinor > 0 && heldMinor(money) > 0
  if (part) {
    parts.push(
      t('mn_part', {
        given: format(money.refundedMinor, money.currency),
        amount: format(money.amountMinor, money.currency),
      }),
    )
  }
  if (money.returned === 'kept') parts.push(t('mn_kept'))
  if (money.returned === 'given_back') parts.push(t('mn_given_back'))
  return (
    <>
      <p className="[overflow-wrap:anywhere]" data-testid="rv-money-line">
        {parts.join(' · ')}
      </p>
      {money.returned === 'to_give_back' ? (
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

/** One radio card, the sheet's own pattern (the pay rule's choices). */
function Choice({
  name,
  value,
  chosen,
  busy,
  testId,
  label,
  onPick,
}: {
  name: string
  value: string
  chosen: boolean
  busy: boolean
  testId: string
  label: string
  onPick: () => void
}) {
  return (
    <label
      className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${
        chosen ? 'border-primary bg-primary/5' : ''
      } ${busy ? 'cursor-default opacity-70' : ''}`}
    >
      <input
        type="radio"
        className="sr-only"
        name={name}
        value={value}
        checked={chosen}
        disabled={busy}
        data-testid={testId}
        onChange={onPick}
      />
      <span className="[overflow-wrap:anywhere]">{label}</span>
    </label>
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

/**
 * "Record money…": the amount and how it came (by hand only), and what became of it. `answerOnly`
 * asks only what became of it: money that came online, and a booking taken out of the book (only
 * its answer may still change, from Tonight's "Needs you").
 */
export function RecordMoneyDialog({
  reservationId: id,
  party,
  money,
  answerOnly = false,
  busy,
  onRecord,
  onClose,
}: {
  reservationId: string
  party: PartyName
  money: MoneyRead | null
  answerOnly?: boolean
  busy: boolean
  onRecord: (change: MoneyRecordChange) => void
  onClose: () => void
}) {
  const t = useTranslations('reservations')
  const online = money?.method === 'online'
  const onlyAnswer = (online || answerOnly) && money !== null
  const [text, setText] = useState(money === null ? '' : minorToDecimal(money.amountMinor))
  const [method, setMethod] = useState<(typeof METHODS_BY_HAND)[number] | null>(
    money === null || money.method === 'online' ? null : money.method,
  )
  const [returned, setReturned] = useState<MoneyRead['returned']>(money?.returned ?? 'none')
  const [amountProblem, setAmountProblem] = useState<string | null>(null)
  const [methodProblem, setMethodProblem] = useState<string | null>(null)

  function record() {
    let typed: MoneyRecordChange['typed']
    if (!onlyAnswer) {
      let minor: number | null = null
      try {
        minor = decimalToMinor(text.trim().replace(',', '.'))
      } catch (error) {
        if (!(error instanceof MoneyError)) throw error
      }
      const badAmount = minor === null || minor < 1
      setAmountProblem(badAmount ? t('mn_bad') : null)
      setMethodProblem(method === null ? t('mn_pick_method') : null)
      if (badAmount || minor === null || method === null) return
      typed = { amountMinor: minor, method }
    }
    onRecord({
      reservationId: id,
      party,
      ...(typed === undefined ? {} : { typed }),
      returned,
      settled: () => {},
      done: onClose,
    })
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md" data-testid="rv-money-dialog">
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{t('mn_record')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {online ? t('mn_online_d') : onlyAnswer ? t('mn_answer_d') : t('mn_dialog_d')}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 text-sm">
          {onlyAnswer ? null : (
            <>
              <div className="grid gap-1">
                <label htmlFor={`rv-money-amount-${id}`} className="text-muted-foreground">
                  {t('mn_amount')}
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    id={`rv-money-amount-${id}`}
                    inputMode="decimal"
                    className="w-28 max-w-full"
                    value={text}
                    disabled={busy}
                    aria-invalid={amountProblem === null ? undefined : true}
                    aria-describedby={
                      amountProblem === null ? undefined : `rv-money-amount-problem-${id}`
                    }
                    data-testid="rv-money-amount"
                    onChange={(event) => {
                      setText(event.target.value)
                      setAmountProblem(null)
                    }}
                  />
                </div>
                <FieldError id={`rv-money-amount-problem-${id}`}>{amountProblem}</FieldError>
              </div>
              <div className="grid gap-2">
                <p className="text-muted-foreground" id={`rv-money-method-${id}`}>
                  {t('mn_method')}
                </p>
                <div
                  role="radiogroup"
                  aria-labelledby={`rv-money-method-${id}`}
                  aria-invalid={methodProblem === null ? undefined : true}
                  aria-describedby={
                    methodProblem === null ? undefined : `rv-money-method-problem-${id}`
                  }
                  className="grid gap-2"
                >
                  {METHODS_BY_HAND.map((one) => (
                    <Choice
                      key={one}
                      name={`rv-money-method-${id}`}
                      value={one}
                      chosen={method === one}
                      busy={busy}
                      testId={`rv-money-method-${one}`}
                      label={t(METHOD_WORDS[one])}
                      onPick={() => {
                        setMethod(one)
                        setMethodProblem(null)
                      }}
                    />
                  ))}
                </div>
                <FieldError id={`rv-money-method-problem-${id}`}>{methodProblem}</FieldError>
              </div>
            </>
          )}
          <div className="grid gap-2">
            <p className="text-muted-foreground" id={`rv-money-returned-${id}`}>
              {t('mn_returned')}
            </p>
            <div
              role="radiogroup"
              aria-labelledby={`rv-money-returned-${id}`}
              className="grid gap-2"
            >
              {(['none', ...ANSWERS] as const).map((one) => (
                <Choice
                  key={one}
                  name={`rv-money-returned-${id}`}
                  value={one}
                  chosen={returned === one}
                  busy={busy}
                  testId={`rv-money-returned-${one}`}
                  label={t(ANSWER_WORDS[one])}
                  onPick={() => setReturned(one)}
                />
              ))}
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className={WRAPS}
            disabled={busy}
            data-testid="rv-money-dialog-do"
            onClick={record}
          >
            {t('mn_do')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={WRAPS}
            data-testid="rv-money-dialog-keep"
            onClick={onClose}
          >
            {t('mn_leave')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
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
  // On a shared device the button is drawn and the PIN sheet names the person (D141).
  const may = (frame.can.payRule || frame.device) && onRecord !== undefined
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
