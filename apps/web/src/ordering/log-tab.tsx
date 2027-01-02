'use client'

// Tonight, screen 3: the Log (#86; plan `docs/deliverables/2026-10-27-tonight-log-plan.md`), only
// for whoever holds `records.log`. One line per entry, newest first, for any service day the Log
// still holds: the time, one sentence, the table and the reference where there are some, and who.
// It only reads; nothing is answered here. No state colours. A line about a sent order or a payment
// opens its sheet and carries a chevron; any other line does nothing and carries none. A sent order
// is one row with its latest step, its older steps folded under it (S15, `log-groups.ts`); a row
// stays unfolded while new steps arrive. Search and the Kind filter cover the whole day, not only
// the lines loaded. A line that stopped payments (#1290) says how many it ended and unfolds them;
// an ended payment says why and leads back to that line, on the night it belongs to.
import { venuePath } from '@restro/core'
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  ListFilterIcon,
} from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { type ReactNode, useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { changesUrl } from '@/hooks/use-timed-refresh'
import { logAction } from '@/server/tonight/night-actions'
import type { Frame, LogLineView, LogView } from '@/server/tonight/night-view'
import { teamCodes } from '@/service/connection-reason'
import { DayPicker } from '@/service/day-picker'
import { useLiveFeed } from '@/service/live-feed'
import {
  endedText,
  endingTexts,
  logSentence,
  type Say,
  type SentenceContext,
  whyText,
} from '@/service/log-sentence'
import { useMoney } from '@/service/money'
import { paymentStateWords } from '@/service/payment-state-words'
import {
  FailedBlock,
  NewLine,
  NothingHere,
  RowsSkeleton,
  ShowEarlier,
  TabHeading,
} from '@/service/tab-parts'
import { useWho } from '@/service/who'
import { EndedPayments } from './log-ended'
import { LogExport } from './log-export'
import { foldOrderSteps, stepOf } from './log-groups'
import { PAGE } from './pages'
import { PaymentSheet } from './payment-sheet'
import { RunProvider } from './run'
import { SearchField, useDebounced } from './search-field'
import { SentOrderSheet } from './sent-sheet'
import { useTableName } from './table-name'

/** The Kind filter's choices (plan §8): "All", then the four groups. */
const GROUPS = [
  ['all', 'lg_k_all'],
  ['orders', 'lg_k_orders'],
  ['money', 'lg_k_money'],
  ['pauses', 'lg_k_pauses'],
  ['settings', 'lg_k_settings'],
] as const

/** The most lines one read gives (`MAX_ROWS` in the service read side). */
const MOST = 2000

/** A line's row on the page, for the "Why" that leads to it. */
const rowId = (seq: number) => `log-${seq}`
/** What an unfolded stop is remembered by, beside the sent orders' and payments' own ids. */
const stopKey = (seq: number) => `stop:${seq}`

function Content({
  initial,
  frame,
  mark,
  entry,
}: {
  initial: LogView
  frame: Frame
  mark: string | null
  entry: number | null
}) {
  const t = useTranslations('tonight')
  const say: Say = (key, values) => t(key as never, values as never)
  const money = useMoney()
  const tableName = useTableName()
  const who = useWho()
  const [text, setText] = useState('')
  const search = useDebounced(text.trim(), 250)
  const [group, setGroup] = useState<(typeof GROUPS)[number][0]>('all')
  const [limit, setLimit] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)
  const [payment, setPayment] = useState<string | null>(null)
  /**
   * What is open, so a new step keeps it open: the sent orders and payments whose steps show, by
   * their id, and the stops whose payments show (`stopKey`).
   */
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(
    new Set(entry === null ? [] : [stopKey(entry)]),
  )
  /** The line a "Why" opened: the list reads down to it, however far back in the night it is. */
  const [reach, setReach] = useState(entry)
  /** The same line until the page has shown it. */
  const [target, setTarget] = useState(entry)
  /** The line a "Why" led to, marked until the person moves on: a tap draws no focus ring. */
  const [ledTo, setLedTo] = useState<number | null>(null)
  const day = initial.day

  const feed = useLiveFeed<LogView>({
    initial,
    ask: { url: changesUrl(frame.venueId, 'tonight'), drawn: mark },
    query: [search, group, limit, reach],
    // A night that is over has nothing new to come.
    live: initial.today,
    keysOf: (view) => view.rows.map((row) => row.seq),
    refresh: (shown, latest) => ({
      ...latest,
      rows: shown.rows.map((row) => latest.rows.find((fresh) => fresh.seq === row.seq) ?? row),
    }),
    load: async () => {
      const result = await logAction({
        venueId: frame.venueId,
        day,
        search,
        ...(group === 'all' ? {} : { group }),
        limit,
        ...(reach === null ? {} : { reach }),
      })
      return result.ok ? result.log : null
    },
  })
  const { shown } = feed

  // Bring the line a "Why" opened into sight and put the keyboard on it, once it is drawn.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new list may hold the line
  useEffect(() => {
    if (target === null) return
    const row = document.getElementById(rowId(target))
    if (row === null) return
    row.scrollIntoView({ block: 'center' })
    row.focus({ preventScroll: true })
    setLedTo(target)
    setTarget(null)
  }, [target, shown])

  // A Log that could not load takes the lines away with no blur: the mark goes with them.
  useEffect(() => {
    if (feed.failed) setLedTo(null)
  }, [feed.failed])

  /** Shows a line of the night on the screen: whatever hides it is cleared first. */
  const showEntry = (seq: number) => {
    setText('')
    setGroup('all')
    setReach(seq)
    setUnfolded((before) => new Set(before).add(stopKey(seq)))
    setTarget(seq)
  }

  const toggle = (key: string) =>
    setUnfolded((before) => {
      const next = new Set(before)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  const context: SentenceContext = {
    say,
    table: (l) => (l.table === null ? t('lg_no_table') : tableName(l.table, l.numbered)),
    who,
    money: (minor) => money(minor, frame.currency),
    source: frame.source,
    paymentStates: paymentStateWords(say),
  }
  const sentence = (line: LogLineView): string | null => logSentence(line, context)

  const body = (() => {
    if (feed.failed) return <FailedBlock text={t('lg_fail')} />
    if (shown.rows.length === 0 && feed.loading) return <RowsSkeleton />
    if (shown.rows.length === 0) {
      return <NothingHere text={t('lg_empty')} />
    }
    /** Who and where, under a line's sentence: the table, the reference and the person. */
    const meta = (line: LogLineView) => (
      <span className="flex flex-wrap items-baseline gap-x-1.5 text-sm text-muted-foreground">
        {[
          line.date === undefined ? null : <span key="date">{line.date}</span>,
          line.table === null ? null : (
            <span key="table" className="[overflow-wrap:anywhere]">
              {tableName(line.table, line.numbered)}
            </span>
          ),
          line.reference === null ? null : (
            <span key="reference" className="font-mono font-medium text-foreground">
              {line.reference}
            </span>
          ),
          <span key="who">{who(line.by)}</span>,
        ]
          .filter((part) => part !== null)
          .flatMap((part, index) => [
            index === 0 ? null : (
              <span key={`dot${part.key}`} aria-hidden>
                ·
              </span>
            ),
            part,
          ])}
      </span>
    )
    /** How and why a payment ended, under its sentence (#1290): lines of the row, no links. */
    const ending = (line: LogLineView) => {
      const texts = endingTexts(line, context)
      return texts.length === 0 ? null : (
        <span
          className="block text-sm text-muted-foreground [overflow-wrap:anywhere]"
          data-testid="log-ending"
        >
          {texts.map((text, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two cards may read the same
            <span key={index} className="block">
              {text}
            </span>
          ))}
        </span>
      )
    }
    /**
     * Why a payment ended, leading to the line that ended it, on that line's own night. It starts
     * inside the row's bottom padding (`indent` pulls it up by as much), so it reads as part of
     * the row and still has a full target.
     */
    const why = (line: LogLineView, indent: string) => {
      const words = whyText(line, say)
      if (line.why === undefined || words === null) return null
      const { seq, day: stopDay } = line.why
      return (
        <Link
          href={venuePath(frame.venueId, 'tonight', {
            view: 'log',
            day: stopDay,
            entry: String(seq),
          })}
          scroll={false}
          className={`relative flex min-h-11 pt-1 pr-3 pb-3 text-sm text-muted-foreground underline underline-offset-2 outline-none [overflow-wrap:anywhere] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring ${indent}`}
          data-testid="log-why"
          onClick={(event) => {
            // Another night is another page; so is a new tab asked for with a key.
            if (stopDay !== day) return
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            showEntry(seq)
          }}
        >
          {words}
        </Link>
      )
    }
    /** A line as a row: a button where it opens a sheet, plain text where it does not. */
    const rowOf = (line: LogLineView, words: string, more: ReactNode, indent = 'p-3') => {
      // A payment's sheet asks its own permission; a sent order's opens to whoever reads the Log.
      const opens = line.sentOrderId ?? (frame.can.openPayment ? line.paymentId : null)
      const ended = endedText(line, say)
      const content = (
        <>
          <span className="w-12 shrink-0 text-sm tabular-nums text-muted-foreground">
            {line.time}
          </span>
          <span className="min-w-0 flex-1 space-y-0.5">
            <span className="block text-sm [overflow-wrap:anywhere]">
              {words}
              {more}
            </span>
            {ended === null ? null : (
              <span
                className="block text-sm text-muted-foreground [overflow-wrap:anywhere]"
                data-testid="log-stop-ended"
              >
                <span className="block">{ended.count}</span>
                <span className="block">{ended.parts}</span>
              </span>
            )}
            {line.stop?.payingPaused === true ? (
              <span className="block text-sm text-muted-foreground" data-testid="log-stop-paused">
                {t('lg_stop_paused')}
              </span>
            ) : null}
            {ending(line)}
            {meta(line)}
            {teamCodes(line.failure) === null ? null : (
              // Restro's team only: the read leaves the codes out for everyone else.
              <span
                className="block font-mono text-xs text-muted-foreground"
                data-testid="log-failure-codes"
              >
                {teamCodes(line.failure)}
              </span>
            )}
          </span>
          {opens === null ? null : (
            <ChevronRightIcon
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
          )}
        </>
      )
      return opens === null ? (
        <div className={`flex min-h-11 flex-1 items-start gap-3 ${indent}`}>{content}</div>
      ) : (
        <button
          type="button"
          data-row
          className={`flex min-h-11 w-full min-w-0 flex-1 items-start gap-3 text-left outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring in-data-with-why:focus-visible:ring-0 ${indent}`}
          onClick={() => (line.sentOrderId === null ? setPayment(opens) : setOpen(opens))}
        >
          {content}
        </button>
      )
    }
    return (
      <ul className="divide-y rounded-lg border" data-testid="log-list">
        {/* Only lines with a sentence are folded, so a sent order's row always heads with one. */}
        {foldOrderSteps(shown.rows.filter((each) => sentence(each) !== null)).map(
          ({ line, steps }) => {
            const words = sentence(line)
            if (words === null) return null
            const order = stepOf(line)
            // What the row unfolds: a sent order's or payment's older steps, or a stop's payments.
            const ended = line.stop?.ended ?? null
            const folds = steps.length > 0 ? order : ended === null ? null : stopKey(line.seq)
            const expanded = folds !== null && unfolded.has(folds)
            const row = rowOf(
              line,
              words,
              steps.length === 0 ? null : (
                <span className="text-muted-foreground" data-testid="log-steps-count">
                  {` · ${t('lg_steps', { n: steps.length + 1 })}`}
                </span>
              ),
            )
            return (
              <li
                key={line.seq}
                id={rowId(line.seq)}
                tabIndex={-1}
                className="outline-none focus-visible:ring-2 focus-visible:ring-ring data-led-to:ring-2 data-led-to:ring-ring"
                data-testid="log-line"
                data-kind={line.kind}
                data-led-to={ledTo === line.seq || undefined}
                onBlur={(event) => {
                  // Still the page's focused element when only the window lost the keyboard.
                  if (document.activeElement !== event.currentTarget) setLedTo(null)
                }}
              >
                {/* A row with a "Why" is grey, and has the keyboard's ring, as one: its "Why" included. */}
                <div
                  data-with-why={line.why === undefined ? undefined : true}
                  className={
                    line.why === undefined
                      ? undefined
                      : 'transition-colors has-[[data-row]:focus-visible]:ring-2 has-[[data-row]:focus-visible]:ring-ring [@media(hover:hover)]:has-[[data-row]:hover]:bg-accent'
                  }
                >
                  {folds === null ? (
                    row
                  ) : (
                    <div className="flex items-start">
                      {row}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="m-0.5 size-11 shrink-0"
                        aria-expanded={expanded}
                        aria-label={t(expanded ? 'lg_steps_hide' : 'lg_steps_show')}
                        data-testid="log-steps-toggle"
                        onClick={() => toggle(folds)}
                      >
                        {expanded ? <ChevronUpIcon aria-hidden /> : <ChevronDownIcon aria-hidden />}
                      </Button>
                    </div>
                  )}
                  {why(line, '-mt-3 pl-18')}
                </div>
                {expanded && steps.length > 0 ? (
                  <ul className="border-t bg-muted/40" data-testid="log-steps">
                    {steps.map((step) => (
                      <li key={step.seq} data-testid="log-step">
                        <div className="flex items-start gap-3 py-2 pr-3 pl-6">
                          <span className="w-12 shrink-0 text-sm tabular-nums text-muted-foreground">
                            {step.time}
                          </span>
                          <span className="min-w-0 flex-1 space-y-0.5">
                            <span className="block text-sm [overflow-wrap:anywhere]">
                              {sentence(step)}
                            </span>
                            {ending(step)}
                            {meta(step)}
                          </span>
                        </div>
                        {why(step, '-mt-2 pl-21')}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {expanded && ended !== null ? (
                  <div className="border-t">
                    <EndedPayments
                      venueId={frame.venueId}
                      seq={line.seq}
                      counted={JSON.stringify(ended)}
                    >
                      {(payment) => rowOf(payment, sentence(payment) ?? '', null, 'py-2 pr-3 pl-6')}
                    </EndedPayments>
                  </div>
                ) : null}
              </li>
            )
          },
        )}
      </ul>
    )
  })()

  const kindLabel = t(GROUPS.find(([value]) => value === group)?.[1] ?? 'lg_k_all')

  return (
    <div className="space-y-4" data-testid="tonight-log">
      <TabHeading name={t('tab_log')} />
      <div className="flex flex-wrap items-center gap-2">
        <SearchField
          value={text}
          label={t('lg_search')}
          onChange={(value) => {
            setText(value)
            setLimit(PAGE)
          }}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="h-11" data-testid="kind-button">
              <ListFilterIcon aria-hidden />
              {t('lg_kind', { kind: kindLabel })}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {GROUPS.map(([value, key]) => (
              <DropdownMenuItem
                key={value}
                className="min-h-11"
                data-testid={`kind-${value}`}
                onSelect={() => {
                  setGroup(value)
                  setLimit(PAGE)
                }}
              >
                <CheckIcon aria-hidden className={group === value ? '' : 'invisible'} />
                {t(key)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DayPicker day={day} today={frame.today} days={shown.days} />
        {frame.canExport ? <LogExport venueId={frame.venueId} today={frame.today} /> : null}
      </div>
      {initial.today ? null : (
        <p className="text-sm text-muted-foreground" data-testid="log-kept">
          {t('lg_kept')}
        </p>
      )}
      <div aria-busy={feed.loading} className="space-y-2">
        <NewLine k={feed.fresh} onShow={feed.show} />
        {body}
        {shown.hasMore && !feed.failed ? (
          <ShowEarlier
            onClick={() =>
              // From what shows: a list read down to one line may already hold more than a page.
              setLimit((before) => Math.min(Math.max(before, shown.rows.length) + PAGE, MOST))
            }
          />
        ) : null}
      </div>
      {payment === null ? null : (
        <PaymentSheet frame={frame} paymentId={payment} onClose={() => setPayment(null)} />
      )}
      {open === null ? null : (
        <SentOrderSheet
          frame={frame}
          sentOrderId={open}
          onClose={() => setOpen(null)}
          onChanged={feed.reload}
        />
      )}
    </div>
  )
}

/**
 * The Log of one night, for a venue. Keyed by the day and the line it opens on at the call site, so
 * a new one starts clean.
 */
export function LogTab({
  initial,
  frame,
  mark,
  entry = null,
}: {
  initial: LogView
  frame: Frame
  /** The line to open on, by its number (`?entry=`): the stop a payment's "Why" leads to. */
  entry?: number | null
  /** The mark made before `initial` was read (#1203). */
  mark: string | null
}) {
  return (
    <RunProvider asks={frame.asks} device={frame.device} source={frame.source}>
      <Content initial={initial} frame={frame} mark={mark} entry={entry} />
    </RunProvider>
  )
}
