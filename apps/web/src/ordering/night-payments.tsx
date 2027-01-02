'use client'

// The payment parts of the end of the night (#115; plan `2026-10-27-tonight-end-of-night-plan.md` §3
// and the paying plan): the money rows of "To fix", section 3 (payments), 4 (money alerts and their
// answers), 5 (refunds and stornos), 6 (disputes) and the money totals. Each is a node
// `night-slots-part2.tsx` hands the page, drawn inside its run provider so the answers on the rows
// are the same as on Tonight (money-rows.tsx). Staff see section 3 without tips; sections 4–6 and
// the totals are for managers and owners only.
import { venuePath } from '@restro/core'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { WRAPS } from '@/lib/wrapping'
import type { Frame, NightView } from '@/server/tonight/night-view'
import { nightPaymentsAction } from '@/server/tonight/payment-actions'
import type {
  MoneyAlertView,
  MoneySectionsView,
  PaymentRowView,
  PaymentsView,
} from '@/server/tonight/payment-view'
import { useDateText } from '@/service/day-picker'
import { partTexts } from '@/service/log-sentence'
import { useMoney } from '@/service/money'
import { LookMark } from '@/service/payment-look'
import {
  PAYMENT_ANSWER_WORDS,
  paymentStateKey,
  paymentStateWords,
  reconnectHelps,
  releaseReasonWord,
} from '@/service/payment-state-words'
import { readAttempt } from '@/service/read-attempt'
import { refundStateText } from '@/service/refund-state'
import { FailedBlock } from '@/service/tab-parts'
import { useWho } from '@/service/who'
import { ActionRowItem } from './action-rows'
import { variantTitleKey } from './money-rows'
import { PAGE } from './pages'
import { PaymentSheet } from './payment-sheet'
import { useSongName } from './song-name'
import { useTableName } from './table-name'

function clockAt(iso: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  }).format(new Date(iso))
}

/**
 * The segments of a `a · b · c` template whose values are all there: "{table} · paid at {payTable} ·
 * {bar} · receipt {rcpt}" for a payment with no bar and no receipt number yet reads
 * "Table 7 · paid at Pay 1".
 */
export function joinedMeta(raw: string, values: Readonly<Record<string, string | null>>): string {
  return raw
    .split(' · ')
    .flatMap((segment) => {
      const names = [...segment.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? '')
      if (names.some((name) => (values[name] ?? '') === '')) return []
      return [segment.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')]
    })
    .join(' · ')
}

/** The rows of "To fix" that come from payments: the money rows, and two plain lines. */
export function NightPayFixRows({
  payments,
  frame,
  today,
}: {
  payments: PaymentsView
  frame: Frame
  /** The night is still running: a row shows no clock time, as the sent orders' rows. */
  today: boolean
}) {
  const t = useTranslations('tonight')
  const tableName = useTableName()
  const songName = useSongName()
  const dateText = useDateText()
  const money = useMoney()
  // Not known if charged (D213): a table's payment in the frame of the other lines, a song request's
  // by its song, since it has no table. A group payment is one line, with how many of its cards.
  // A payment not charged that still marks its table says what its mark says (#1290).
  const unknownLine = (entry: NonNullable<PaymentsView['unknown']>[number]) => {
    const what = [
      ...(entry.locked !== undefined
        ? [t(`nt_fix_${entry.locked}`, { source: frame.source })]
        : [
            entry.cards === null
              ? t('ps_outcome_unknown')
              : t('nt_fix_unk_n', { n: entry.cards.unknown, total: entry.cards.total }),
            t('nt_fix_unk'),
          ]),
      t('py_number', { ref: entry.paymentNumber }),
    ].join(' · ')
    return entry.song === null
      ? t('nt_fix_pay', { table: tableName(entry.table, entry.numbered), what })
      : `${t('sq_bk', { song: songName(entry.song, entry.paymentNumber) })} · ${what}`
  }
  return (
    <>
      {payments.fix.map((row) => (
        <ActionRowItem
          key={row.id}
          row={row}
          view={frame}
          primary={false}
          ago={today ? '' : clockAt(row.at, frame.timezone)}
        />
      ))}
      {payments.noReceipt.map((entry) => (
        <li
          key={entry.paymentId}
          className="rounded-lg border bg-card p-4 text-sm"
          data-testid="night-fix-norcpt"
        >
          {t('nt_fix_pay', {
            table: tableName(entry.table, entry.numbered),
            // The payment number joins the line so it reads as the same payment as its "receipt not
            // brought" line, in words that already exist.
            what: `${t('nt_fix_norcpt')} · ${t('py_number', { ref: entry.paymentNumber })}`,
          })}
        </li>
      ))}
      {(payments.unknown ?? []).map((entry) => (
        <li
          key={entry.paymentId}
          className="space-y-1 rounded-lg border bg-card p-4 text-sm"
          data-testid="night-fix-unknown"
        >
          <p className="[overflow-wrap:anywhere]">{unknownLine(entry)}</p>
          {entry.earlier === null ? null : (
            <p className="text-muted-foreground">
              {t('m_earlier', { date: dateText(entry.earlier) })}
            </p>
          )}
        </li>
      ))}
      {payments.notBrought.map((entry) => (
        <li
          key={entry.paymentId}
          className="rounded-lg border bg-card p-4 text-sm"
          data-testid="night-fix-notbrought"
        >
          {t('nt_fix_pay', {
            table: tableName(entry.table, entry.numbered),
            what: t('nt_fix_notbrought', { n: entry.paymentNumber }),
          })}
        </li>
      ))}
      {(payments.cardRefunds ?? []).map((entry) => (
        <li
          key={entry.refundId}
          className="space-y-1 rounded-lg border bg-card p-4 text-sm"
          data-testid="night-fix-card-refund"
        >
          <p className="[overflow-wrap:anywhere]">
            {t('nt_fix_pay', {
              table: tableName(entry.table, entry.numbered),
              what: t('nt_fix_card_refund', {
                amount: money(entry.amountMinor, entry.currency),
                provider: entry.provider ?? t('pb_provider_none'),
              }),
            })}
          </p>
          <p className="text-muted-foreground">{t('py_number', { ref: entry.paymentNumber })}</p>
        </li>
      ))}
      {payments.stornoFix.map((entry) => (
        <li
          key={entry.refundId}
          className="rounded-lg border bg-card p-4 text-sm"
          data-testid="night-fix-storno"
        >
          {t('nt_fix_pay', {
            // A booking's prepayment has no table (#584): the line names the booking.
            table:
              entry.booking === null
                ? tableName(entry.table, entry.numbered)
                : t('st_bk', { party: entry.booking }),
            what: `${t(entry.receiptUnknown === true ? 'nt_fix_storno_if' : 'nt_fix_storno')} · ${t('py_number', { ref: entry.paymentNumber })}`,
          })}
        </li>
      ))}
      {payments.paying === null ? null : (
        <li
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4 text-sm"
          data-testid="night-fix-paying"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">{t('nt_fix_paused')}</span>
          {reconnectHelps(payments.paying) && frame.canConnect ? (
            <Button asChild variant="outline" className={WRAPS}>
              <Link href={venuePath(frame.venueId, 'ordering-settings', { section: 'paying' })}>
                {t('pb_reconnect')}
              </Link>
            </Button>
          ) : null}
        </li>
      )}
    </>
  )
}

function PaymentLine({
  row,
  source,
  onOpen,
}: {
  row: PaymentRowView
  /** The till's name, as every sentence names it. */
  source: string
  /** Left out for somebody who may not open a payment: the line is then plain text. */
  onOpen?: ((id: string) => void) | undefined
}) {
  const t = useTranslations('tonight')
  const say = (key: string, values?: Record<string, string | number>) => t(key, values)
  const who = useWho()
  const money = useMoney()
  const tableName = useTableName()
  const name = tableName(row.table, row.numbered)
  const stateKey = paymentStateKey(row)
  const reason = releaseReasonWord(say, row, source)
  const state = stateKey === undefined ? '' : t(stateKey)
  const head =
    row.amountMinor === null || stateKey === undefined
      ? t('lg_pay_plain', { table: name })
      : t('lg_pay_state', {
          table: name,
          amount: money(row.amountMinor, row.currency),
          state: reason === null || row.state !== 'released' ? state : `${state} (${reason})`,
        })
  const meta = joinedMeta(t.raw('nt_pay_meta'), {
    table: name,
    payTable: row.payTable,
    bar: row.bar,
    rcpt: row.receiptNumber,
  })
  const tip =
    row.tipMinor === null || row.tipMinor === 0
      ? null
      : t('nt_pay_tip', { tip: money(row.tipMinor, row.currency) })
  // Each guest's part of a group payment that stopped, as the Log says it (#1290).
  const parts = (row.parts ?? []).flatMap((part) =>
    partTexts(
      part,
      { say, source, who, paymentStates: paymentStateWords(say) },
      money(part.amountMinor, row.currency),
    ),
  )
  const Line = onOpen === undefined ? 'div' : 'button'
  const box = 'flex min-h-14 w-full flex-col items-start gap-0.5 p-3 text-left text-sm'
  return (
    <li>
      <Line
        data-testid="night-pay-row"
        data-state={row.state}
        {...(onOpen === undefined
          ? { className: box }
          : {
              type: 'button' as const,
              onClick: () => onOpen(row.id),
              className: `${box} hover:bg-muted/50`,
            })}
      >
        <span className="[overflow-wrap:anywhere]">{head}</span>
        {parts.length === 0 ? null : (
          <span
            className="text-muted-foreground [overflow-wrap:anywhere]"
            data-testid="night-pay-parts"
          >
            {parts.map((text, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: two cards may read the same
              <span key={index} className="block">
                {text}
              </span>
            ))}
          </span>
        )}
        <span className="text-muted-foreground [overflow-wrap:anywhere]">
          {tip === null ? meta : `${meta} · ${tip}`}
        </span>
      </Line>
    </li>
  )
}

/** Section 3: the night's payments, the ones that did not end charged first. */
export function NightPaymentsList({ initial, frame }: { initial: PaymentsView; frame: Frame }) {
  const t = useTranslations('tonight')
  const songName = useSongName()
  const [open, setOpen] = useState<string | null>(null)
  const [all, setAll] = useState<{
    limit: number
    view: PaymentsView | null
    failed: boolean
  } | null>(null)
  const limit = all?.limit
  // Bumped by "Try again": the same read, asked once more.
  const [tries, setTries] = useState(0)
  const day = initial.day
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tries` only asks for the read again
  useEffect(() => {
    if (limit === undefined) return
    let live = true
    void readAttempt(() => nightPaymentsAction({ venueId: frame.venueId, day, all: limit })).then(
      (result) => {
        if (!live) return
        setAll((before) =>
          before === null
            ? before
            : result.ok
              ? { ...before, view: result.payments, failed: false }
              : { ...before, failed: true },
        )
      },
    )
    return () => {
      live = false
    }
  }, [limit, day, frame.venueId, tries])

  const { counts } = initial
  const rows = all?.view?.rows ?? initial.rows
  const prepayments = initial.prepayments ?? []
  const songPayments = initial.songPayments ?? []
  const money = useMoney()
  return (
    <div className="space-y-3">
      {counts.all === 0 && prepayments.length === 0 && songPayments.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="night-pay-none">
          {t('nt_pay_none')}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="night-pay-summary">
          {t('nt_pay_sum', {
            n: counts.all,
            c: counts.captured,
            r: counts.released,
            u: counts.unconfirmed,
          })}
        </p>
      )}
      {all?.failed ? (
        <FailedBlock
          text={t('sh_fail')}
          onRetry={() => {
            setAll((before) => (before === null ? before : { ...before, failed: false }))
            setTries((n) => n + 1)
          }}
        />
      ) : null}
      {rows.length === 0 ? null : (
        <ul className="divide-y rounded-lg border" data-testid="night-pay-list">
          {rows.map((row) => (
            <PaymentLine
              key={row.id}
              row={row}
              source={frame.source}
              onOpen={frame.can.openPayment ? setOpen : undefined}
            />
          ))}
        </ul>
      )}
      {prepayments.length === 0 ? null : (
        <ul className="divide-y rounded-lg border" data-testid="night-prepayments-list">
          {prepayments.map((prepayment) => (
            <li
              key={prepayment.paymentId}
              className="p-3 text-sm [overflow-wrap:anywhere]"
              data-testid="night-prepayment"
            >
              {t('nt_pre_row', {
                amt: money(prepayment.amountMinor ?? 0, prepayment.currency),
                booking: t('st_bk', { party: prepayment.booking.party }),
                time: prepayment.booking.time,
              })}
            </li>
          ))}
        </ul>
      )}
      {songPayments.length === 0 ? null : (
        <ul className="divide-y rounded-lg border" data-testid="night-song-payments-list">
          {songPayments.map((payment) => (
            <li
              key={payment.paymentId}
              className="p-3 text-sm [overflow-wrap:anywhere]"
              data-testid="night-song-payment"
            >
              {t('nt_sq_row', {
                amt: money(payment.amountMinor ?? 0, payment.currency),
                song: songName(payment.song, payment.paymentNumber),
                time: payment.time,
              })}
            </li>
          ))}
        </ul>
      )}
      {all === null && counts.all > initial.rows.length ? (
        <Button
          type="button"
          variant="outline"
          className="h-11 w-full"
          data-testid="night-pay-show-all"
          onClick={() => setAll({ limit: PAGE, view: null, failed: false })}
        >
          {t('nt_show_all', { n: counts.all })}
        </Button>
      ) : null}
      {all?.view?.hasMore ? (
        <Button
          type="button"
          variant="outline"
          className="h-11 w-full"
          onClick={() => setAll({ ...all, limit: all.limit + PAGE })}
        >
          {t('so_earlier')}
        </Button>
      ) : null}
      {open === null ? null : (
        <PaymentSheet frame={frame} paymentId={open} onClose={() => setOpen(null)} />
      )}
    </div>
  )
}

/** The word of the answer to a money alert: a payment answer, "Seen" for an acknowledgement. */
function useAnswerWord(source: string) {
  const t = useTranslations('tonight')
  return (alert: MoneyAlertView, code: string) => {
    const key = PAYMENT_ANSWER_WORDS[code]
    if (key !== undefined) return t(key, { source })
    if (alert.variant === 'stuck' && alert.outcomeUnknown) return t('ms_unk_ok')
    return t(alert.variant === 'stuck' ? 'ms_ok' : alert.variant === 'stopped' ? 'mc_ok' : 'mf_ok')
  }
}

/** Section 4: who answered what, and when. */
export function NightMoneyAlerts({
  alerts,
  source,
}: {
  alerts: readonly MoneyAlertView[]
  /** The POS' name for `{source}` in an answer's words. */
  source: string
}) {
  const t = useTranslations('tonight')
  const who = useWho()
  const tableName = useTableName()
  const answerWord = useAnswerWord(source)
  return (
    <ul className="divide-y rounded-lg border" data-testid="night-malerts-list">
      {alerts.map((alert) => {
        // This list also shows answered alerts, so a part-paid bill's title says nothing of the rest.
        const title = t(
          alert.partPaid
            ? 'm_part_night_t'
            : variantTitleKey(alert.variant, alert.linesNotBack, alert),
        )
        return (
          <li key={alert.alertId} className="space-y-0.5 p-3 text-sm">
            <span className="block [overflow-wrap:anywhere]">
              {alert.answer === null
                ? `${title} · ${t('nt_ma_open')}`
                : t('nt_ma_row', {
                    alert: title,
                    answer: answerWord(alert, alert.answer.code),
                    who: who(alert.answer.by),
                    time: alert.answer.time,
                  })}
            </span>
            <span className="block text-muted-foreground">
              {t('py_title', { table: tableName(alert.table, alert.numbered) })}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

/**
 * Section 5: the refunds the venue made at its provider, as `payment.observe` read them back, with
 * who made the storno and when; then every refund of an earlier night still waiting for one
 * (#222). Each row opens the payment's sheet.
 */
export function NightRefunds({
  refunds,
  frame,
  provider,
  alarm = false,
}: {
  refunds: MoneySectionsView['refunds']
  frame: Frame
  provider: string | null
  /** The night's refunds Restro sent passed the alarm (148): said above the list, blocks nothing. */
  alarm?: boolean
}) {
  const t = useTranslations('tonight')
  const money = useMoney()
  const tableName = useTableName()
  const songName = useSongName()
  const who = useWho()
  const [open, setOpen] = useState<string | null>(null)
  if (refunds.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('nt_rf_none')}</p>
  }
  return (
    <>
      {alarm ? (
        <p className="mb-2 text-sm font-medium" data-testid="night-refund-alarm">
          {t('nt_rf_alarm')}
        </p>
      ) : null}
      <ul className="divide-y rounded-lg border" data-testid="night-refunds-list">
        {refunds.map((refund) => {
          const base = refundStateText(refund, {
            say: t,
            who,
            provider: refund.provider ?? provider ?? t('pb_provider_none'),
            amt: money(refund.amountMinor, refund.currency),
          })
          // A refund Restro sent for a line marked "Not served" names who asked (148).
          const state =
            refund.requestedBy === null || refund.requestedBy === undefined
              ? base
              : `${t('py_not_served')}: ${who(refund.requestedBy)} · ${base}`
          return (
            <li key={refund.refundId} className="p-3 text-sm">
              <button
                type="button"
                className="min-h-11 w-full text-left [overflow-wrap:anywhere]"
                data-testid="night-refund"
                // A booking's prepayment and a song payment have no payment sheet (no table): the
                // row only reads, as it does for somebody who may not open a payment (#1281).
                disabled={!frame.can.openPayment || refund.booking != null || refund.song != null}
                onClick={() => setOpen(refund.paymentId)}
              >
                {joinedMeta(t.raw('nt_rf_row'), {
                  table:
                    refund.song != null
                      ? t('sq_bk', { song: songName(refund.song, refund.paymentNumber) })
                      : refund.booking == null
                        ? tableName(refund.table, refund.numbered)
                        : t('nt_rf_bk', { party: refund.booking.party, time: refund.booking.time }),
                  rcpt: refund.receiptNumber,
                  amt: money(refund.amountMinor, refund.currency),
                  storno: state,
                })}
                {/* It waits because the provider refuses Restro (#1290): the row's own words say so. */}
                {refund.waitsForAccess === true ? (
                  <span className="mt-1 block">
                    <LookMark of="refund" />
                  </span>
                ) : null}
              </button>
            </li>
          )
        })}
      </ul>
      {open === null ? null : (
        <PaymentSheet frame={frame} paymentId={open} onClose={() => setOpen(null)} />
      )}
    </>
  )
}

/**
 * Section 6: the disputes opened on the night's payments, each with its answer-by date, and how
 * many are still open (#222). Each row opens the payment's sheet and its evidence.
 */
export function NightDisputes({
  day,
  openCount,
  disputes,
  frame,
  provider,
}: {
  day: string
  openCount: number
  disputes: MoneySectionsView['disputes']
  frame: Frame
  provider: string | null
}) {
  const t = useTranslations('tonight')
  const money = useMoney()
  const tableName = useTableName()
  const songName = useSongName()
  const dateText = useDateText()
  const [open, setOpen] = useState<string | null>(null)
  return (
    <div className="space-y-2">
      <ul className="divide-y rounded-lg border" data-testid="night-disputes-list">
        {disputes.map((dispute) => (
          <li key={dispute.paymentId} className="p-3 text-sm">
            <button
              type="button"
              className="min-h-11 w-full space-y-0.5 text-left"
              data-testid="night-dispute"
              disabled={!frame.can.openPayment || dispute.booking != null || dispute.song != null}
              onClick={() => setOpen(dispute.paymentId)}
            >
              <span className="block font-medium">{t('d_t')}</span>
              <span className="block text-muted-foreground [overflow-wrap:anywhere]">
                {t('d_d', {
                  amt: money(dispute.amountMinor ?? 0, dispute.currency),
                  table:
                    dispute.song != null
                      ? t('sq_bk_in', { song: songName(dispute.song, dispute.paymentNumber) })
                      : dispute.booking == null
                        ? tableName(dispute.table, dispute.numbered)
                        : t('nt_bk_at', {
                            party: dispute.booking.party,
                            time: dispute.booking.time,
                          }),
                  date: dateText(dispute.serviceDate || day),
                })}
              </span>
              {dispute.state === 'open' && dispute.due !== null ? (
                <span className="block [overflow-wrap:anywhere]">
                  {t('d_due', {
                    provider: provider ?? t('pb_provider_none'),
                    date: dateText(dispute.due.date),
                  })}
                </span>
              ) : null}
            </button>
          </li>
        ))}
      </ul>
      {openCount === 0 ? null : (
        <p className="text-sm text-muted-foreground" data-testid="night-disputes-open">
          {t('nt_d_open', { n: openCount })}
        </p>
      )}
      {open === null ? null : (
        <PaymentSheet frame={frame} paymentId={open} onClose={() => setOpen(null)} />
      )}
    </div>
  )
}

/** The money rows of "Totals": `records.money` only. */
export function NightMoneyTotals({
  money: totals,
  currency,
}: {
  money: NonNullable<NightView['money']>
  currency: string
}) {
  const t = useTranslations('tonight')
  const money = useMoney()
  const rows: [string, string][] = [
    [t('nt_t_payments'), String(totals.payments)],
    [t('nt_t_captured'), money(totals.capturedMinor, currency)],
    [t('nt_t_tips'), money(totals.tipMinor, currency)],
    [t('nt_t_unconf_pay'), String(totals.paymentsUnconfirmed)],
    [t('nt_t_unconf_amt'), money(totals.unconfirmedMinor, currency)],
  ]
  return (
    <>
      {rows.map(([label, value]) => (
        <div key={label} className="flex items-baseline justify-between gap-4 p-3 text-sm">
          <dt className="min-w-0 [overflow-wrap:anywhere]">{label}</dt>
          <dd className="shrink-0 font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </>
  )
}
