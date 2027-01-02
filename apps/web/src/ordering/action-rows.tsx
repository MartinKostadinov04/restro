'use client'

import { venuePath } from '@restro/core'
// "Needs you" (plan §3, §4, §12 A): a list row per thing that needs a person, ordered by what costs
// most to leave, each with its icon, title, meta line and its answer under it. Only the top row's
// answer is filled; every other button is outline. A role that may not act is sent to the higher
// PIN on a shared device, and on a personal session sees no button at all, never a disabled one.
// Part 2's money rows slot in by `ROW_RANK` (#115) and share this row.
import {
  BanknoteIcon,
  BellRingIcon,
  CalendarClockIcon,
  CirclePauseIcon,
  HourglassIcon,
  MoonIcon,
  PackageXIcon,
  ReceiptTextIcon,
  RotateCcwIcon,
  SearchCheckIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
} from 'lucide-react'
import Link from 'next/link'
import { unstable_rethrow } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { type ReactNode, useState } from 'react'
import { Button } from '@/components/ui/button'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { WRAPS_WIDE } from '@/lib/wrapping'
import { recordReservationMoneyAction } from '@/server/reservations/actions'
import {
  answerRefundAction,
  answerRefundUndoAction,
  handleWaiterCallAction,
  noReceiptAction,
  noReceiptUndoAction,
  receiptBroughtAction,
  receiptUnbroughtAction,
  refundFailedSeenAction,
  refundFailedUnseenAction,
  resumeTableAction,
  stornoDoneAction,
  stornoUndoAction,
  undoWaiterCallAction,
} from '@/server/tonight/actions'
import { paymentEvidenceAction } from '@/server/tonight/payment-actions'
import type { PaymentDetailView } from '@/server/tonight/payment-view'
import type { TonightResult } from '@/server/tonight/tables'
import type { ActionRow, RowKind } from '@/server/tonight/view'

import { callKindsText } from '@/service/call-kinds'
import { useDateText } from '@/service/day-picker'
import { useMoney } from '@/service/money'
import { PinSheet } from '@/service/pin-sheet'
import { RecordMoneyDialog } from '@/service/reservation-money-dialog'
import { CLOSE_44 } from '@/service/tab-parts'
import { offered, pinFor } from '@/service/tonight-asks'
import { useWho } from '@/service/who'
import { MONEY_ICONS, type MoneyFrame, useMoneyRowParts } from './money-rows'
import { PaymentSheet } from './payment-sheet'
import { PrepayReceiptAnswer, usePrepayReceiptTitle } from './prepay-receipt-row'
import { useTonightRun, wroteSomething } from './run'
import { SentOrderAnswers } from './sent-order-answers'
import { useSongName } from './song-name'
import { useTableName } from './table-name'

const ICONS = {
  check: SearchCheckIcon,
  approval: HourglassIcon,
  paused: CirclePauseIcon,
  call: BellRingIcon,
  receipt: ReceiptTextIcon,
  storno: RotateCcwIcon,
  dispute: ShieldAlertIcon,
  refund_failed: TriangleAlertIcon,
  refund_unknown: SearchCheckIcon,
  night_end: MoonIcon,
  prepay_receipt: ReceiptTextIcon,
  money_answer: BanknoteIcon,
  prepay_warn: CalendarClockIcon,
  pay: MONEY_ICONS.pay.Icon,
  failed: MONEY_ICONS.failed.Icon,
  stuck: MONEY_ICONS.stuck.Icon,
  stopped: MONEY_ICONS.stopped.Icon,
} as const satisfies Record<RowKind, unknown>

/** The most items a row or notice lists before "+k more" (plan §12 A). */
const MAX_LISTED = 8

/** "N min ago", or "just now" under a minute. */
export function useAgo(now: string) {
  const t = useTranslations('tonight')
  return (at: string) => {
    const minutes = Math.floor((new Date(now).getTime() - new Date(at).getTime()) / 60_000)
    return minutes < 1 ? t('now0') : t('ago', { m: minutes })
  }
}

/** What a row of "Needs you" needs of the screen: the same on the end-of-night page (#86). */
export type ActionRowView = MoneyFrame

/**
 * The words of a refund that did not go through, for the row and its announcement: a card's whole
 * refund owed no storno and is made by hand (D202, #1068); money that went back once with two stornos
 * recorded, and one whose storno was made, ask for the accountant; the rest say only that it wasn't
 * made (#1290).
 */
export function refundFailedTitle(
  refund: NonNullable<ActionRow['refundFailed']>,
  view: Pick<MoneyFrame, 'currency' | 'source'>,
  t: (key: string, values: Record<string, string>) => string,
  money: (minor: number, currency: string) => string,
): string {
  if (refund.twoStornosMinor !== null) {
    return t('rf_two_t', {
      amt: money(refund.twoStornosMinor, view.currency),
      source: view.source,
    })
  }
  const key = refund.wholeCard ? 'rf_card_t' : refund.stornoMade ? 'rf_fail_t' : 'rf_none_t'
  return t(key, {
    amt: money(refund.amountMinor, view.currency),
    provider: refund.provider ?? t('pb_provider_none', {}),
  })
}

/** One row of "Needs you". `primary` is true only for the first. */
export function ActionRowItem({
  row,
  view,
  primary,
  ago,
}: {
  row: ActionRow
  view: ActionRowView
  primary: boolean
  ago: string
}) {
  const t = useTranslations('tonight')
  const tr = useTranslations('reservations')
  const money = useMoney()
  const dateText = useDateText()
  const { run, busy } = useTonightRun()
  const tableName = useTableName()
  const songName = useSongName()
  const who = useWho()
  const [evidence, setEvidence] = useState(false)
  const [answering, setAnswering] = useState(false)
  const [askingPin, setAskingPin] = useState(false)
  const [loadedEvidence, setLoadedEvidence] = useState<PaymentDetailView | null>(null)
  const name = tableName(row.table, row.numbered)
  const provider = view.provider ?? t('pb_provider_none')
  const Icon = ICONS[row.kind]
  const moneyParts = useMoneyRowParts(row, view, name)
  const prepayReceiptTitle = usePrepayReceiptTitle()
  const variant = primary ? 'default' : 'outline'
  const button = WRAPS_WIDE
  /** Whose refund a row is about: the table or the booking, the payment and its night (#1290). */
  const refundPlace = (refund: {
    readonly booking: string | null
    readonly paymentNumber: string
    readonly serviceDate: string
  }) => (
    <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
      {[
        refund.booking === null ? name : t('st_bk', { party: refund.booking }),
        t('py_number', { ref: refund.paymentNumber }),
        dateText(refund.serviceDate),
      ].join(' · ')}
    </p>
  )

  let title: string
  let body: ReactNode = null
  let answer: ReactNode = null

  if (moneyParts !== null) {
    title = moneyParts.title
    body = moneyParts.body
    answer = moneyParts.answer
  } else if (row.kind === 'call') {
    title = t('c_t', { table: name, kinds: callKindsText(t, row.callKinds ?? ['waiter']) })
    // "Handled": no PIN even on a shared device; the Log names the device's account (Martin 10-26).
    if (view.can.answerCall) {
      answer = (
        <Button
          type="button"
          variant={variant}
          className={button}
          disabled={busy}
          onClick={() =>
            run({
              id: `call:${row.id}`,
              act: () =>
                handleWaiterCallAction({ venueId: view.venueId, waiterCallId: row.waiterCallId }),
              done: t('c_toast', { table: name }),
              undo: (_, undo) =>
                undoWaiterCallAction({
                  venueId: view.venueId,
                  waiterCallId: row.waiterCallId,
                  undo,
                }),
              undoWhen: wroteSomething,
            })
          }
        >
          {t('c_ok')}
        </Button>
      )
    }
  } else if (row.kind === 'receipt' && row.receipt !== undefined) {
    const { receipt } = row
    // One payment can cover several tables of a linked group (#545): the paying table's waiter
    // brings the receipt; every other table covered is told it is paid, and where the receipt goes.
    const forPayer = receipt.payer.tableId === row.tableId
    const payerName = tableName(receipt.payer.table, receipt.payer.numbered)
    title = forPayer ? t('r_t') : t('r_t_other')
    body = (
      <div className="space-y-0.5 text-sm text-muted-foreground">
        <p className="[overflow-wrap:anywhere]">
          {!forPayer
            ? t('r_d_other', { table: name, payer: payerName, ref: receipt.paymentNumber })
            : receipt.alsoPaid.length === 0
              ? t('r_d', {
                  table: name,
                  ref: receipt.paymentNumber,
                  amt: money(receipt.amountMinor, view.currency),
                })
              : t('r_d_also', {
                  table: name,
                  ref: receipt.paymentNumber,
                  amt: money(receipt.amountMinor, view.currency),
                  others: receipt.alsoPaid
                    .map((other) => tableName(other.table, other.numbered))
                    .join(', '),
                })}
        </p>
        {forPayer && receipt.receiptNumber !== null ? (
          <p className="[overflow-wrap:anywhere]">{t('r_rcpt', { rcpt: receipt.receiptNumber })}</p>
        ) : null}
      </div>
    )
    // "Brought": one tap, no PIN even on a shared device; the Log names the device's account
    // (D122 §7, Martin 10-26). The Undo toast is offered only when this tap changed something: a
    // repeat finds it marked already and must not undo someone else's mark.
    if (view.can.receipt && forPayer) {
      answer = (
        <Button
          type="button"
          variant={variant}
          className={button}
          disabled={busy}
          onClick={() =>
            run({
              id: `receipt:${receipt.paymentId}`,
              act: () =>
                receiptBroughtAction({ venueId: view.venueId, paymentId: receipt.paymentId }),
              done: t('r_toast', { table: name }),
              undo: (_, undo) =>
                receiptUnbroughtAction({
                  venueId: view.venueId,
                  paymentId: receipt.paymentId,
                  undo,
                }),
              undoWhen: (done) => done.details.changed === true && wroteSomething(done),
            })
          }
        >
          {t('r_ok')}
        </Button>
      )
    }
  } else if (row.kind === 'storno' && row.storno !== undefined) {
    const { storno } = row
    // What the storno at the till asks for (decision log 5.6). A number the POS gave none of is a dash.
    const dash = '–'
    // A booking's prepayment has no table and no receipt of a bill (#584): its words name the booking.
    // A song payment's refund has no storno at all (#869).
    const stornoText = (amountMinor: number) =>
      storno.booking === null
        ? t('st_d', {
            amt: money(amountMinor, view.currency),
            table: name,
            date: dateText(storno.serviceDate),
            rcpt: storno.receiptNumber ?? dash,
            rcptTime: storno.receiptTime ?? dash,
            fm: storno.fiscalMemoryNumber ?? dash,
          })
        : t('st_d_bk', {
            amt: money(amountMinor, view.currency),
            party: storno.booking,
            date: dateText(storno.serviceDate),
          })
    // Nobody knows whether a receipt was printed (#1290): a storno only if one was, and the person
    // who looked may say that none was.
    title = t(storno.receiptUnknown ? 'nr_t' : 'st_t', { source: view.source })
    // A group payment's line is one storno for all its cards (#1068): each card and what it gets
    // back, a card whose refund did not go through kept in the list.
    const cards = storno.cards ?? []
    body = (
      <>
        <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {stornoText(storno.amountMinor)}
        </p>
        {cards.length > 0 ? (
          <ul className="text-sm text-muted-foreground" data-slot="storno.cards">
            {cards.map((card) => (
              <li key={card.card}>
                {t(card.failed ? 'st_card_failed' : 'st_card', {
                  n: card.card,
                  amt: money(card.amountMinor, view.currency),
                })}
                {card.unknown ? ` · ${t('ru_short')}` : ''}
              </li>
            ))}
          </ul>
        ) : null}
      </>
    )
    // "Storno done": a PIN on the shared tablet (its sheet says what is recorded), one tap on the
    // own session of somebody whose role includes it; nothing on anybody else's phone. The Undo gets the
    // same PIN, so the same person takes it back.
    if (offered(view, 'storno')) {
      answer = (
        <Button
          type="button"
          variant={variant}
          className={button}
          disabled={busy}
          onClick={() =>
            run({
              id: `storno:${storno.refundId}`,
              ...(view.device
                ? {
                    pin: {
                      level: pinFor('storno'),
                      title: t('st_ok'),
                      // Whoever confirms is told the true amount, tip included, which the
                      // row itself leaves out for a reader who sees no tips (Martin 10-29).
                      body: `${stornoText(storno.chargeMinor)} ${t('st_b', { source: view.source })}`,
                      // The money the storno names is confirmed on the sheet, remembered or not.
                      confirm: true,
                    },
                  }
                : {}),
              act: (pin) =>
                stornoDoneAction({ venueId: view.venueId, refundId: storno.refundId, pin }),
              done: t('st_toast'),
              undo: (_, undo, pin) =>
                stornoUndoAction({ venueId: view.venueId, refundId: storno.refundId, undo, pin }),
              // Only a write that logged an entry has a token to undo with.
              undoWhen: wroteSomething,
            })
          }
        >
          {t('st_ok')}
        </Button>
      )
    }
    // The other answer, only while nobody knows (#1290): none was printed, so no storno is owed.
    // Should a receipt turn up, the storno is asked for again.
    if (storno.receiptUnknown && offered(view, 'answerMoney')) {
      answer = (
        <>
          {answer}
          <Button
            type="button"
            variant="outline"
            className={button}
            disabled={busy}
            onClick={() =>
              run({
                id: `no_receipt:${storno.refundId}`,
                ...(view.device
                  ? {
                      pin: {
                        level: pinFor('answerMoney'),
                        title: t('nr_ok'),
                        body: `${stornoText(storno.chargeMinor)} ${t('nr_t', { source: view.source })}`,
                        confirm: true,
                      },
                    }
                  : {}),
                act: (pin) =>
                  noReceiptAction({ venueId: view.venueId, refundId: storno.refundId, pin }),
                done: t('lg_nr'),
                undo: (_, undo, pin) =>
                  noReceiptUndoAction({
                    venueId: view.venueId,
                    refundId: storno.refundId,
                    undo,
                    pin,
                  }),
                undoWhen: wroteSomething,
              })
            }
          >
            {t('nr_ok')}
          </Button>
        </>
      )
    }
  } else if (row.kind === 'refund_unknown' && row.refundUnknown !== undefined) {
    // Nobody knows whether this refund went through (#1290, D214): a person looks at the provider
    // and records what they saw. Two answers at equal weight, and nothing here sends it again.
    const asked = row.refundUnknown
    const unknownText = (amountMinor: number) =>
      t('ru_t', {
        amt: money(amountMinor, view.currency),
        provider: asked.provider ?? t('pb_provider_none'),
      })
    title = unknownText(asked.amountMinor)
    body = refundPlace(asked)
    if (offered(view, 'answerMoney')) {
      const answers = [
        { value: 'refunded', label: t('ru_yes'), said: 'lg_ref_said_yes' },
        { value: 'not_refunded', label: t('ru_no'), said: 'lg_ref_said_no' },
      ] as const
      answer = answers.map(({ value, label, said }) => (
        <Button
          key={value}
          type="button"
          variant="outline"
          className={button}
          disabled={busy}
          onClick={() =>
            run({
              id: `refund_unknown:${asked.refundId}`,
              ...(view.device
                ? {
                    // The sheet states the money and what to check, so it opens even when the
                    // device remembers the person.
                    pin: {
                      level: pinFor('answerMoney'),
                      title: label,
                      body: unknownText(asked.chargeMinor),
                      confirm: true,
                    },
                  }
                : {}),
              act: (pin) =>
                answerRefundAction({
                  venueId: view.venueId,
                  refundId: asked.refundId,
                  answer: value,
                  pin,
                }),
              done: t(said, { amt: money(asked.amountMinor, view.currency) }),
              undo: (_, undo, pin) =>
                answerRefundUndoAction({
                  venueId: view.venueId,
                  refundId: asked.refundId,
                  undo,
                  pin,
                }),
              undoWhen: wroteSomething,
            })
          }
        >
          {label}
        </Button>
      ))
    }
  } else if (row.kind === 'money_answer' && row.moneyAnswer !== undefined) {
    const owed = row.moneyAnswer
    const party = owed.party ?? tr('no_name')
    title = owed.deleted ? t('ma_t_deleted') : t('ma_t')
    body = (
      <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {t('ma_d', {
          amt: money(owed.amountMinor, owed.currency),
          party,
          date: dateText(owed.serviceDate),
        })}
      </p>
    )
    // The row is read only by whoever may record a booking's money, and by a shared device, where
    // a PIN names the person (D141). The dialog asks only what became of the money.
    answer = (
      <>
        <Button
          type="button"
          variant={variant}
          className={button}
          disabled={busy}
          data-testid="money-answer-open"
          onClick={() => setAnswering(true)}
        >
          {tr('mn_record')}
        </Button>
        {answering ? (
          <RecordMoneyDialog
            reservationId={owed.reservationId}
            party={party}
            money={{
              amountMinor: owed.amountMinor,
              currency: owed.currency,
              method: owed.method,
              returned: 'none',
              refundedMinor: 0,
              refundHeldMinor: 0,
              refundNotKnownMinor: 0,
              taking: false,
              dispute: null,
            }}
            answerOnly
            busy={busy}
            onRecord={(change) => {
              // The dialog closes on Record: the runner's PIN sheet and toast take it from there,
              // and the row leaves once the answer is written.
              setAnswering(false)
              run({
                id: `money_answer:${owed.reservationId}`,
                ...(view.device
                  ? {
                      pin: {
                        level: pinFor('recordMoney'),
                        title: tr('mn_pin', { party }),
                        body: tr('bk_pin_b'),
                      },
                    }
                  : {}),
                act: (pin) =>
                  recordReservationMoneyAction({
                    venueId: view.venueId,
                    reservationId: owed.reservationId,
                    returned: change.returned,
                    ...(pin === undefined ? {} : { pin }),
                  }),
                done: tr('mn_done'),
              })
            }}
            onClose={() => setAnswering(false)}
          />
        ) : null}
      </>
    )
  } else if (row.kind === 'dispute' && row.dispute !== undefined) {
    const { dispute } = row
    title = t('d_t')
    // A booking's prepayment has no table and no bill to give evidence of (#656): its words name the
    // booking, and the venue answers it in the provider's dashboard.
    // A song payment's has neither (#796): its words name the song request.
    const disputeSong = dispute.song ?? null
    const disputeText =
      disputeSong !== null
        ? t('d_d_sq', {
            amt: money(dispute.amountMinor ?? 0, view.currency),
            song: songName(disputeSong, dispute.paymentNumber),
            date: dateText(dispute.serviceDate),
          })
        : dispute.booking === null
          ? t('d_d', {
              amt: money(dispute.amountMinor ?? 0, view.currency),
              table: name,
              date: dateText(dispute.serviceDate),
            })
          : t('d_d_bk', {
              amt: money(dispute.amountMinor ?? 0, view.currency),
              party: dispute.booking,
              date: dateText(dispute.serviceDate),
            })
    body = (
      <div className="space-y-0.5 text-sm text-muted-foreground">
        <p className="[overflow-wrap:anywhere]">{disputeText}</p>
        {dispute.due === null ? null : (
          <p className="font-medium text-foreground [overflow-wrap:anywhere]">
            {t('d_due', { provider, date: dateText(dispute.due.date) })}
          </p>
        )}
      </div>
    )
    // The evidence is on the payment's page: on the shared tablet, whose own account holds no such
    // right, the PIN of somebody whose role includes it opens it (RR-58). The row leaves by itself
    // when the provider says won or lost. A prepayment's has no evidence page: no button.
    if (dispute.booking === null && disputeSong === null && offered(view, 'evidence')) {
      answer = (
        <>
          <Button
            type="button"
            variant={variant}
            className={button}
            onClick={() => (view.can.evidence ? setEvidence(true) : setAskingPin(true))}
          >
            {t('d_ok')}
          </Button>
          {askingPin ? (
            <PinSheet
              title={t('d_ok')}
              body={disputeText}
              level={pinFor('evidence')}
              onLeave={() => setAskingPin(false)}
              onSubmit={async (pin) => {
                const read = await paymentEvidenceAction({
                  venueId: view.venueId,
                  paymentId: dispute.paymentId,
                  pin,
                }).catch((error: unknown): TonightResult => {
                  unstable_rethrow(error)
                  return { ok: false, error: 'failed' }
                })
                if (!read.ok) return read
                setAskingPin(false)
                if ('detail' in read) {
                  setLoadedEvidence(read.detail)
                  setEvidence(true)
                }
                return { ok: true, details: {} }
              }}
            />
          ) : null}
        </>
      )
    }
  } else if (row.kind === 'refund_failed' && row.refundFailed !== undefined) {
    // A refund that did not go through and still asks for a person. "Got it" clears the row early
    // (#234; it leaves by itself after three days): a PIN on the shared tablet, one tap on the own
    // session of somebody whose role includes it; the Undo gets the same PIN. The PIN sheet's body is the title's words.
    const { refundFailed } = row
    title = refundFailedTitle(refundFailed, view, t, money)
    // A person looked and recorded that it wasn't refunded (#1290): who and when, under the payment.
    // Where nobody did, the same place says that the guest still has to get the money (#1412).
    const recorded =
      refundFailed.recorded === null
        ? refundFailed.stillOwed && !refundFailed.wholeCard
          ? t('rf_owed')
          : null
        : t('ru_said_no', {
            who: who(refundFailed.recorded.by),
            time: refundFailed.recorded.time,
          })
    body = (
      <>
        {refundPlace(refundFailed)}
        {recorded === null ? null : (
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{recorded}</p>
        )}
      </>
    )
    if (offered(view, 'storno')) {
      answer = (
        <Button
          type="button"
          variant="outline"
          className={button}
          disabled={busy}
          onClick={() =>
            run({
              id: `refund_failed:${refundFailed.refundId}`,
              ...(view.device
                ? {
                    // A refund that failed at the provider: the sheet states the money and the
                    // follow-up, so it opens even when the device remembers the person.
                    pin: {
                      level: pinFor('storno'),
                      title: t('rf_ok'),
                      body: recorded === null ? title : `${title} ${recorded}`,
                      confirm: true,
                    },
                  }
                : {}),
              act: (pin) =>
                refundFailedSeenAction({
                  venueId: view.venueId,
                  refundId: refundFailed.refundId,
                  pin,
                }),
              done: t('rf_toast'),
              undo: (_, undo, pin) =>
                refundFailedUnseenAction({
                  venueId: view.venueId,
                  refundId: refundFailed.refundId,
                  undo,
                  pin,
                }),
              // Only a write that logged an entry has a token to undo with.
              undoWhen: wroteSomething,
            })
          }
        >
          {t('rf_ok')}
        </Button>
      )
    }
  } else if (row.kind === 'paused') {
    title = t('g_t', { table: name })
    // The cap names the refused order's total and the limit (S10); any other trip says the rule.
    body = (
      <p className="text-sm text-muted-foreground">
        {row.cap === undefined
          ? t('g_d')
          : t('g_d_cap', {
              amt: money(row.cap.totalMinor, view.currency),
              cap: money(row.cap.capMinor, view.currency),
            })}
      </p>
    )
    // Resuming names a person: their own PIN on a shared device.
    if (offered(view, 'resume')) {
      answer = (
        <Button
          type="button"
          variant={variant}
          className={button}
          disabled={busy}
          onClick={() =>
            run({
              id: `resume:${row.tableId}`,
              ...(view.device
                ? {
                    pin: {
                      level: pinFor('resume'),
                      title: t('g_ok'),
                      body: t('g_b', { table: name }),
                    },
                  }
                : {}),
              act: (pin) => resumeTableAction({ venueId: view.venueId, tableId: row.tableId, pin }),
              done: t('g_toast', { table: name }),
            })
          }
        >
          {t('g_ok')}
        </Button>
      )
    }
  } else if (row.kind === 'night_end') {
    // The closing hour's warning (#332): the bills the night's end found still open. Staff close
    // them at the POS; Restro never touches a bill or a payment here, so the row has no answer.
    title = t('ne_bills', { n: row.nightEnd?.openBills ?? 0 })
    body = (
      <p className="text-sm text-muted-foreground">
        {t('nb_d', { time: row.nightEnd?.at ?? '', source: view.source })}
      </p>
    )
  } else if (row.kind === 'prepay_receipt' && row.prepayReceipt !== undefined) {
    // A prepayment's receipt the POS did not issue (#585): the till issues it, staff type its
    // number. Whoever may answer Needs you types it; nobody else gets a field.
    title = prepayReceiptTitle(row.prepayReceipt, view.source)
    if (view.can.receiptNumber) {
      answer = (
        <PrepayReceiptAnswer venueId={view.venueId} todo={row.prepayReceipt} primary={primary} />
      )
    }
  } else if (row.kind === 'prepay_warn') {
    // A booking whose card hold ends within 48 hours with no answer yet (#583): the club confirms
    // it (Confirm takes the money) or lets it go. The answer is on the reservation, so the row
    // opens its night's reservations and writes nothing itself. The title says when the hold
    // ends: the provider's own deadline in the venue's zone, never a fixed "48 hours".
    const warning = row.prepayWarn
    const name = warning?.name ?? t('pw_no_name')
    const ends = warning?.endsAt ?? null
    title =
      ends === null
        ? t('a_prepay_warn_soon', { name })
        : t('a_prepay_warn', { name, date: dateText(ends.date), time: ends.time })
    body =
      warning === undefined ? null : (
        <p className="text-sm text-muted-foreground">{dateText(warning.serviceDate)}</p>
      )
    if (warning !== undefined) {
      answer = (
        <Button asChild variant={variant} className={button}>
          <Link href={venuePath(view.venueId, 'reservations', { day: warning.serviceDate })}>
            {t('pw_open')}
          </Link>
        </Button>
      )
    }
  } else if (row.kind === 'approval') {
    // Approval lives in the POS (D116): the row is read-only, no Approve or Decline (plan §10 Q4).
    title = t('a_t')
    body = <p className="text-sm text-muted-foreground">{t('a_d', { source: view.source })}</p>
  } else {
    const check = row.check
    title = t('s_t')
    body = (
      <div className="space-y-1 text-sm">
        {check === undefined ? null : (
          <>
            <p className="text-muted-foreground">
              {check.sentAt === null
                ? t('s_ref', { ref: check.reference })
                : t('s_meta', { ref: check.reference, time: check.sentAt })}
            </p>
            <ul className="list-disc space-y-0.5 pl-5 text-foreground">
              {check.items.map((item, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the items of a fixed list
                <li key={index} className="[overflow-wrap:anywhere]">
                  {item.qty} × {item.name}
                  {item.options.length === 0 ? '' : ` (${item.options.join(', ')})`}
                </li>
              ))}
            </ul>
            {check.billBeforeMinor === null ? null : (
              <p className="text-muted-foreground">
                {t('s_before', { amt: money(check.billBeforeMinor, view.currency) })}
              </p>
            )}
          </>
        )}
        {check?.landedAt == null ? null : (
          <p className="text-muted-foreground" data-testid="landed-late">
            {t('so_found', { time: check.landedAt })}
          </p>
        )}
        <p className="font-medium">{t('s_q')}</p>
      </div>
    )
    // Two answers at equal weight, both outline: neither is a default (plan §4, Q9). A shared
    // device asks the person's own PIN, which is also the confirmation of what it will record.
    if (check !== undefined && offered(view, 'orderFound')) {
      answer = <SentOrderAnswers frame={view} sentOrderId={check.sentOrderId} table={name} />
    }
  }

  return (
    <li
      className="rounded-lg border bg-card p-4 text-card-foreground"
      data-testid="action-row"
      data-kind={row.kind}
    >
      <div className="flex items-start gap-3">
        <span
          className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md ${
            row.kind === 'pay' ? 'bg-destructive/10 text-destructive' : 'bg-info/10 text-info'
          }`}
        >
          <Icon aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <h3 className="text-base font-semibold [overflow-wrap:anywhere]">{title}</h3>
            <span className="text-sm text-muted-foreground">{ago}</span>
          </div>
          {body}
          {answer === null ? null : <div className="flex flex-wrap gap-2 pt-1">{answer}</div>}
        </div>
      </div>
      {evidence && row.dispute !== undefined ? (
        <PaymentSheet
          frame={view}
          paymentId={row.dispute.paymentId}
          {...(loadedEvidence === null ? {} : { loaded: loadedEvidence })}
          onClose={() => {
            setEvidence(false)
            setLoadedEvidence(null)
          }}
        />
      ) : null}
    </li>
  )
}

/** The out-of-stock notice (plan §12 A): one row, no answer, not counted, no sound. */
export function OutOfStockNotice({ names, source }: { names: readonly string[]; source: string }) {
  const t = useTranslations('tonight')
  const [all, setAll] = useState(false)
  const isMobile = useIsMobile()
  const shown = names.slice(0, MAX_LISTED)
  const more = names.length - shown.length
  const list = shown.join(', ')
  return (
    <li className="rounded-lg border bg-card p-4 text-card-foreground" data-testid="stock-notice">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
          <PackageXIcon aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-base font-semibold [overflow-wrap:anywhere]">
            {t('oos_t', { source })}
          </h3>
          <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {t('oos_d', { items: list })}
          </p>
          {more > 0 ? (
            <Button
              type="button"
              variant="link"
              className="h-11 px-0"
              data-testid="stock-more"
              onClick={() => setAll(true)}
            >
              {t('oos_more', { k: more })}
            </Button>
          ) : null}
        </div>
      </div>
      {/* Everything about the notice: a side sheet, a bottom drawer on a phone (Patterns). */}
      {isMobile ? (
        <Drawer open={all} onOpenChange={setAll}>
          <DrawerContent data-testid="stock-sheet">
            <DrawerHeader>
              <DrawerTitle>{t('oos_t', { source })}</DrawerTitle>
              <DrawerDescription>{t('oos_d', { items: names.join(', ') })}</DrawerDescription>
            </DrawerHeader>
            <DrawerFooter>
              <Button type="button" variant="ghost" className="h-12" onClick={() => setAll(false)}>
                {t('close')}
              </Button>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      ) : (
        <Sheet open={all} onOpenChange={setAll}>
          <SheetContent data-testid="stock-sheet" className={CLOSE_44}>
            <SheetHeader className="pr-14">
              <SheetTitle>{t('oos_t', { source })}</SheetTitle>
              <SheetDescription>{t('oos_d', { items: names.join(', ') })}</SheetDescription>
            </SheetHeader>
          </SheetContent>
        </Sheet>
      )}
    </li>
  )
}
