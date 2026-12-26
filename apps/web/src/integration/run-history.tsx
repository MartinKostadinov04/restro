'use client'

// The run history of an instance or of one venue (D82), collapsed: one line shows the last run, and
// the list of the latest 20 opens under a button (Martin: no long scroll). A row shows what ran,
// for which venue (the instance's history only: a venue's own history is all one venue), when (the
// given clock), how long, how it ended and its counters; it opens to the notes of the run (what it
// skipped and why, or the error) and the writes `apply()` refused (the field and the reason, never
// an id from the system). Runs recorded before structured details existed show their text instead.
// A run that writes its notes as codes (the floor read, #942) is worded here in the reader's
// language; a held run says what it held back, in tables for a table read and items otherwise.
//
// What a run is called comes from the system's connector (`connectors.<kind>.runKinds`); only the
// neutral kinds are named here.
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDashedIcon,
  HistoryIcon,
  Loader2Icon,
  XCircleIcon,
} from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useState } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import type { RunView } from '@/server/integration/view'

import {
  deletionCheckSkipped,
  isKnownNoteCode,
  isKnownRefusalCode,
  listedCounters,
  runDurationMs,
  splitDuration,
} from './format'
import { useMoment } from './use-moment'

const STATUS_BADGE = {
  queued: { variant: 'secondary', icon: CircleDashedIcon },
  running: { variant: 'info', icon: Loader2Icon },
  completed: { variant: 'success', icon: CheckCircle2Icon },
  failed: { variant: 'danger', icon: XCircleIcon },
} as const

/**
 * Runs of kinds the platform names itself (every other kind is named by the system's connector).
 * They read a venue's tables, not its menu: a venue's Menu source card never sums up with one.
 */
const TABLE_RUN_KINDS: readonly string[] = ['places_read', 'floor_read']

interface HistoryProps {
  readonly runs: readonly RunView[]
  /** The clock the times are shown in. */
  readonly timeZone: string
  /** The connector kind of the instance the runs belong to: names the runs. */
  readonly connector: string
  /** The connector's name for the system (`{source}`). */
  readonly source: string
  /** Name the venue of each run (the instance's history); a venue's own history leaves it out. */
  readonly showVenue: boolean
  /**
   * What the one line sums up: the latest run of any kind (the instance's history), or the latest
   * menu run (a venue's Menu source card, which says beside it when the menu was last synced).
   */
  readonly summary?: 'latest' | 'menu'
}

/** The words for a kind of run: a neutral one, else the connector's, else "Other". */
function useRunKindLabel(connector: string): (kind: string) => string {
  const t = useTranslations('integration.history')
  const connectors = useTranslations('connectors')
  return (kind) => {
    if (TABLE_RUN_KINDS.includes(kind)) return t(`kind.${kind}`)
    const key = `${connector}.runKinds.${kind}`
    return connectors.has(key) ? connectors(key) : t('kind.other')
  }
}

function RunRow({
  run,
  timeZone,
  connector,
  source,
  showVenue,
}: { run: RunView } & Omit<HistoryProps, 'runs' | 'summary'>) {
  const t = useTranslations('integration.history')
  const kindLabel = useRunKindLabel(connector)
  const moment = useMoment(timeZone)
  const [open, setOpen] = useState(false)
  const started = moment(run.startedAt)
  const duration = runDurationMs(run)
  const split = duration === null ? null : splitDuration(duration)
  const badge = STATUS_BADGE[run.status]
  const Icon = badge.icon
  const counters = listedCounters(run.counters)
  const skipped = deletionCheckSkipped(run)
  // A held pull skipped its deletion check too; the more specific badge says it.
  const absenceHeld = run.details?.absenceHeld
  // A full menu read also reads the tables; their hold is kept apart from the menu's (#1157).
  const tablesHeld = run.details?.tablesHeld
  const held = absenceHeld !== undefined || tablesHeld !== undefined
  // A table read holds tables back, a menu read items (#942).
  const heldOf = TABLE_RUN_KINDS.includes(run.kind) ? 'tables' : 'items'
  // A read adopted as read although it changed the menu a lot (D191): counts only, never an item.
  const changedALot = run.details?.menuChangedALot
  const textNotes = run.details ? run.details.notes : run.errorSummary ? [run.errorSummary] : []
  // Coded notes are worded here, never shown as codes (#942).
  const codedNotes = (run.details?.noteCodes ?? []).map((note) =>
    isKnownNoteCode(note.code)
      ? t(`noteCodes.${note.code}`, { count: note.count ?? 0, source })
      : t('noteCodes.other'),
  )
  const notes = [...codedNotes, ...textNotes]
  const refused = run.details?.refused ?? []
  const label = started ?? t('status.queued')

  return (
    <li className="grid gap-2 py-3" data-testid="run-row" data-status={run.status}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-expanded={open}
          aria-label={t(open ? 'details.hide' : 'details.show', { when: label })}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
        </Button>
        <span className="min-w-32 text-sm font-medium">{kindLabel(run.kind)}</span>
        {showVenue ? (
          <span className="min-w-28 text-sm text-muted-foreground" data-testid="run-venue">
            {run.venue?.name ?? '—'}
          </span>
        ) : null}
        <span className="text-sm text-muted-foreground" data-testid="run-started">
          {started ?? '—'}
        </span>
        <span className="text-sm text-muted-foreground" data-testid="run-duration">
          {split === null
            ? t('duration.none')
            : split.minutes > 0
              ? t('duration.minutes', split)
              : t('duration.seconds', { seconds: split.seconds })}
        </span>
        <Badge variant={badge.variant} data-testid="run-status">
          <Icon aria-hidden className={run.status === 'running' ? 'animate-spin' : undefined} />
          {t(`status.${run.status}`)}
        </Badge>
        {held ? (
          <Badge variant="warning" data-testid="run-held">
            {t('held')}
          </Badge>
        ) : changedALot !== undefined ? (
          <Badge variant="warning" data-testid="run-changed-a-lot">
            {t('changedALot')}
          </Badge>
        ) : skipped ? (
          <Badge variant="warning" data-testid="run-deletion-skipped">
            {t('deletionSkipped')}
          </Badge>
        ) : null}
      </div>

      {counters.length > 0 ? (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 ps-8 text-xs" data-testid="run-counters">
          {counters.map(({ key, value }) => (
            <div key={key} className="flex gap-1">
              <dt className="text-muted-foreground">{t(`counters.${key}`, { source })}</dt>
              <dd className="font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}

      {open ? (
        <div className="grid gap-3 ps-8 text-sm" data-testid="run-details">
          {absenceHeld !== undefined ? (
            <p data-testid="run-held-line" data-held-of={heldOf}>
              {t(`heldLine.${heldOf}.${absenceHeld.reason}`, {
                wouldHide: absenceHeld.wouldHide,
                active: absenceHeld.active,
                source,
              })}
            </p>
          ) : null}
          {tablesHeld !== undefined ? (
            <p data-testid="run-held-line" data-held-of="tables">
              {t(`heldLine.tables.${tablesHeld.reason}`, {
                wouldHide: tablesHeld.wouldHide,
                active: tablesHeld.active,
                source,
              })}
            </p>
          ) : null}
          {changedALot !== undefined ? (
            <p data-testid="run-changed-a-lot-line">{t('changedALotLine', { ...changedALot })}</p>
          ) : null}
          {notes.length > 0 ? (
            <div>
              <p className="mb-1 font-medium">{t('details.notes')}</p>
              <ul className="list-disc ps-5 text-muted-foreground">
                {notes.map((note, index) => (
                  // The same words may repeat (an unknown code twice): the position is the key.
                  // biome-ignore lint/suspicious/noArrayIndexKey: a list that never reorders
                  <li key={index} data-testid="run-note">
                    {note}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {refused.length > 0 ? (
            <div>
              <p className="mb-1 font-medium">{t('details.refused')}</p>
              <table className="w-full text-start text-xs">
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="py-1 pe-3 text-start font-medium">{t('details.field')}</th>
                    <th className="py-1 text-start font-medium">{t('details.reason')}</th>
                  </tr>
                </thead>
                <tbody>
                  {refused.map((entry, index) => (
                    // Refusals repeat (many items, one field, one reason): the position is the key.
                    // biome-ignore lint/suspicious/noArrayIndexKey: a list that never reorders
                    <tr key={index} className="border-t" data-testid="refused-write">
                      <td className="py-1 pe-3 align-top">
                        {entry.fieldKey ? (
                          <code className="font-mono">{entry.fieldKey}</code>
                        ) : (
                          t('details.noField')
                        )}
                      </td>
                      <td className="py-1 align-top">
                        {isKnownRefusalCode(entry.code) ? (
                          t(`refusedCodes.${entry.code}`, { source })
                        ) : (
                          <>
                            {t('details.refusedFallback')}{' '}
                            <code className="font-mono">{entry.code}</code>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {notes.length === 0 &&
          refused.length === 0 &&
          changedALot === undefined &&
          absenceHeld === undefined &&
          tablesHeld === undefined ? (
            <p className="text-muted-foreground">{t('details.nothing')}</p>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

export function RunHistory({
  runs,
  timeZone,
  connector,
  source,
  showVenue,
  summary = 'latest',
}: HistoryProps) {
  const t = useTranslations('integration.history')
  const kindLabel = useRunKindLabel(connector)
  const moment = useMoment(timeZone)
  const [open, setOpen] = useState(false)
  // A table read is not a menu sync: summed up on the venue's card it would sit under "Not synced
  // yet" as if it were one (screen review 2026-11-18, S4). It stays in the list.
  const last =
    summary === 'menu' ? runs.find((run) => !TABLE_RUN_KINDS.includes(run.kind)) : runs[0]

  if (runs.length === 0) {
    return (
      // One line, like the collapsed history: nothing to open yet.
      <p
        className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground"
        data-testid="history-empty"
      >
        <HistoryIcon aria-hidden className="size-4 shrink-0" />
        <span className="font-medium text-foreground">{t('empty.title')}</span>
        <span>{t('empty.description')}</span>
      </p>
    )
  }

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="history">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {last === undefined ? (
          <span />
        ) : (
          <p className="text-sm text-muted-foreground" data-testid="history-last">
            {t('last', {
              kind: kindLabel(last.kind),
              status: t(`status.${last.status}`),
              when: moment(last.startedAt) ?? '—',
            })}
          </p>
        )}
        <CollapsibleTrigger asChild>
          {/* Wider than a 320 px phone's column in Bulgarian: the label wraps. */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-auto min-h-8 max-w-full shrink py-1 whitespace-normal phone:h-auto phone:min-h-11"
            data-testid="history-toggle"
          >
            {open ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
            {open ? t('hide') : t('show', { count: runs.length })}
          </Button>
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <ul className="mt-2 divide-y" data-testid="run-history">
          {runs.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              timeZone={timeZone}
              connector={connector}
              source={source}
              showVenue={showVenue}
            />
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  )
}
