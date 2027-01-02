'use client'

// The Prepayment line of a reservation's sheet (#582; spec #322, Implementation Decisions 4; D136):
// how the booking's prepayment stands — asked (the guest's card not held yet), held, taken, let go,
// or not taken — and, while the request waits for its answer, the amount Confirm takes (from the
// answer on it never changes). The amount is typed in
// place and saved on Enter or when the field is left, with Undo on the toast; it is at most what the
// card holds (a hold is never raised) and at least the smallest amount the venue's payment account
// takes. A role without `booking_money.rule` reads the line as text and one line saying who may;
// on a shared device the field is there and the PIN sheet names the person (D141).
//
// A booking whose money is still wanted (#583) reads "Prepayment pending", or, once the card's hold
// ran out at its deadline, that the card is no longer held. Its two buttons sit here: **Send
// payment link**, the primary one ("Choose then act": the guest's email, then Send), which emails
// the guest his own booking link to pay on, and **Paid in cash**, a confirmation naming the amount.
// Both need `booking_money.link` and `booking_money.cash` (Martin 11-30 on #322), each logged under the person's name; a
// role without it sees no buttons and one line. The amount stays `booking_money.rule`'s, so a
// role with those and not that one sees the two buttons and reads the amount as text.
//
// A prepayment whose payment never settled, 7 days past its capture deadline (#661), offers an
// owner **Close as unresolved**: it closes the prepayment in Restro only, nothing is sent to the
// payment provider, and the closed line says that it is not known if the money was taken (D214): no
// link and no cash after that, and money found taken goes through "Record money…". Only on
// a personal sign-in, never on a shared device.
import { decimalToMinor, MoneyError, minorToDecimal } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useState } from 'react'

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
import {
  closeUnresolvedPrepaymentAction,
  paidInCashAction,
  sendPaymentLinkAction,
  setPrepaymentAmountAction,
} from '@/server/reservations/actions'
import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import { ConfirmDialog } from '@/service/confirm-dialog'
import { useMoney } from '@/service/money'
import { LookMark } from '@/service/payment-look'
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
          if (error === 'prepayment_unknown') return t('pp_unknown')
          if (error === 'prepayment_not_charged') return t('pp_not_charged')
          if (error === 'prepayment_charged_late') return t('pp_charged_late_no')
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

/** One "Send payment link", as the sheet asks for it (#583). */
export interface PaymentLinkSend {
  readonly reservationId: string
  readonly party: PartyName
  /** The address typed in the dialog; null sends to the one on the guest's record. */
  readonly email: string | null
  /** The currency of the amount the link asks, for a refusal's words. */
  readonly currency: string
  /** It worked: the dialog closes. */
  readonly done: () => void
}

/** One "Paid in cash", the amount the confirmation named (#583). */
export interface CashPayment {
  readonly reservationId: string
  readonly party: PartyName
  readonly amountMinor: number
  readonly currency: string
  readonly done: () => void
}

/** One "Close as unresolved", as the confirmation asks for it (#661). */
export interface UnresolvedClose {
  readonly reservationId: string
  readonly party: PartyName
  readonly done: () => void
}

/** The refusals the two buttons can say more about than the general wording. */
function usePendingRefusal() {
  const t = useTranslations('reservations')
  const money = useMoney()
  return useCallback(
    (currency: string) =>
      (error: string, details: Readonly<Record<string, unknown>> | undefined): string | null => {
        if (error === 'guest_missing') return t('pp_link_no_guest')
        if (error === 'email_missing') return t('pp_link_no_email')
        if (error === 'link_unavailable') return t('pp_link_unavailable')
        if (error === 'prepayment_off') return t('pp_off')
        if (error === 'paying_not_set_up') return t('pp_paying_off')
        if (error === 'prepayment_held') return t('pp_already_held')
        if (error === 'prepayment_busy') return t('pp_busy')
        if (error === 'prepayment_checking') return t('pp_checking_no')
        if (error === 'prepayment_settled') return t('pp_settled')
        if (error === 'prepayment_unknown') return t('pp_unknown')
        if (error === 'prepayment_not_charged') return t('pp_not_charged')
        if (error === 'prepayment_charged_late') return t('pp_charged_late_no')
        if (error === 'prepayment_not_asked') return t('pp_not_asked')
        if (error === 'prepayment_not_overdue') return t('pp_unres_early')
        if (error === 'prepayment_amount_changed' && typeof details?.amountMinor === 'number') {
          return t('pp_cash_changed', { amount: money(details.amountMinor, currency) })
        }
        return null
      },
    [money, t],
  )
}

/** The two writes of a booking whose money is still wanted, through the plan's runner (#583). */
export function usePrepaymentPending({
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
  const refusal = usePendingRefusal()
  const venueId = frame.venueId
  const sendLink = useCallback(
    ({ reservationId, party, email, currency, done }: PaymentLinkSend) =>
      run({
        id: `rv-prepay-link:${reservationId}`,
        done: t('pp_link_done', { party }),
        pin: { title: t('pp_link_pin', { party }), body: t('bk_pin_b') },
        act: (pin) =>
          sendPaymentLinkAction({
            venueId,
            reservationId,
            email,
            ...(pin === undefined ? {} : { pin }),
          }),
        refusal: refusal(currency),
        onDone: () => done(),
        after: onChanged,
      }),
    [onChanged, refusal, run, t, venueId],
  )
  const paidInCash = useCallback(
    ({ reservationId, party, amountMinor, currency, done }: CashPayment) =>
      run({
        id: `rv-prepay-cash:${reservationId}`,
        done: t('pp_cash_done', { party, amount: money(amountMinor, currency) }),
        pin: { title: t('pp_cash_pin', { party }), body: t('bk_pin_b') },
        act: (pin) =>
          paidInCashAction({
            venueId,
            reservationId,
            amountMinor,
            ...(pin === undefined ? {} : { pin }),
          }),
        refusal: refusal(currency),
        onDone: () => done(),
        after: onChanged,
      }),
    [money, onChanged, refusal, run, t, venueId],
  )
  // An owner's, on a fresh sign-in (#661): no PIN sheet, a shared device is refused.
  const closeUnresolved = useCallback(
    ({ reservationId, party, done }: UnresolvedClose) =>
      run({
        id: `rv-prepay-unresolved:${reservationId}`,
        done: t('pp_unres_done', { party }),
        act: () => closeUnresolvedPrepaymentAction({ venueId, reservationId }),
        refusal: refusal(''),
        onDone: () => done(),
        after: onChanged,
      }),
    [onChanged, refusal, run, t, venueId],
  )
  return { sendLink, paidInCash, closeUnresolved }
}

/** The words of each state, with the amount where it has one. */
const STATE_WORDS = {
  asked: 'pp_asked',
  held: 'pp_held',
  taken: 'pp_taken',
  released: 'pp_released',
  not_taken: 'pp_not_taken',
  lapsed: 'pp_lapsed',
  // Past its deadline and never settled: the hold may be gone, or the money taken (D214).
  checking: 'pp_checking',
  cash: 'pp_cash',
  // Closed by a person with no answer: as unknown as `outcome_unknown` (D214).
  unresolved: 'pp_outcome_unknown',
  // Restro lost access to the venue's payment account (D213).
  not_charged: 'pp_not_charged',
  outcome_unknown: 'pp_outcome_unknown',
  // Ended, and the provider said later that the card was charged (#1290).
  charged_late: 'pp_charged_late',
} as const

/** A plain shape check of a typed address: the server's own check decides. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * "Send payment link" (#583), "Choose then act": the guest's email, filled from his record where
 * it holds one, then Send. An address typed here is kept on his record.
 */
export function PaymentLinkDialog({
  detail,
  busy,
  onSendLink,
  onClose,
}: {
  detail: RvDetailView
  busy: boolean
  onSendLink: (send: PaymentLinkSend) => void
  onClose: () => void
}) {
  const t = useTranslations('reservations')
  const money = useMoney()
  const party = detail.row.name ?? t('no_name')
  const offers = detail.prepaymentOffers
  const amountMinor = offers.amountMinor ?? detail.prepayment?.amountMinor ?? null
  const amount = amountMinor === null ? '' : money(amountMinor, offers.currency)
  const onSend = (email: string | null) =>
    onSendLink({
      reservationId: detail.row.id,
      party,
      email,
      currency: offers.currency,
      done: onClose,
    })
  // The address on record is the one the link goes to: never changed from here. The field is
  // there only where the record holds none.
  const saved = detail.email?.trim() ?? ''
  const [email, setEmail] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const fieldId = `rv-prepay-link-email-${detail.row.id}`

  function send() {
    if (saved !== '') {
      onSend(null)
      return
    }
    const typed = email.trim()
    if (typed === '') {
      setProblem(t('pp_link_no_email'))
      return
    }
    if (!EMAIL_SHAPE.test(typed)) {
      setProblem(t('pp_link_bad_email'))
      return
    }
    setProblem(null)
    onSend(typed)
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-md" data-testid="rv-prepay-link-dialog">
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">
            {t('pp_link_t', { party })}
          </DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t('pp_link_b', { amount })}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-1"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            send()
          }}
        >
          {saved !== '' ? (
            <p className="text-sm [overflow-wrap:anywhere]" data-testid="rv-prepay-link-to">
              {t('pp_link_to', { email: saved })}
            </p>
          ) : (
            <>
              <label htmlFor={fieldId} className="text-sm text-muted-foreground">
                {t('pp_link_email')}
              </label>
              <Input
                id={fieldId}
                type="email"
                inputMode="email"
                autoComplete="off"
                value={email}
                disabled={busy}
                aria-invalid={problem === null ? undefined : true}
                aria-describedby={problem === null ? undefined : `${fieldId}-problem`}
                data-testid="rv-prepay-link-email"
                onChange={(event) => {
                  setEmail(event.target.value)
                  setProblem(null)
                }}
              />
              <FieldError id={`${fieldId}-problem`}>{problem}</FieldError>
            </>
          )}
          <DialogFooter>
            <Button
              type="submit"
              className={WRAPS}
              disabled={busy}
              data-testid="rv-prepay-link-send"
            >
              {t('pp_link_send')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={WRAPS}
              data-testid="rv-prepay-link-close"
              onClick={onClose}
            >
              {t('close')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export function PrepaymentSection({
  detail,
  frame,
  busy,
  onAmount,
  onSendLink,
  onCash,
  onCloseUnresolved,
  offersRecord = false,
}: {
  detail: RvDetailView
  frame: RvFrame
  busy: boolean
  /** Absent where the screen offers no change of the amount: the line is read-only. */
  onAmount: ((change: PrepaymentAmountChange) => void) | undefined
  /** "Send payment link" (#583); absent where the screen offers it not. */
  onSendLink?: ((send: PaymentLinkSend) => void) | undefined
  /** "Paid in cash" (#583); absent where the screen offers it not. */
  onCash?: ((payment: CashPayment) => void) | undefined
  /** "Close as unresolved" (#661); absent where the screen offers it not. */
  onCloseUnresolved?: ((close: UnresolvedClose) => void) | undefined
  /** Whether this person is offered "Record money…" on this sheet (`offersRecordMoney`). */
  offersRecord?: boolean
}) {
  const t = useTranslations('reservations')
  const money = useMoney()
  const prepayment = detail.prepayment
  const savedText = prepayment === null ? '' : minorToDecimal(prepayment.amountMinor)
  const [text, setText] = useState(savedText)
  const [problem, setProblem] = useState<string | null>(null)
  const [asking, setAsking] = useState<'link' | 'cash' | 'unresolved' | null>(null)
  useEffect(() => {
    setText(savedText)
    setProblem(null)
  }, [savedText])
  const offers = detail.prepaymentOffers
  const offersLink = offers.link && onSendLink !== undefined
  // The amount the money is wanted for: the booking's own, else what the link would ask.
  const cashMinor = prepayment?.amountMinor ?? offers.amountMinor
  const offersCash = offers.cash && onCash !== undefined && cashMinor !== null
  const offersClose = offers.closeUnresolved && onCloseUnresolved !== undefined
  const late = detail.prepaymentLate
  if (prepayment === null && !offersLink && late === null) return null

  const currency = prepayment?.currency ?? offers.currency
  const amount = prepayment === null ? '' : money(prepayment.amountMinor, prepayment.currency)
  // The amount changes while the request waits for its answer: Confirm asks for the capture. Only
  // where a payment of the guest's card stands behind it: a link not paid yet has none to change.
  const answered = detail.row.status !== 'requested'
  const open =
    prepayment !== null &&
    prepayment.withPayment &&
    !answered &&
    (prepayment.state === 'asked' || prepayment.state === 'held')
  const words =
    prepayment === null
      ? null
      : late === 'not_charged'
        ? 'pp_late_not_charged'
        : prepayment.state === 'unresolved'
          ? STATE_WORDS.unresolved
          : answered && prepayment.state === 'held'
            ? 'pp_held_answered'
            : prepayment.life === 'pending'
              ? 'pp_pending'
              : STATE_WORDS[prepayment.state]
  // The amount is the pay rule's; the link and "Paid in cash" are each their own (D212).
  const may = (frame.can.payRule || frame.device) && onAmount !== undefined
  const showLink = offersLink && (frame.can.link || frame.device)
  const showCash = offersCash && (frame.can.cash || frame.device)
  const party: PartyName = detail.row.name ?? t('no_name')
  const pending = offersLink || offersCash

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
      {/* The row's mark again, over the line that says what is true of the payment (#1290). */}
      {detail.row.look === undefined ? null : <LookMark />}
      {words === null ? null : (
        <p className="[overflow-wrap:anywhere]" data-testid="rv-prepay-state">
          {t(words, { amount })}
        </p>
      )}
      {late === 'charged_too' ? (
        <p className="[overflow-wrap:anywhere]" data-testid="rv-prepay-charged-too">
          {t('pp_charged_too')}
        </p>
      ) : null}
      {prepayment?.life === 'unknown' && late === null && offersRecord ? (
        <p className="[overflow-wrap:anywhere]" data-testid="rv-prepay-unknown-do">
          {t('pp_unknown_do')}
        </p>
      ) : null}
      {prepayment?.life === 'charged_late' && offersRecord ? (
        <p className="[overflow-wrap:anywhere]" data-testid="rv-prepay-charged-late-do">
          {t('pp_charged_late_do')}
        </p>
      ) : null}
      {showLink || showCash ? (
        <div className="flex min-w-0 flex-wrap gap-2">
          {showLink ? (
            <Button
              type="button"
              className={WRAPS}
              disabled={busy}
              data-testid="rv-prepay-link"
              onClick={() => setAsking('link')}
            >
              {t('pp_link')}
            </Button>
          ) : null}
          {showCash ? (
            <Button
              type="button"
              variant={showLink ? 'outline' : 'default'}
              className={WRAPS}
              disabled={busy}
              data-testid="rv-prepay-cash"
              onClick={() => setAsking('cash')}
            >
              {t('pp_cash_do')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {pending && !frame.can.link && !frame.can.cash && !frame.device ? (
        <p className="text-muted-foreground" data-testid="rv-prepay-pending-cant">
          {t('pp_cant_pending')}
        </p>
      ) : null}
      {asking === 'link' && onSendLink !== undefined ? (
        <PaymentLinkDialog
          detail={detail}
          busy={busy}
          onClose={() => setAsking(null)}
          onSendLink={onSendLink}
        />
      ) : null}
      {asking === 'cash' && onCash !== undefined && cashMinor !== null ? (
        <ConfirmDialog
          testId="rv-prepay-cash-dialog"
          title={t('pp_cash_t', { party, amount: money(cashMinor, currency) })}
          body={t('pp_cash_b')}
          doLabel={t('pp_cash_do')}
          keepLabel={t('pp_cash_keep')}
          busy={busy}
          onKeep={() => setAsking(null)}
          onDo={() =>
            onCash({
              reservationId: detail.row.id,
              party,
              amountMinor: cashMinor,
              currency,
              done: () => setAsking(null),
            })
          }
        />
      ) : null}
      {offersClose ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-prepay-unresolved"
          onClick={() => setAsking('unresolved')}
        >
          {t('pp_unres_do')}
        </Button>
      ) : null}
      {asking === 'unresolved' && onCloseUnresolved !== undefined ? (
        <ConfirmDialog
          testId="rv-prepay-unresolved-dialog"
          title={t('pp_unres_t', { party })}
          body={t('pp_unres_b', { amount })}
          doLabel={t('pp_unres_do')}
          keepLabel={t('pp_unres_keep')}
          busy={busy}
          onKeep={() => setAsking(null)}
          onDo={() =>
            onCloseUnresolved({
              reservationId: detail.row.id,
              party,
              done: () => setAsking(null),
            })
          }
        />
      ) : null}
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
              aria-describedby={[
                problem === null ? null : `rv-prepay-problem-${detail.row.id}`,
                `rv-prepay-amount-${detail.row.id}-description`,
              ]
                .filter((each) => each !== null)
                .join(' ')}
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
          <p id={`rv-prepay-amount-${detail.row.id}-description`} className="text-muted-foreground">
            {t('pp_amount_d', { held: money(prepayment.heldMinor, prepayment.currency) })}
          </p>
          {/* The shared error line (#450): it takes its room once the press that left the field is over. */}
          <FieldError id={`rv-prepay-problem-${detail.row.id}`}>{problem}</FieldError>
        </div>
      ) : null}
      {open &&
      onAmount !== undefined &&
      !may &&
      !(pending && !frame.can.link && !frame.can.cash && !frame.device) ? (
        <p className="text-muted-foreground" data-testid="rv-prepay-cant">
          {t('pp_cant')}
        </p>
      ) : null}
    </section>
  )
}
