'use client'

// One payment, everything about it (#115; Patterns: "Everything about one thing"): a side sheet on
// the tablet, a bottom drawer on a phone, opened from the Log or from the end of the night. Its
// table and number, the total (and the tip, for those who see tips), the items and the steps it went
// through with who gave each answer. It reads; the answer to a payment question is on its row
// (money-rows.tsx), never here. Closes with Close or Esc; nothing is lost by closing.
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useState } from 'react'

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
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { notServedAction } from '@/server/tonight/actions'
import type { Frame } from '@/server/tonight/night-view'
import { paymentDetailAction } from '@/server/tonight/payment-actions'
import type { PaymentDetailView } from '@/server/tonight/payment-view'

import { useDateText } from '@/service/day-picker'
import { useMoney } from '@/service/money'
import {
  PAYMENT_ANSWER_WORDS,
  PAYMENT_STATE_WORDS,
  paymentStateKey,
  releaseReasonWord,
} from '@/service/payment-state-words'
import { readAttempt, readFailed } from '@/service/read-attempt'
import { refundStateText } from '@/service/refund-state'
import { FailedBlock, ReadFailed } from '@/service/tab-parts'
import { offered, pinFor } from '@/service/tonight-asks'
import { useWho } from '@/service/who'
import { DisputeEvidence } from './dispute-evidence'
import { useOptionalTonightRun } from './run'
import { useTableName } from './table-name'

/**
 * What the sheet needs of the screen: `can` and `device` decide whether "Not served" is offered and
 * whether the person's PIN is asked (a shared device); a caller that gives neither shows none.
 */
type SheetFrame = Pick<Frame, 'venueId' | 'currency' | 'source'> &
  Partial<Pick<Frame, 'can' | 'device'>>

/**
 * "Not served" on a paid line (the 11-18 refund decision, 148): the line's refund is asked once and
 * its state is told in the words of what is true: "being sent" until the provider's list shows it,
 * then "refunded" (D72: no local success). A person on their own phone confirms in the sheet; a
 * shared device asks the person's own PIN, which is the confirmation.
 */
function NotServed({
  detail,
  line,
  frame,
  onChanged,
}: {
  detail: PaymentDetailView
  line: PaymentDetailView['lines'][number]
  frame: SheetFrame
  onChanged: () => void
}) {
  const t = useTranslations('tonight')
  const money = useMoney()
  const who = useWho()
  const runner = useOptionalTonightRun()
  const [confirming, setConfirming] = useState(false)
  const { refund, position, closedMinor } = line
  if (refund?.state === 'sending') {
    return (
      <span className="text-muted-foreground">
        {refund.waitsForAccess === true
          ? t('py_refund_waiting', { provider: detail.provider ?? t('pb_provider_none') })
          : t('py_refund_sending')}
      </span>
    )
  }
  // Nobody knows whether the money went back: said so, and nothing here sends it again (#1290).
  if (refund?.state === 'unknown') {
    return <span className="text-muted-foreground">{t('ru_short')}</span>
  }
  const answer = refund?.answer ?? null
  const recorded = answer === null ? null : { who: who(answer.by), time: answer.time }
  if (refund?.state === 'refunded') {
    const amt = money(refund.amountMinor, frame.currency)
    return (
      <span className="text-muted-foreground">
        {recorded === null || answer?.value !== 'refunded'
          ? t('py_refund_done', { amt })
          : t('ru_said_yes', { amt, ...recorded })}
      </span>
    )
  }
  const failed = refund?.state === 'failed'
  // A group payment's line where one card's refund ran out of tries while the others' went back
  // (#987 item 2): what went back is said, and "Not served" sends only the part that did not.
  const partly = refund?.state === 'failed' && (refund.refundedMinor ?? 0) > 0 ? refund : null
  const refundedText =
    partly === null ? null : (
      <span className="text-muted-foreground">
        {t('py_refund_done', { amt: money(partly.refundedMinor ?? 0, frame.currency) })}
      </span>
    )
  const failedText =
    recorded === null || answer?.value !== 'not_refunded'
      ? t('py_refund_none')
      : t('ru_said_no', recorded)
  const mayGiveBack =
    runner !== null &&
    frame.can !== undefined &&
    offered({ device: frame.device === true, can: frame.can }, 'refundLine') &&
    detail.row.state === 'captured' &&
    detail.refundRouteOff !== true &&
    position !== undefined &&
    closedMinor !== undefined &&
    closedMinor !== null
  if (!mayGiveBack) {
    return failed ? (
      <span className="flex flex-wrap items-center justify-end gap-2">
        {refundedText}
        <span className="text-destructive">{failedText}</span>
      </span>
    ) : null
  }
  const amt = money(partly === null ? closedMinor : partly.amountMinor, frame.currency)
  const ask = () => {
    runner.run({
      id: `refund:${detail.row.id}:${position}`,
      ...(frame.device === true
        ? {
            pin: {
              level: pinFor('refundLine'),
              title: t('py_not_served_title'),
              body: t('py_not_served_body', { qty: Number(line.quantity), name: line.name, amt }),
              // Money goes back on this tap: the sheet confirms it, a remembered person or not.
              confirm: true,
            },
          }
        : {}),
      act: async (pin) => {
        const result = await notServedAction({
          venueId: frame.venueId,
          paymentId: detail.row.id,
          position,
          pin,
        })
        onChanged()
        return result
      },
      done: t('py_refund_sending'),
    })
    setConfirming(false)
  }
  return (
    <span className="flex flex-wrap items-center justify-end gap-2">
      {refundedText}
      {failed ? <span className="text-destructive">{failedText}</span> : null}
      {confirming && frame.device !== true ? (
        <>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={ask}
            data-testid="not-served-yes"
          >
            {t('py_not_served_yes', { amt })}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => setConfirming(false)}>
            {t('py_not_served_no')}
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={frame.device === true ? ask : () => setConfirming(true)}
          data-testid="not-served"
        >
          {t('py_not_served')}
        </Button>
      )}
    </span>
  )
}

function Body({
  detail,
  frame,
  onChanged,
}: {
  detail: PaymentDetailView
  frame: SheetFrame
  onChanged: () => void
}) {
  const t = useTranslations('tonight')
  const money = useMoney()
  const who = useWho()
  const dateText = useDateText()
  const { row } = detail
  const provider = detail.provider ?? t('pb_provider_none')
  // What the venue refunded at the provider, not counting a refund that did not go through, nor one
  // nobody knows the end of (#1290).
  const refundedMinor = detail.refunds.reduce(
    (total, refund) =>
      refund.failed || refund.unknown === true ? total : total + refund.amountMinor,
    0,
  )
  const say = (key: string, values?: Record<string, string | number>) => t(key, values)
  const stateKey = paymentStateKey(row)
  const reason = releaseReasonWord(say, row, frame.source)

  return (
    <div className="space-y-4 overflow-y-auto px-4 text-sm" data-testid="payment-sheet-body">
      <p className="text-base font-medium [overflow-wrap:anywhere]">
        {stateKey === undefined ? null : t(stateKey)}
        {reason === null ? null : (
          <span className="font-normal text-muted-foreground">
            {' · '}
            {reason}
          </span>
        )}
      </p>
      {detail.lines.length === 0 ? null : (
        <section className="space-y-1">
          <h3 className="font-medium">{t('py_lines')}</h3>
          <ul className="space-y-1" data-testid="payment-lines">
            {detail.lines.map((line, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a fixed list
              <li key={index} className="space-y-1 [overflow-wrap:anywhere]">
                <div className="flex justify-between gap-3">
                  <span>
                    {Number(line.quantity)} × {line.name}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {money(line.amountMinor, frame.currency)}
                  </span>
                </div>
                <div className="flex justify-end text-xs" data-testid="payment-line-refund">
                  <NotServed detail={detail} line={line} frame={frame} onChanged={onChanged} />
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {row.tipMinor === null || row.tipMinor === 0 ? null : (
        <p className="flex justify-between gap-3 tabular-nums">
          <span>{t('py_tip')}</span>
          <span>{money(row.tipMinor, row.currency)}</span>
        </p>
      )}
      {row.amountMinor === null ? null : (
        <p className="flex justify-between gap-3 font-medium tabular-nums">
          <span>{t('py_total')}</span>
          <span>{money(row.amountMinor, row.currency)}</span>
        </p>
      )}
      {detail.refunds.length === 0 ? null : (
        <section className="space-y-1" data-testid="payment-refunds">
          {refundedMinor === 0 ? null : (
            <p className="font-medium">
              {row.amountMinor !== null && refundedMinor < row.amountMinor
                ? t('py_refunded_part', {
                    amt: money(refundedMinor, row.currency),
                    total: money(row.amountMinor, row.currency),
                  })
                : t('py_refunded', { amt: money(refundedMinor, row.currency) })}
            </p>
          )}
          <ul className="space-y-1 text-muted-foreground">
            {detail.refunds.map((refund, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the refunds of a fixed list
              <li key={index} className="[overflow-wrap:anywhere]">
                <span className="tabular-nums">{refund.time}</span>
                {' · '}
                {money(refund.amountMinor, row.currency)}
                {' · '}
                {refundStateText(refund, {
                  say,
                  who,
                  provider,
                  amt: money(refund.amountMinor, row.currency),
                  short: true,
                })}
                {refund.requestedBy === null || refund.requestedBy === undefined
                  ? null
                  : ` · ${t('py_not_served')}: ${who(refund.requestedBy)}`}
              </li>
            ))}
          </ul>
        </section>
      )}
      {detail.dispute === null ? null : (
        <section className="space-y-1" data-testid="payment-dispute">
          <p className="font-medium">
            {detail.dispute.state === 'won'
              ? t('d_won')
              : detail.dispute.state === 'lost'
                ? t('d_lost')
                : t('py_disputed')}
          </p>
          {detail.dispute.state === 'open' && detail.dispute.due !== null ? (
            <p className="text-muted-foreground">
              {t('d_due', { provider, date: dateText(detail.dispute.due.date) })}
            </p>
          ) : null}
        </section>
      )}
      {detail.evidence === null ? null : (
        <DisputeEvidence evidence={detail.evidence} provider={detail.provider} />
      )}
      {detail.steps.length === 0 ? null : (
        <section className="space-y-1">
          <h3 className="font-medium">{t('py_steps')}</h3>
          <ul className="space-y-1 text-muted-foreground" data-testid="payment-steps">
            {detail.steps.map((step, index) => {
              const answerKey = step.reason === null ? undefined : PAYMENT_ANSWER_WORDS[step.reason]
              const stateWord = step.state === null ? undefined : PAYMENT_STATE_WORDS[step.state]
              const reasonWord = releaseReasonWord(say, step, frame.source)
              const words =
                step.kind === 'payment.answered'
                  ? answerKey === undefined
                    ? null
                    : t(answerKey, { source: frame.source })
                  : stateWord === undefined
                    ? null
                    : `${t(stateWord)}${reasonWord === null ? '' : ` (${reasonWord})`}`
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: the steps of a fixed list
                <li key={index} className="[overflow-wrap:anywhere]">
                  <span className="tabular-nums">{step.time}</span>
                  {' · '}
                  {words === null ? null : `${words} · `}
                  {who(step.by)}
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </div>
  )
}

export function PaymentSheet({
  frame,
  paymentId,
  loaded,
  onClose,
}: {
  frame: SheetFrame
  paymentId: string
  /** The payment as already read, with a manager's PIN on a shared device (RR-58). */
  loaded?: PaymentDetailView
  onClose: () => void
}) {
  const t = useTranslations('tonight')
  const isMobile = useIsMobile()
  const tableName = useTableName()
  // undefined while loading; null when the server answered without it (not this venue's, or not for
  // this person's role), also after it was shown.
  const [detail, setDetail] = useState<PaymentDetailView | null | undefined>(loaded)

  // The read broke (no connection, or an error at the server): a retry line, not a sheet that loads
  // for ever. What was already shown stays.
  const [failed, setFailed] = useState(false)

  const load = useCallback(() => {
    setFailed(false)
    void readAttempt(() => paymentDetailAction({ venueId: frame.venueId, paymentId })).then(
      (result) => {
        if (readFailed(result)) setFailed(true)
        else setDetail(result.ok ? result.detail : null)
      },
    )
  }, [frame.venueId, paymentId])
  useEffect(() => {
    if (loaded === undefined) load()
  }, [load, loaded])

  const busy = detail === undefined && !failed
  // Answered and not given (#1254). A read that broke since says that instead, with its retry.
  const notGiven = detail === null && !failed
  const title = detail
    ? t('py_title', { table: tableName(detail.row.table, detail.row.numbered) })
    : failed
      ? t('sh_fail_t')
      : notGiven
        ? t('sh_none_t')
        : t('loading')
  const sub = detail ? t('py_number', { ref: detail.number }) : ''
  const body = detail ? (
    <Body detail={detail} frame={frame} onChanged={load} />
  ) : failed ? (
    <ReadFailed onRetry={load} />
  ) : notGiven ? (
    <FailedBlock text={t('sh_none')} />
  ) : null
  const close = (
    <Button type="button" variant="outline" className="h-12" onClick={onClose}>
      {t('close')}
    </Button>
  )

  return isMobile ? (
    <Drawer open onOpenChange={(open) => !open && onClose()}>
      <DrawerContent data-testid="payment-sheet" aria-busy={busy}>
        <DrawerHeader>
          <DrawerTitle className="[overflow-wrap:anywhere]">{title}</DrawerTitle>
          <DrawerDescription>{sub}</DrawerDescription>
        </DrawerHeader>
        {body}
        <DrawerFooter>{close}</DrawerFooter>
      </DrawerContent>
    </Drawer>
  ) : (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent data-testid="payment-sheet" aria-busy={busy}>
        <SheetHeader>
          <SheetTitle className="[overflow-wrap:anywhere]">{title}</SheetTitle>
          <SheetDescription>{sub}</SheetDescription>
        </SheetHeader>
        {body}
        <SheetFooter>{close}</SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
