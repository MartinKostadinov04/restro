'use client'

// "Earlier uploads" (D208): what was filled in from a file on this menu in the days it can still be
// undone, with Undo on each.
import { useFormatter, useTranslations } from 'next-intl'

import type { FillRunView } from '@/server/fill/actions'

import type { UndoState } from './run'
import { Undo } from './undo'

export function EarlierUploads({
  runs,
  timeZone,
  undos,
  onUndo,
}: {
  runs: readonly FillRunView[]
  timeZone: string
  undos: ReadonlyMap<string, UndoState>
  onUndo: (runId: string) => void
}) {
  const t = useTranslations('fill')
  const format = useFormatter()
  if (runs.length === 0) return null
  const undoable = runs.filter((run) => !run.undone).length

  return (
    <section aria-labelledby="fill-uploads" className="space-y-2" data-testid="fill-uploads">
      <h2 id="fill-uploads" className="text-base font-semibold">
        {t('uploads')}
      </h2>
      {undoable >= 2 ? <p className="text-sm text-muted-foreground">{t('uploadsOrder')}</p> : null}
      <ul className="divide-y rounded-lg border bg-card">
        {runs.map((run) => {
          const state = undos.get(run.runId)
          const id = `fill-run-${run.runId}`
          return (
            <li key={run.runId} className="flex flex-wrap items-center justify-between gap-2 p-3">
              <p id={id} className="min-w-0 text-sm [overflow-wrap:anywhere]">
                {t('uploadRow', {
                  when: format.dateTime(new Date(run.at), {
                    day: 'numeric',
                    month: 'short',
                    hour: '2-digit',
                    minute: '2-digit',
                    timeZone,
                  }),
                  who: run.byRestroTeam ? t('uploadByTeam') : (run.by ?? '—'),
                  count: run.items,
                })}
                {run.sections > 0 ? ` · ${t('sections', { count: run.sections })}` : null}
              </p>
              {run.undone && state === undefined ? (
                <span className="text-sm text-muted-foreground">{t('uploadUndone')}</span>
              ) : (
                <Undo
                  state={state}
                  total={run.items + run.sections}
                  describedBy={id}
                  onUndo={() => onUndo(run.runId)}
                />
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
