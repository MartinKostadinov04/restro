'use client'

// The money rows of "Needs you" (#115; paying plan `docs/deliverables/2026-10-29-tonight-paying-plan.md`):
// a payment question (two answers at equal weight, both outline), the alerts that only need
// acknowledging (one outline button), and who sees and answers what. A shared device asks a PIN of
// somebody whose role includes the answer; a personal phone taps once with the permission and sees
// no button without it, only the line `m_who` for a payment question (never a disabled button). The PIN sheet names the
// consequence and is the confirmation: no Undo for an answer that moves money.
import { venuePath } from '@restro/core'
import { CreditCardIcon, PackageSearchIcon, TriangleAlertIcon, WalletCardsIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { WRAPS_WIDE } from '@/lib/wrapping'
import { answerPaymentAction, doneAlertAction } from '@/server/tonight/actions'
import type { ActionRow, MoneyRow, RowKind, TonightView } from '@/server/tonight/view'

import { useDateText } from '@/service/day-picker'
import { useMoney } from '@/service/money'
import { offered, pinFor } from '@/service/tonight-asks'
import { useTonightRun } from './run'

/** What a money row needs of the screen: the same on the end-of-night page. */
export type MoneyFrame = Pick<TonightView, 'venueId' | 'source' | 'currency' | 'device' | 'can'> & {
  readonly provider?: string | null
}

/** The icon and chip colour of each money row kind: red only for money held on a guest's card. */
export const MONEY_ICONS = {
  pay: { Icon: CreditCardIcon, red: true },
  failed: { Icon: WalletCardsIcon, red: false },
  stuck: { Icon: PackageSearchIcon, red: false },
  stopped: { Icon: TriangleAlertIcon, red: false },
} as const satisfies Partial<Record<RowKind, unknown>>

/**
 * A group payment only some of whose cards were charged (#1290). The rest is still owed, so Restro
 * never tried to close its bill.
 */
const paidInPart = (money: MoneyRow) => (money.toCollectMinor ?? 0) > 0

/** The title a money row announces and shows (`m_t`, `ms_t`, …). */
export function moneyTitleKey(money: MoneyRow): string {
  // A booking's prepayment not taken (#657): no bill, no table, its own words.
  if (money.booking !== undefined && money.variant === 'capture_failed') return 'mf_pp_t'
  // Paid by card, the close not confirmed (D202), or paid in part (#1290): its own question.
  if (money.variant === 'question' && (money.question === 'paid' || money.paidTwice)) {
    return paidInPart(money) ? 'm_part_t' : 'm_paid_t'
  }
  return variantTitleKey(money.variant, money.question === 'lines_not_back', money)
}

/** The title of a kind of money row; the second question (items not back) has its own. */
export function variantTitleKey(
  variant: MoneyRow['variant'],
  linesNotBack: boolean,
  facts: Pick<MoneyRow, 'outcomeUnknown' | 'billOpen' | 'checkFailed' | 'lateAnswer'> = {},
): string {
  switch (variant) {
    case 'question':
      return linesNotBack ? 'm_lnb_t' : 'm_t'
    case 'stuck':
      return 'ms_t'
    case 'stopped':
      return facts.checkFailed !== undefined && isLateCase(facts.checkFailed)
        ? LATE_WORDS[facts.checkFailed].title
        : 'mc_t'
    case 'empty_bill':
      return 'mb_t'
    case 'capture_failed':
      if (facts.lateAnswer !== undefined) return CLOSED_LATE[facts.lateAnswer].title
      // Neither "not charged" nor "closed" where it is not so (#1290).
      return facts.outcomeUnknown ? 'mf_unk_t' : facts.billOpen ? 'mf_open_t' : 'mf_t'
    case 'hold_expired':
      return 'mh_t'
    case 'release_refused':
      return 'mr_t'
  }
}

/**
 * A bill that closed before anybody knew its card's end, once the provider answered (#1290).
 * `owed`: something may still be to be paid, so the row says what to do if the guest has left.
 */
const CLOSED_LATE = {
  charged: { title: 'mf_late_charged_t', text: 'mf_late_charged_d', owed: false },
  not_charged: { title: 'mf_t', text: 'mf_late_not_charged_d', owed: true },
  all: { title: 'mf_late_all_t', text: 'mf_late_all_d', owed: false },
  some: { title: 'mf_late_some_t', text: 'mf_late_some_d', owed: true },
  none: { title: 'mf_late_none_t', text: 'mf_late_none_d', owed: true },
} as const satisfies Record<NonNullable<MoneyRow['lateAnswer']>, unknown>

const BUTTON = WRAPS_WIDE

/** The answer words of a payment question, by what it asks: the receipt's or the till's. */
const QUESTION_WORDS = {
  close: {
    ok: 'receipt_printed',
    no: 'no_receipt',
    okLabel: 'm_ok',
    noLabel: 'm_no',
    okBody: 'm_ok_b',
    noBody: 'm_no_b',
    okToast: 'm_ok_toast',
    noToast: 'm_no_toast',
  },
  lines_not_back: {
    ok: 'receipt_printed',
    no: 'no_receipt',
    okLabel: 'm_ok',
    noLabel: 'm_no',
    okBody: 'm_ok_b',
    noBody: 'm_lnb_no_b',
    okToast: 'm_ok_toast',
    noToast: 'm_no_toast',
  },
  // D202: the card was charged before the close; nothing is released or refunded on its own.
  paid: {
    ok: 'receipt_printed',
    no: 'close_on_till',
    okLabel: 'm_ok',
    noLabel: 'm_paid_till',
    okBody: 'm_paid_ok_b',
    noBody: 'm_paid_till_b',
    okToast: 'm_paid_ok_toast',
    noToast: 'm_paid_till_toast',
  },
  // The same for a bill that never left the guests' own table (D221), which its guests may also have
  // paid another way: a third answer, `paid_twice`.
  paid_own: {
    ok: 'receipt_printed',
    no: 'close_on_till',
    okLabel: 'm_ok',
    noLabel: 'm_paid_till',
    okBody: 'm_paid_ok_b',
    noBody: 'm_paid_own_b',
    okToast: 'm_paid_ok_toast',
    noToast: 'm_paid_till_toast',
  },
  // The same answers for a payment charged in part (#1290), whose rest is taken first.
  part: {
    ok: 'receipt_printed',
    no: 'close_on_till',
    okLabel: 'm_ok',
    noLabel: 'm_paid_till',
    okBody: 'm_part_ok_b',
    noBody: 'm_part_till_b',
    okToast: 'm_paid_ok_toast',
    noToast: 'm_paid_till_toast',
  },
  till: {
    ok: 'on_till',
    no: 'not_on_till',
    okLabel: 'm_till_ok',
    noLabel: 'm_till_no',
    okBody: 'm_till_ok_b',
    noBody: 'm_till_no_b',
    okToast: 'm_till_ok_toast',
    noToast: 'm_no_toast',
  },
} as const

/**
 * The third answer about a bill on the guests' own table (D221): they also paid another way, and the
 * card is refunded in full. Its confirmation is also what the row says afterwards.
 */
const PAID_TWICE = {
  key: 'paid_twice',
  label: 'm_paid_twice',
  body: 'm_paid_twice_b',
  toast: 'm_paid_twice_toast',
} as const

type CheckFailed = NonNullable<MoneyRow['checkFailed']>

/** Why a payment was stopped before its close (#1516): only the first three say a card was charged. */
const STOPPED_WORDS = {
  charged: 'mc_d_charged',
  charged_pos: 'mc_d_charged_pos',
  access_refused: 'mc_d_access',
  access_removed: 'mc_d_removed',
  not_charged: 'mc_d',
} as const satisfies Record<Exclude<CheckFailed, LateCase>, string>

/** A charge the provider told of after the payment had ended: its title and its text. */
const LATE_WORDS = {
  late: { title: 'mc_t', text: 'mc_d_late' },
  late_shared: { title: 'mc_t_late_shared', text: 'mc_d_late_shared' },
  booking: { title: 'mc_t_booking', text: 'mc_d_booking' },
  booking_twice: { title: 'mc_t_booking', text: 'mc_d_booking_twice' },
  booking_deleted: { title: 'mc_t_booking', text: 'mc_d_booking_deleted' },
} as const satisfies Partial<Record<CheckFailed, unknown>>

/** The cases of a card charged after its payment had ended: those with words of their own. */
type LateCase = keyof typeof LATE_WORDS

const isLateCase = (why: CheckFailed): why is LateCase => why in LATE_WORDS

/** A stopped payment's text. Of a charge told late it names the payment's own provider, never another. */
function stoppedText(
  t: ReturnType<typeof useTranslations<'tonight'>>,
  m: MoneyRow,
  names: {
    readonly table: string
    readonly source: string
    readonly provider: string
    readonly party: string
    readonly date: string
  },
): string {
  const why = m.checkFailed ?? 'not_charged'
  if (!isLateCase(why)) return t(STOPPED_WORDS[why], names)
  return t(
    why === 'late_shared' && m.provider === undefined ? 'mc_d_late_shared_n' : LATE_WORDS[why].text,
    { ...names, provider: m.provider ?? t('pb_provider_none') },
  )
}

/**
 * The acknowledgement each single-button money row has. `money`: the alert behind it is for whoever
 * sees the payments to do, and core lets nobody else mark it done (`alertPermission`).
 */
const ACK = {
  stuck: { label: 'ms_ok', toast: 'ms_toast', money: false },
  // Items left by a payment nobody knows the end of (D213): the answer says only that the payment
  // table is cleared, never that the items may be paid again.
  stuck_unknown: { label: 'ms_unk_ok', toast: 'ms_unk_toast', money: false },
  stopped: { label: 'mc_ok', toast: 'mc_toast', money: false },
  empty_bill: { label: 'mb_ok', toast: 'mb_toast', money: false },
  capture_failed: { label: 'mf_ok', toast: 'mf_toast', money: true },
  hold_expired: { label: 'mf_ok', toast: 'mf_toast', money: true },
  release_refused: { label: 'mf_ok', toast: 'mf_toast', money: true },
} as const

/** What a money row draws beside the shared row frame: its title, its body and its answer. */
export function useMoneyRowParts(
  row: ActionRow,
  view: MoneyFrame,
  name: string,
): { title: string; body: ReactNode; answer: ReactNode } | null {
  const t = useTranslations('tonight')
  const money = useMoney()
  const dateText = useDateText()
  const router = useRouter()
  const { run, busy } = useTonightRun()
  const m = row.money
  if (m === undefined) return null

  const amt = money(m.amountMinor ?? 0, view.currency)
  // The confirmation tells who confirms what the card really bears, tip included (Martin 10-29);
  // the row itself keeps the staff amount.
  const charge = m.chargeMinor === null ? amt : money(m.chargeMinor, view.currency)
  const title = t(moneyTitleKey(m), { source: view.source })
  const earlier = m.earlier === null ? null : t('m_earlier', { date: dateText(m.earlier) })
  const provider = view.provider ?? t('pb_provider_none')

  if (m.variant === 'question') {
    if (m.paidTwice) {
      // Answered: only the refund is left. Its whole amount is said to who answers such a question
      // and has no tip left out of the amount above; anyone else reads who refunds it, with no amount.
      const whole =
        offered(view, 'answerMoney') && (m.chargeMinor === null || m.chargeMinor === m.amountMinor)
      return {
        title,
        body: (
          <div className="space-y-1 text-sm" data-testid="money-paid-twice">
            <p className="text-muted-foreground">
              {[name, t('m_paid_tag', { amt }), whole ? null : t('lg_pay_paid_twice'), earlier]
                .filter((fact) => fact !== null)
                .join(' · ')}
            </p>
            <p className="font-medium">
              {whole
                ? t(PAID_TWICE.body, { amt: charge, provider })
                : t('m_paid_twice_who', { provider })}
            </p>
          </div>
        ),
        answer: null,
      }
    }
    const part = m.question === 'paid' && paidInPart(m)
    const left = money(m.toCollectMinor ?? 0, view.currency)
    const own = m.question === 'paid' && !part && m.ownTable === true
    const words = QUESTION_WORDS[part ? 'part' : own ? 'paid_own' : (m.question ?? 'close')]
    // The table first: whoever answers must know which one the question is about.
    const meta = [
      name,
      m.question === 'till' && m.reference !== null ? t('m_pf_meta', { ref: m.reference }) : null,
      t(m.question === 'paid' ? 'm_paid_tag' : 'm_tag', { amt }),
      part ? t('m_paid_left', { amt: left }) : null,
      // Money taken holds nothing on the card any more.
      m.holdUntil === null || m.question === 'paid'
        ? null
        : t('m_hold_until', { date: dateText(m.holdUntil.date), time: m.holdUntil.time }),
      earlier,
    ].filter((part): part is string => part !== null)
    const asking =
      m.question === 'till'
        ? t('m_q_till', { source: view.source })
        : m.question === 'lines_not_back'
          ? t('m_lnb_q')
          : m.question === 'paid'
            ? t(part ? 'm_part_q' : 'm_paid_q', { source: view.source })
            : t('m_q')
    const body = (
      <div className="space-y-1 text-sm">
        <p className="text-muted-foreground">{meta.join(' · ')}</p>
        <p className="font-medium">{asking}</p>
        {own ? (
          <p className="text-muted-foreground" data-testid="money-paid-twice-check">
            {t('m_paid_own_check', { source: view.source, provider })}
          </p>
        ) : null}
      </div>
    )
    // With the permission on a personal phone, one tap; on the shared tablet behind a PIN; anybody
    // else's phone shows the question and who answers it.
    if (!offered(view, 'answerMoney')) {
      return {
        title,
        body: (
          <>
            {body}
            <p className="text-sm text-muted-foreground" data-testid="money-who">
              {t('m_who')}
            </p>
          </>
        ),
        answer: null,
      }
    }
    const answering = m.question === 'lines_not_back' ? 'lines_not_back' : 'close'
    const choose = (choice: 'ok' | 'no' | 'twice') => {
      const said = {
        ok: { key: words.ok, label: words.okLabel, body: words.okBody, toast: words.okToast },
        no: { key: words.no, label: words.noLabel, body: words.noBody, toast: words.noToast },
        twice: PAID_TWICE,
      }[choice]
      run({
        id: `pay:${m.paymentId}`,
        ...(view.device
          ? {
              pin: {
                level: pinFor('answerMoney'),
                title: t(said.label, { source: view.source }),
                body: t(said.body, {
                  amt: charge,
                  left,
                  table: name,
                  source: view.source,
                  provider,
                }),
                // The money answer is confirmed on the sheet, remembered person or not.
                confirm: true,
              },
            }
          : {}),
        act: async (pin) => {
          const result = await answerPaymentAction({
            venueId: view.venueId,
            paymentId: m.paymentId,
            answering,
            answer: said.key,
            pin,
          })
          // The row leaves when its alert closes; a refusal (someone answered first) refreshes too.
          router.refresh()
          return result
        },
        done: t(said.toast, { amt: charge, source: view.source }),
      })
    }
    return {
      title,
      body,
      answer: (
        <>
          <Button
            type="button"
            variant="outline"
            className={BUTTON}
            disabled={busy}
            onClick={() => choose('ok')}
          >
            {t(words.okLabel, { source: view.source })}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={BUTTON}
            disabled={busy}
            onClick={() => choose('no')}
          >
            {t(words.noLabel, { source: view.source })}
          </Button>
          {own ? (
            <Button
              type="button"
              variant="outline"
              className={BUTTON}
              disabled={busy}
              onClick={() => choose('twice')}
            >
              {t(PAID_TWICE.label)}
            </Button>
          ) : null}
        </>
      ),
    }
  }

  const ack = ACK[m.variant === 'stuck' && m.outcomeUnknown ? 'stuck_unknown' : m.variant]
  const booking = m.booking
  // The payment's own where it is known: the venue may have moved on since.
  const itsProvider = m.provider ?? provider
  const description =
    booking !== undefined && m.variant === 'capture_failed'
      ? t('mf_pp_d', { amt, name: booking.name ?? t('pw_no_name') })
      : m.variant === 'stuck'
        ? t(m.outcomeUnknown ? 'ms_unk_d' : 'ms_d', { table: name, source: view.source })
        : m.variant === 'stopped'
          ? stoppedText(t, m, {
              table: name,
              source: view.source,
              provider: itsProvider,
              party: booking?.name ?? t('pw_no_name'),
              date: booking === undefined ? '' : dateText(booking.serviceDate),
            })
          : m.variant === 'empty_bill'
            ? t(m.stoppedPayment ? 'mb_stop_d' : 'mb_d', { table: name })
            : m.variant === 'capture_failed'
              ? m.lateAnswer !== undefined
                ? t(
                    m.lateAnswer === 'some' && m.provider === undefined
                      ? 'mf_late_some_d_n'
                      : CLOSED_LATE[m.lateAnswer].text,
                    { table: name, provider: m.provider ?? t('pb_provider_none') },
                  )
                : m.outcomeUnknown
                  ? t('mf_unk_d', { table: name, provider: itsProvider })
                  : t(m.billOpen ? 'mf_open_d' : 'mf_d', { table: name, amt, source: view.source })
              : m.variant === 'hold_expired'
                ? t('mh_d', { table: name, amt, source: view.source })
                : m.charged
                  ? t('mr_d_charged', {
                      table: name,
                      amt,
                      provider: view.provider ?? t('pb_provider_none'),
                    })
                  : t('mr_d', { table: name })
  const body = (
    <div className="space-y-1 text-sm">
      <p className="text-muted-foreground [overflow-wrap:anywhere]">{description}</p>
      {booking !== undefined && m.variant !== 'stopped' ? (
        <p className="text-muted-foreground">{dateText(booking.serviceDate)}</p>
      ) : m.lateAnswer !== undefined ? (
        CLOSED_LATE[m.lateAnswer].owed ? (
          <p className="text-muted-foreground [overflow-wrap:anywhere]">{t('mf_gone')}</p>
        ) : null
      ) : // What to do with the receipt of a closed bill whose card is known to be not charged.
      m.variant === 'capture_failed' && !m.outcomeUnknown && !m.billOpen ? (
        <>
          <p className="[overflow-wrap:anywhere]">{t('mf_storno')}</p>
          <p className="text-muted-foreground [overflow-wrap:anywhere]">{t('mf_gone')}</p>
        </>
      ) : null}
      {earlier === null ? null : <p className="text-muted-foreground">{earlier}</p>}
    </div>
  )
  // A charge the provider told of too late leaves its refund to a person: only who may answer a
  // payment says it is seen (#1529), and core lets nobody else.
  const late = m.checkFailed !== undefined && isLateCase(m.checkFailed)
  const mayAck =
    m.alertId !== '' &&
    offered(view, 'alertDone') &&
    (!ack.money || view.can.moneyTodo || view.device) &&
    (!late || offered(view, 'answerMoney'))
  // A booking's row opens its night's reservations, as the 48-hour warning's does (#583).
  const open =
    booking === undefined ? null : (
      <Button asChild variant="outline" className={BUTTON}>
        <Link href={venuePath(view.venueId, 'reservations', { day: booking.serviceDate })}>
          {t('pw_open')}
        </Link>
      </Button>
    )
  return {
    title,
    body,
    answer: mayAck ? (
      <>
        {open}
        <Button
          type="button"
          variant="outline"
          className={BUTTON}
          disabled={busy}
          onClick={() =>
            run({
              id: `ack:${m.alertId}`,
              ...(view.device
                ? {
                    pin: {
                      level: ack.money
                        ? pinFor('alertDone', 'moneyTodo')
                        : late
                          ? pinFor('alertDone', 'answerMoney')
                          : pinFor('alertDone'),
                      title: t(ack.label),
                      body: description,
                      // A money alert's answer is confirmed on the sheet, remembered person or not.
                      confirm: true,
                    },
                  }
                : {}),
              act: async (pin) => {
                const result = await doneAlertAction({
                  venueId: view.venueId,
                  alertId: m.alertId,
                  pin,
                })
                router.refresh()
                return result
              },
              done: t(ack.toast),
            })
          }
        >
          {t(ack.label)}
        </Button>
      </>
    ) : (
      open
    ),
  }
}
