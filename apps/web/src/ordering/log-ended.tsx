'use client'

// What the Log says between a stop and the payments it ended (#1290): the payments under the stop's
// line, read when it is unfolded, and the line under an ended payment that says why and leads back.
import { useTranslations } from 'next-intl'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'

import { logEndedAction } from '@/server/tonight/night-actions'
import type { LogLineView } from '@/server/tonight/night-view'
import { readAttempt, readFailed } from '@/service/read-attempt'
import { FailedBlock, ReadFailed, RowsSkeleton } from '@/service/tab-parts'

/**
 * The payments one stop ended. Read again when the stop's count changes while it is open, so the
 * list keeps saying what the line says; what was already shown stays while it is read again.
 */
export function EndedPayments({
  venueId,
  seq,
  counted,
  children,
}: {
  venueId: string
  /** The stop's entry. */
  seq: number
  /** What the stop's line counts now, as one text: a change reads the list again. */
  counted: string
  /** One payment's line. */
  children: (line: LogLineView) => ReactNode
}) {
  const t = useTranslations('tonight')
  /** Undefined until the first answer; null when the server answered and did not give it. */
  const [rows, setRows] = useState<readonly LogLineView[] | null | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const latest = useRef(0)

  const load = useCallback(() => {
    const mine = ++latest.current
    setFailed(false)
    void readAttempt(() => logEndedAction({ venueId, seq })).then((result) => {
      // Closed, or asked again since: an older answer never replaces a newer one.
      if (mine !== latest.current) return
      if (readFailed(result)) setFailed(true)
      else setRows(result.ok ? result.rows : null)
    })
  }, [venueId, seq])
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new count reads the list again
  useEffect(() => {
    load()
    return () => {
      latest.current += 1
    }
  }, [load, counted])

  if (failed) return <ReadFailed onRetry={load} />
  if (rows === undefined) {
    return (
      <div aria-busy className="p-3">
        <RowsSkeleton rows={2} />
      </div>
    )
  }
  if (rows === null) return <FailedBlock text={t('sh_none')} />
  return (
    <ul className="divide-y bg-muted/40" data-testid="log-ended-list">
      {rows.map((line) => (
        <li key={line.seq} data-testid="log-ended-line" data-kind={line.kind}>
          {children(line)}
        </li>
      ))}
    </ul>
  )
}
