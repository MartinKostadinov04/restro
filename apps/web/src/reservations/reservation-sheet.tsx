'use client'

import type { PayRule } from '@restro/core'
import { venuePath } from '@restro/core'
// One reservation, everything about it (#326; Patterns: "Everything about one thing"): a side
// sheet on the tablet, a bottom drawer on a phone. The party and its hours, the spots it holds,
// the note, who took it, and its whole history in the Log's own words — the Log and this sheet
// never word the same event differently (D141, rule 1: one Log). No money section: the record is
// filled in part 2, and an empty section is noise on a hostess's screen.
//
// It keeps itself current while it is open. When someone else changes the reservation meanwhile,
// the sheet says who and shows their version: it writes nothing itself. The booking's own life is
// here (#328): Edit is the primary action; Cancel is beside it, because a hostess does it often;
// Copy to another night, No-show and Delete are under "…" (Patterns: the secondary actions of a
// thing). A role that may not change the booking is told who may, in one line, never shown a
// disabled control; on a shared device the controls are there and the PIN sheet names the person.
//
// The door is here as well (#329): "Arrived" for a party that is still coming, and, once it is
// sitting, "Guests" for the count — the one place it is asked, after they are seated and never at
// the door — with "Free" under "…" beside the rest.
//
// Calling the guest is one tap here and nowhere else: the number is read for this sheet alone and
// never travels with the night's list. Closing loses nothing.
//
// A booking with a guest record links to his card on Guests (#333), under "…".
//
// An online request is answered here (#578): **Confirm** is the primary action and opens the spot
// choice ("Choose then act"), **Decline** beside it asks once, naming the guest, with no Undo — the
// guest is emailed either answer. A role that may not answer is told who may, in one line. A
// request is not cancelled (that is the guest's doing on a booking) and gets its tables in the
// Confirm dialog, not through Change tables.
//
// The Pay rule section is here as well (#334, D135): three cards — the club's rule, everything on
// the bill, pay first — one of which is always the one in force, so an empty rule reads "The club's
// rule" and never as a blank. A tap writes at once with Undo on the toast; where a table of theirs
// carries a pay-first setting of its own, one line says so, because that setting wins over the
// party's (D122 §5). A role without `booking_money.rule` reads the rule as text and one line
// saying who may; on a shared device the cards are there and the PIN sheet names the person (D141).
//
// A booking that asked for a prepayment has its Prepayment line under it (#582,
// `reservation-prepayment.tsx`): how it stands, and the amount Confirm takes while it is held.
// While the money is still wanted (#583), Send payment link is the sheet's primary action and Paid
// in cash sits beside it, in that section; Edit then steps back to an outline button.
import { EllipsisIcon, PhoneIcon } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'

import { Badge } from '@/components/ui/badge'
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { useIsMobile } from '@/hooks/use-mobile'
import { WRAPS } from '@/lib/wrapping'
import { reservationDetailAction } from '@/server/reservations/actions'
import type { RvDetailView, RvFrame } from '@/server/reservations/view'
import type { WhoView } from '@/server/tonight/night-view'
import { ConfirmDialog } from '@/service/confirm-dialog'
import { useDateText } from '@/service/day-picker'
import { FEED_POLL_MS } from '@/service/live-feed'
import { readAttempt, readFailed } from '@/service/read-attempt'
import { FailedBlock, ReadFailed } from '@/service/tab-parts'
import { useWho } from '@/service/who'
import type { PartyName, PayRuleChange } from './booking-actions'
import { ConfirmRequestDialog } from './confirm-request'
import {
  type MoneyAnswer,
  MoneyQuestion,
  type MoneyRecordChange,
  MoneySection,
  offersRecordMoney,
} from './reservation-money'
import {
  type CashPayment,
  PaymentLinkDialog,
  type PaymentLinkSend,
  type PrepaymentAmountChange,
  PrepaymentSection,
  type UnresolvedClose,
} from './reservation-prepayment'
import {
  useByClubWord,
  useGuestsText,
  useHistoryText,
  useHistoryWhy,
  usePayRuleWord,
  useStatusWord,
} from './reservation-words'
import type { RvRunSpec } from './use-reservation-run'

/** One labelled line of the sheet; nothing is drawn where there is nothing to say. */
function Line({ label, value }: { label: string; value: string | null }) {
  if (value === null || value === '') return null
  return (
    <p className="[overflow-wrap:anywhere]">
      <span className="text-muted-foreground">{label}</span> {value}
    </p>
  )
}

/**
 * The three rules a party can be on, widest first: the club's own rule (no rule of its own), then
 * the two it can carry. One of them is always in force, so the section can never read as blank.
 */
const PAY_RULE_CHOICES: readonly { readonly key: string; readonly rule: PayRule | null }[] = [
  { key: 'venue', rule: null },
  { key: 'on_bill', rule: 'on_bill' },
  { key: 'pay_first', rule: 'pay_first' },
]

/**
 * The Pay rule section (#334): which rule this party carries, for this sitting. The card shows the
 * choice at once and the sheet reads again when the write settles, so a refusal snaps the choice
 * back to what the server holds rather than leaving a guess on screen.
 */
function PayRuleSection({
  detail,
  frame,
  busy,
  onPayRule,
  onSettled,
}: {
  detail: RvDetailView
  frame: RvFrame
  busy: boolean
  onPayRule: (change: PayRuleChange) => void
  onSettled: () => void
}) {
  const t = useTranslations('reservations')
  const word = usePayRuleWord()
  // On a shared device the cards are drawn and the PIN sheet names the person: a hostess is never
  // shown a dead control (D141, #324).
  const may = frame.can.payRule || frame.device
  const saved = detail.payRule.rule
  // The choice the person just made, until the write settles and the sheet has the server's own.
  // It remembers what was saved when it was made, so a rule that changes under the sheet — this
  // write landing, an Undo, somebody else's change arriving with the next read — drops the guess
  // without an effect having to reset it.
  const [picked, setPicked] = useState<{
    readonly against: PayRule | null
    readonly rule: PayRule | null
  } | null>(null)
  const shown = picked !== null && picked.against === saved ? picked.rule : saved
  const party: PartyName = detail.row.name ?? t('no_name')

  return (
    <section className="space-y-2" data-testid="rv-pay-rule">
      <h3 className="font-medium">{t('pr_title')}</h3>
      {may ? (
        <div
          role="radiogroup"
          id="rv-pay-rule"
          aria-label={t('pr_title')}
          aria-describedby={[
            'rv-pay-rule-description',
            ...detail.payRule.beaten.map((_, at) => `rv-pay-rule-beaten-${at}`),
          ].join(' ')}
          className="grid gap-2"
          data-testid="rv-pay-rule-choices"
        >
          {PAY_RULE_CHOICES.map((choice) => {
            const chosen = shown === choice.rule
            return (
              <label
                key={choice.key}
                className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 ${
                  chosen ? 'border-primary bg-primary/5' : ''
                } ${busy ? 'cursor-default opacity-70' : ''}`}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={`rv-pay-rule-${detail.row.id}`}
                  value={choice.key}
                  checked={chosen}
                  disabled={busy}
                  data-testid={`rv-pay-rule-${choice.key}`}
                  onChange={() => {
                    if (choice.rule === saved) return
                    setPicked({ against: saved, rule: choice.rule })
                    onPayRule({
                      reservationId: detail.row.id,
                      party,
                      rule: choice.rule,
                      previous: saved,
                      version: detail.version,
                      settled: () => {
                        setPicked(null)
                        onSettled()
                      },
                    })
                  }}
                />
                <span className="[overflow-wrap:anywhere]">{word(choice.rule)}</span>
              </label>
            )
          })}
        </div>
      ) : (
        <p data-testid="rv-pay-rule-value">{word(saved)}</p>
      )}
      <p id="rv-pay-rule-description" className="text-muted-foreground">
        {t('pr_scope')}
      </p>
      {detail.payRule.beaten.map((one, at) => (
        <p
          key={one.spot}
          id={`rv-pay-rule-beaten-${at}`}
          className="text-muted-foreground [overflow-wrap:anywhere]"
          data-testid="rv-pay-rule-beaten"
        >
          {t('pr_beaten', { spot: one.spot, rule: word(one.rule) })}
        </p>
      ))}
      {may ? null : (
        <p className="text-muted-foreground" data-testid="rv-pay-rule-cant">
          {t('pr_cant')}
        </p>
      )}
    </section>
  )
}

function Body({
  detail,
  frame,
  changedBy,
  sayWhoManages,
  busy,
  onPayRule,
  onPrepaymentAmount,
  onRecordMoney,
  onSendLink,
  onCash,
  onCloseUnresolved,
  onSettled,
}: {
  detail: RvDetailView
  frame: RvFrame
  changedBy: WhoView | null
  /** This role may take a booking but not change one: one line says who may. */
  sayWhoManages: boolean
  busy: boolean
  onPayRule: (change: PayRuleChange) => void
  /** The prepayment's amount (#582); absent where the screen offers no change of it. */
  onPrepaymentAmount: ((change: PrepaymentAmountChange) => void) | undefined
  /** The money record's write (#584); absent where the screen offers no change of it. */
  onRecordMoney: ((change: MoneyRecordChange) => void) | undefined
  /** Send payment link and Paid in cash (#583); absent where the screen offers them not. */
  onSendLink: ((send: PaymentLinkSend) => void) | undefined
  onCash: ((payment: CashPayment) => void) | undefined
  /** Close as unresolved (#661); absent where the screen offers it not. */
  onCloseUnresolved: ((close: UnresolvedClose) => void) | undefined
  /** The pay rule's write settled: the sheet reads again. */
  onSettled: () => void
}) {
  const t = useTranslations('reservations')
  const word = useStatusWord()
  const guests = useGuestsText()
  const byClub = useByClubWord()
  const sentence = useHistoryText()
  const why = useHistoryWhy()
  const who = useWho()
  const { row } = detail
  const history = detail.history
    .map((line) => ({ line, words: sentence(line) }))
    .filter((one): one is { line: typeof one.line; words: string } => one.words !== null)

  return (
    <div className="space-y-4 overflow-y-auto px-4 text-sm" data-testid="rv-sheet-body">
      {changedBy === null ? null : (
        <p
          role="status"
          className="rounded-md border bg-info/10 p-3 [overflow-wrap:anywhere]"
          data-testid="rv-stale"
        >
          {t('stale', { name: who(changedBy) })}
        </p>
      )}
      <p className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{word(row.status)}</Badge>
        {byClub(row) === null ? null : (
          <span className="text-muted-foreground" data-testid="rv-sheet-by-club">
            {byClub(row)}
          </span>
        )}
        {row.late ? <Badge variant="danger">{t('s_late')}</Badge> : null}
        {row.kind === 'walk_in' ? (
          <span className="text-muted-foreground">{t('walk_in')}</span>
        ) : null}
      </p>
      <Line label={t('sh_party')} value={guests(row.partySize)} />
      <Line
        label={t('sh_spots')}
        value={row.spots.length === 0 ? t('sh_no_spots') : row.spots.join(', ')}
      />
      <Line label={t('sh_asked')} value={row.askedFor} />
      <Line label={t('sh_until')} value={row.until} />
      <Line label={t('sh_arrived')} value={row.seatedAt} />
      {/* When the night ended for it, named for how: left, cancelled, declined or closed (#497). */}
      <Line label={t('sh_ended', { status: row.status })} value={row.endedAt} />
      <Line label={t('sh_note')} value={row.note} />
      <Line label={t('sh_made')} value={detail.made === null ? null : who(detail.made)} />
      <Line label={t('sh_phone')} value={detail.phone ?? t('no_phone')} />
      <Line label={t('sh_email')} value={detail.email} />
      {sayWhoManages ? (
        <p className="text-muted-foreground" data-testid="rv-only-managers">
          {t('bk_only_managers')}
        </p>
      ) : null}
      {row.kind === 'block' ? null : (
        <PayRuleSection
          detail={detail}
          frame={frame}
          busy={busy}
          onPayRule={onPayRule}
          onSettled={onSettled}
        />
      )}
      {row.kind === 'block' ? null : (
        <PrepaymentSection
          detail={detail}
          frame={frame}
          busy={busy}
          onAmount={onPrepaymentAmount}
          onSendLink={onSendLink}
          onCash={onCash}
          onCloseUnresolved={onCloseUnresolved}
          offersRecord={onRecordMoney !== undefined && offersRecordMoney(detail, frame)}
        />
      )}
      {row.kind === 'block' ? null : (
        <MoneySection detail={detail} frame={frame} busy={busy} onRecord={onRecordMoney} />
      )}
      {history.length === 0 ? null : (
        <section className="space-y-1">
          <h3 className="font-medium">{t('sh_history')}</h3>
          <ul className="space-y-1 text-muted-foreground" data-testid="rv-history">
            {history.map(({ line, words }) => (
              <li key={line.seq} className="[overflow-wrap:anywhere]">
                <span className="tabular-nums">{line.time}</span>
                {' · '}
                {words}
                {' · '}
                {who(line.by)}
                {line.because === undefined ? null : (
                  <span className="block" data-testid="rv-history-why">
                    {why(line)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}

/** The states a booking is over in: nothing is changed on it any more. */
const ENDED = ['finished', 'no_show', 'cancelled', 'not_seated', 'declined'] as const

export function ReservationSheet({
  frame,
  reservationId,
  writable,
  busy,
  onEdit,
  onCopy,
  onNoShow,
  onPutBack,
  onCancel,
  onConfirm,
  onDecline,
  onDelete,
  onArrive,
  onGuests,
  onFree,
  onChangeTables,
  onPayRule,
  onPrepaymentAmount,
  onRecordMoney,
  onSendPaymentLink,
  onPaidInCash,
  onCloseUnresolved,
  onClose,
}: {
  frame: RvFrame
  reservationId: string
  /** The night may be written at all (not passed, not closed). */
  writable: boolean
  busy: boolean
  onEdit: (detail: RvDetailView) => void
  onCopy: (detail: RvDetailView) => void
  /** Marks the party as a no-show; the toast names it, so it comes with the reservation. */
  onNoShow: (reservationId: string, party: string) => void
  /** Puts back one party the night's end closed (#332); the sheet reads it again when it worked. */
  onPutBack: (reservationId: string, party: PartyName, done: () => void) => void
  /** Calls the booking off; the sheet reads it again when it worked. */
  onCancel: (
    reservationId: string,
    party: PartyName,
    done: () => void,
    money?: MoneyAnswer,
    /** Refused `money_unanswered`: money came on meanwhile, and the sheet must ask (#584). */
    onAsked?: () => void,
  ) => void
  /** Confirms an online request with the spots chosen (#578); the sheet reads it again. */
  onConfirm: (
    reservationId: string,
    party: PartyName,
    spotIds: readonly string[],
    refusal: NonNullable<RvRunSpec['refusal']>,
    done: () => void,
  ) => void
  /** Declines an online request (#578); the sheet reads it again. */
  onDecline: (reservationId: string, party: PartyName, done: () => void) => void
  /** Takes the booking out of the book; the sheet closes when it worked. */
  onDelete: (
    reservationId: string,
    party: PartyName,
    done: () => void,
    money?: MoneyAnswer,
    onAsked?: () => void,
  ) => void
  /** The guests are here (#329); absent where this night or this role cannot seat them. */
  onArrive: ((detail: RvDetailView) => void) | null
  /** Asks the count of a party already sitting. */
  onGuests: ((detail: RvDetailView) => void) | null
  /** They have gone: the spots go back and the table codes close. */
  onFree: ((detail: RvDetailView) => void) | null
  /** Change tables (#331): the party's spots on the plan, tapped on and off, and the swap. */
  onChangeTables: ((detail: RvDetailView) => void) | null
  /** The pay rule this party carries (#334); the write's own permission decides, not the screen. */
  onPayRule: (change: PayRuleChange) => void
  /** The amount a booking's prepayment takes at Confirm (#582); absent: the line is read-only. */
  onPrepaymentAmount?: (change: PrepaymentAmountChange) => void
  /** "Record money…" (#584); absent: the Money line is read-only. */
  onRecordMoney?: (change: MoneyRecordChange) => void
  /** Emails the guest his link to pay the prepayment on (#583); the sheet reads it again. */
  onSendPaymentLink?: (send: PaymentLinkSend) => void
  /** Records the prepayment paid in cash (#583); the sheet reads it again. */
  onPaidInCash?: (payment: CashPayment) => void
  /**
   * "Close as unresolved" (#661): on any night, a past one too, since the 7 days come after the
   * deadline; the offer itself is the owner's.
   */
  onCloseUnresolved?: (close: UnresolvedClose) => void
  onClose: () => void
}) {
  const t = useTranslations('reservations')
  const isMobile = useIsMobile()
  const dateText = useDateText()
  const guests = useGuestsText()
  // undefined while loading; null when the server answered without it (not this venue's any more,
  // or not for this person's role), also after it was shown.
  const [detail, setDetail] = useState<RvDetailView | null | undefined>(undefined)
  // The read broke (no connection, or an error at the server): a retry line, not a sheet that loads
  // for ever. What was already shown stays.
  const [failed, setFailed] = useState(false)
  // Who changed the reservation while this sheet was open, once that has happened.
  const [changedBy, setChangedBy] = useState<WhoView | null>(null)
  const [asking, setAsking] = useState<'cancel' | 'delete' | 'confirm' | 'decline' | 'link' | null>(
    null,
  )
  // Cancel's and Delete's answer to the money question (#584), and whether Do came without one.
  const [moneyAnswer, setMoneyAnswer] = useState<MoneyAnswer | null>(null)
  const [moneyUnanswered, setMoneyUnanswered] = useState(false)
  const ask = (next: 'cancel' | 'delete') => {
    setMoneyAnswer(null)
    setMoneyUnanswered(false)
    setAsking(next)
  }
  // The newest history line the sheet has shown, which is how a change is noticed.
  const seen = useRef<number | null>(null)

  // A failure stands until a read answers, so a poll does not flip the sheet back to "Loading…".
  const load = useCallback(() => {
    void readAttempt(() => reservationDetailAction({ venueId: frame.venueId, reservationId })).then(
      (result) => {
        if (readFailed(result)) {
          setFailed(true)
          return
        }
        setFailed(false)
        const fresh = result.ok ? result.detail : null
        setDetail(fresh)
        const newest = fresh?.history.at(-1)
        if (newest !== undefined) {
          // Only somebody else's change is news: her own write already said itself in its toast,
          // so a line she wrote never raises the notice (S18).
          const theirs =
            seen.current === null
              ? undefined
              : fresh?.history.findLast((line) => line.seq > (seen.current ?? 0) && !line.mine)
          if (theirs !== undefined) setChangedBy(theirs.by)
          seen.current = newest.seq
        }
      },
    )
  }, [frame.venueId, reservationId])
  useEffect(() => load(), [load])

  // Kept current while it is open, as the list behind it is: the sheet is read, never saved, so
  // the fresh version simply replaces what was there and the notice says it changed.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load()
    }, FEED_POLL_MS)
    return () => window.clearInterval(timer)
  }, [load])

  const loading = detail === undefined && !failed
  // Answered and not given (#1257). A read that broke since says that instead, with its retry.
  const notGiven = detail === null && !failed
  const title = detail
    ? (detail.row.name ?? t('no_name'))
    : failed
      ? t('sh_fail_t')
      : notGiven
        ? t('sh_none_t')
        : t('loading')
  const sub = detail
    ? [dateText(detail.day), detail.row.time, guests(detail.row.partySize)]
        .filter((part): part is string => part !== null)
        .join(' · ')
    : ''
  // What this person may do with this booking, drawn or not (a role that may not is told who may).
  const status = detail?.row.status
  const ended = status !== undefined && (ENDED as readonly string[]).includes(status)
  // Each control is its own permission (D212): editing, cancelling, and deleting another's
  // booking or bringing one back (S20 of the 11-18 screen review).
  const isBlock = detail?.row.kind === 'block'
  // A block is changed and lifted with the block permission (D137), not the booking ones.
  const mayEdit =
    detail !== undefined &&
    detail !== null &&
    writable &&
    (isBlock ? frame.can.block || frame.device : frame.can.edit) &&
    !ended
  const mayCancel =
    detail !== undefined &&
    detail !== null &&
    writable &&
    (isBlock ? frame.can.block || frame.device : frame.can.cancel) &&
    (status === 'reserved' || status === 'waiting')
  // An online request is answered (#578) by whoever works tonight's reservations, and on a shared
  // device by the person the PIN names. A role that may not reads who may.
  const isRequest = detail != null && !isBlock && status === 'requested'
  const mayAnswer = isRequest && writable && frame.can.online
  const sayWhoAnswers = isRequest && writable && !mayAnswer
  const mayDelete =
    detail !== undefined &&
    detail !== null &&
    writable &&
    !isBlock &&
    (frame.can.deleteAny || frame.device || (detail.mine && frame.can.take))
  const mayCopy = detail?.row.kind === 'booking' && frame.can.take
  const mayNoShow = writable && frame.can.noShow && status === 'reserved'
  // The door: a party that is coming can be marked present; one that is sitting can be counted
  // and freed. A block is neither (#329).
  const mayArrive =
    detail != null &&
    !isBlock &&
    (status === 'reserved' || status === 'waiting') &&
    onArrive !== null
  const maySeated = detail != null && !isBlock && status === 'seated'
  const mayGuests = maySeated && onGuests !== null
  // Freeing returns the spots and does not end the party (D134), so a party that holds none has
  // nothing to free (R4).
  const mayFree = maySeated && onFree !== null && (detail?.row.spots.length ?? 0) > 0
  // A party still coming or already sitting changes tables; a block, a waiting line (it has no
  // table yet: seating it is the door's) and an ended party do not (#331).
  const mayChangeTables =
    detail != null &&
    !isBlock &&
    writable &&
    (status === 'reserved' || status === 'seated') &&
    onChangeTables !== null
  const party: PartyName = detail?.row.name ?? t('no_name')
  // A party the night's end closed (#332): a shared device asks for the PIN, and a person signed
  // in whose role does not include putting it back reads so.
  const nightClosedIt = detail != null && writable && detail.endedByNightEnd
  const mayPutBack = nightClosedIt && (frame.can.putBack || frame.device)
  // The money still wanted (#583): Send payment link is the primary action (in the Prepayment
  // section), so the footer's own buttons step back. The write's permission
  // decides on the server.
  const mayLink = frame.can.link || frame.device
  const linkFirst =
    detail != null && writable && mayLink && onSendPaymentLink !== undefined
      ? detail.prepaymentOffers.link
      : false
  const sendLink =
    onSendPaymentLink === undefined || !writable
      ? undefined
      : (send: PaymentLinkSend) =>
          onSendPaymentLink({
            ...send,
            done: () => {
              send.done()
              load()
            },
          })
  const paidInCash =
    onPaidInCash === undefined || !writable
      ? undefined
      : (payment: CashPayment) =>
          onPaidInCash({
            ...payment,
            done: () => {
              payment.done()
              load()
            },
          })
  const closeUnresolved =
    onCloseUnresolved === undefined
      ? undefined
      : (close: UnresolvedClose) =>
          onCloseUnresolved({
            ...close,
            done: () => {
              close.done()
              load()
            },
          })
  const body = detail ? (
    <Body
      detail={detail}
      frame={frame}
      changedBy={changedBy}
      sayWhoManages={
        writable &&
        !frame.can.deleteAny &&
        !frame.device &&
        !ended &&
        !isBlock &&
        detail.mine !== true
      }
      busy={busy}
      onPayRule={onPayRule}
      onPrepaymentAmount={
        onPrepaymentAmount === undefined
          ? undefined
          : (change) =>
              onPrepaymentAmount({
                ...change,
                settled: () => {
                  change.settled()
                  load()
                },
              })
      }
      onRecordMoney={
        onRecordMoney === undefined
          ? undefined
          : (change) =>
              onRecordMoney({
                ...change,
                settled: () => {
                  change.settled()
                  load()
                },
              })
      }
      onSendLink={sendLink}
      onCash={paidInCash}
      onCloseUnresolved={closeUnresolved}
      onSettled={load}
    />
  ) : failed ? (
    <ReadFailed
      onRetry={() => {
        setFailed(false)
        load()
      }}
    />
  ) : notGiven ? (
    <FailedBlock text={t('sh_none')} />
  ) : null
  const buttons = (
    <>
      {mayPutBack && detail ? (
        <Button
          type="button"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-put-back"
          onClick={() => onPutBack(detail.row.id, party, load)}
        >
          {t('pb_do')}
        </Button>
      ) : nightClosedIt ? (
        <p className="text-sm text-muted-foreground" data-testid="rv-put-back-who">
          {t('pb_who')}
        </p>
      ) : null}
      {mayArrive && detail && onArrive ? (
        <Button
          type="button"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-sheet-arrive"
          onClick={() => onArrive(detail)}
        >
          {t('d_arrived')}
        </Button>
      ) : null}
      {mayGuests && detail && onGuests ? (
        <Button
          type="button"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-sheet-guests"
          onClick={() => onGuests(detail)}
        >
          {t('d_guests')}
        </Button>
      ) : null}
      {mayAnswer && detail ? (
        <Button
          type="button"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-sheet-confirm"
          onClick={() => setAsking('confirm')}
        >
          {t('rq_confirm')}
        </Button>
      ) : null}
      {mayAnswer && detail ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-sheet-decline"
          onClick={() => setAsking('decline')}
        >
          {t('rq_decline')}
        </Button>
      ) : null}
      {sayWhoAnswers ? (
        <p className="text-sm text-muted-foreground" data-testid="rv-answer-who">
          {t('rq_who')}
        </p>
      ) : null}
      {mayEdit && detail ? (
        <Button
          type="button"
          variant={mayArrive || mayGuests || mayAnswer || linkFirst ? 'outline' : 'default'}
          className={WRAPS}
          disabled={busy}
          data-testid="rv-edit"
          onClick={() => onEdit(detail)}
        >
          {t('bk_edit')}
        </Button>
      ) : null}
      {mayChangeTables && detail && onChangeTables ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-sheet-change-tables"
          onClick={() => onChangeTables(detail)}
        >
          {t('ct_open')}
        </Button>
      ) : null}
      {detail?.phone ? (
        <Button
          asChild
          variant={mayEdit || mayAnswer || linkFirst ? 'outline' : 'default'}
          className={WRAPS}
          data-testid="rv-call"
        >
          <a href={`tel:${detail.phone}`}>
            <PhoneIcon aria-hidden />
            {t('call')}
          </a>
        </Button>
      ) : null}
      {mayCancel ? (
        <Button
          type="button"
          variant="outline"
          className={WRAPS}
          disabled={busy}
          data-testid="rv-cancel"
          onClick={() => ask('cancel')}
        >
          {t('bk_cancel')}
        </Button>
      ) : null}
      {detail && (mayCopy || mayNoShow || mayDelete || mayFree || detail.guestId !== null) ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              className={WRAPS}
              data-testid="rv-more"
              aria-label={t('bk_more')}
            >
              <EllipsisIcon aria-hidden />
              {t('bk_more')}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {detail.guestId === null || !frame.can.guestsSee ? null : (
              <DropdownMenuItem asChild className="min-h-11" data-testid="rv-guest-card">
                <Link
                  href={venuePath(frame.venueId, 'reservations', {
                    view: 'guests',
                    guest: detail.guestId,
                  })}
                >
                  {t('g_card')}
                </Link>
              </DropdownMenuItem>
            )}
            {mayCopy ? (
              <DropdownMenuItem
                className="min-h-11"
                data-testid="rv-copy-open"
                onSelect={() => onCopy(detail)}
              >
                {t('bk_copy')}
              </DropdownMenuItem>
            ) : null}
            {mayNoShow ? (
              <DropdownMenuItem
                className="min-h-11"
                data-testid="rv-noshow"
                onSelect={() => onNoShow(detail.row.id, detail.row.name ?? t('no_name'))}
              >
                {t('bk_noshow')}
              </DropdownMenuItem>
            ) : null}
            {mayFree && onFree ? (
              <DropdownMenuItem
                className="min-h-11"
                data-testid="rv-sheet-free"
                onSelect={() => onFree(detail)}
              >
                {t('d_free')}
              </DropdownMenuItem>
            ) : null}
            {mayDelete ? (
              <DropdownMenuItem
                className="min-h-11"
                data-testid="rv-delete"
                onSelect={() => ask('delete')}
              >
                {t('bk_delete')}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <Button
        type="button"
        variant="outline"
        className="h-12"
        data-testid="rv-close"
        onClick={onClose}
      >
        {t('close')}
      </Button>
    </>
  )

  // A booking with money nobody answered for asks what happens to it, inside the same dialog (#584).
  const money = detail?.money ?? null
  const asksMoney = money !== null && money.returned === 'none'
  /** Do on Cancel or Delete: without an answer the question says so, and nothing is written. */
  const withMoney = (write: (answer: MoneyAnswer | undefined) => void) => () => {
    if (asksMoney && moneyAnswer === null) {
      setMoneyUnanswered(true)
      return
    }
    write(asksMoney && moneyAnswer !== null ? moneyAnswer : undefined)
  }
  /** Refused for money that came on after the read: read again, and the question shows, unanswered. */
  const moneyAsked = () => {
    setMoneyAnswer(null)
    setMoneyUnanswered(true)
    load()
  }
  const question =
    asksMoney && detail ? (
      <MoneyQuestion
        money={money}
        reservationId={detail.row.id}
        answer={moneyAnswer}
        problem={moneyUnanswered}
        busy={busy}
        onAnswer={(answer) => {
          setMoneyAnswer(answer)
          setMoneyUnanswered(false)
        }}
      />
    ) : null

  const confirmation =
    asking === null || detail === null || detail === undefined ? null : asking === 'confirm' ? (
      <ConfirmRequestDialog
        frame={frame}
        detail={detail}
        busy={busy}
        onClose={() => setAsking(null)}
        {...(sendLink !== undefined && mayLink ? { onSendLink: () => setAsking('link') } : {})}
        onConfirm={(spotIds, refusal) =>
          onConfirm(detail.row.id, party, spotIds, refusal, () => {
            setAsking(null)
            load()
          })
        }
      />
    ) : asking === 'link' ? (
      sendLink === undefined ? null : (
        <PaymentLinkDialog
          detail={detail}
          busy={busy}
          onSendLink={sendLink}
          onClose={() => setAsking(null)}
        />
      )
    ) : asking === 'decline' ? (
      <ConfirmDialog
        testId="rv-decline-dialog"
        title={t('rq_decline_t', { name: party })}
        body={
          detail.email === null || detail.email === ''
            ? t('rq_decline_b_none')
            : t('rq_decline_b', { name: party })
        }
        doLabel={t('rq_decline')}
        keepLabel={t('rq_decline_keep')}
        busy={busy}
        onKeep={() => setAsking(null)}
        onDo={() =>
          onDecline(detail.row.id, party, () => {
            setAsking(null)
            load()
          })
        }
      />
    ) : asking === 'cancel' ? (
      <ConfirmDialog
        testId="rv-cancel-dialog"
        title={t('bk_cancel_t', { party })}
        body={t('bk_cancel_b')}
        doLabel={t('bk_cancel')}
        keepLabel={t('bk_keep')}
        busy={busy}
        onKeep={() => setAsking(null)}
        onDo={withMoney((answer) =>
          onCancel(
            detail.row.id,
            party,
            () => {
              setAsking(null)
              load()
            },
            answer,
            moneyAsked,
          ),
        )}
      >
        {question}
      </ConfirmDialog>
    ) : (
      <ConfirmDialog
        testId="rv-delete-dialog"
        title={t('bk_delete_t', { party })}
        body={t('bk_delete_b')}
        doLabel={t('bk_delete_do')}
        keepLabel={t('bk_keep')}
        busy={busy}
        onKeep={() => setAsking(null)}
        onDo={withMoney((answer) =>
          onDelete(
            detail.row.id,
            party,
            () => {
              setAsking(null)
              onClose()
            },
            answer,
            moneyAsked,
          ),
        )}
      >
        {question}
      </ConfirmDialog>
    )

  return (
    <>
      {isMobile ? (
        <Drawer open onOpenChange={(open) => !open && onClose()}>
          <DrawerContent data-testid="rv-sheet" aria-busy={loading}>
            <DrawerHeader>
              <DrawerTitle className="[overflow-wrap:anywhere]">{title}</DrawerTitle>
              <DrawerDescription>{sub}</DrawerDescription>
            </DrawerHeader>
            {body}
            <DrawerFooter>{buttons}</DrawerFooter>
          </DrawerContent>
        </Drawer>
      ) : (
        <Sheet open onOpenChange={(open) => !open && onClose()}>
          <SheetContent data-testid="rv-sheet" aria-busy={loading}>
            <SheetHeader>
              <SheetTitle className="[overflow-wrap:anywhere]">{title}</SheetTitle>
              <SheetDescription>{sub}</SheetDescription>
            </SheetHeader>
            {body}
            <SheetFooter>{buttons}</SheetFooter>
          </SheetContent>
        </Sheet>
      )}
      {confirmation}
    </>
  )
}
