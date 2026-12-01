'use client'

// The reservation's money dialog, on shared ground (#719; D136): "Record money…" on a booking's
// sheet and Tonight's "Needs you" open the same dialog, so it sits in service/ and neither module
// imports the other. The words stay in the reservations namespace; the dialog says and does what
// it did when it lived in reservations/.
import { decimalToMinor, MoneyError, minorToDecimal } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useState } from 'react'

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
import type { RvDetailView } from '@/server/reservations/view'

/** The party named in a sentence: its name, or "No name" for a walk-in nobody named. */
export type PartyName = string

/** What became of a reservation's money: kept by the club, to be given back, or given back. */
export type MoneyAnswer = Exclude<NonNullable<RvDetailView['money']>['returned'], 'none'>

export type MoneyRead = NonNullable<RvDetailView['money']>

/** The answers to the money question, in the order the dialog offers them. */
export const ANSWERS = [
  'kept',
  'to_give_back',
  'given_back',
] as const satisfies readonly MoneyAnswer[]

/** How money typed in by hand came; `online` is the provider's to mark. */
export const METHODS_BY_HAND = [
  'cash',
  'card',
  'bank_transfer',
] as const satisfies readonly Exclude<MoneyRead['method'], 'online'>[]

export const METHOD_WORDS = {
  cash: 'mn_cash',
  card: 'mn_card',
  bank_transfer: 'mn_bank_transfer',
  online: 'mn_online',
} as const

export const ANSWER_WORDS = {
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

/** What of the money is still with the club: the amount less what the provider gave back. */
export function heldMinor(money: Pick<MoneyRead, 'amountMinor' | 'refundedMinor'>): number {
  return Math.max(0, money.amountMinor - money.refundedMinor)
}

/** One radio card, the sheet's own pattern (the pay rule's choices). */
export function Choice({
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
