'use client'

// Save waiting for its pictures (D208, #1224): the count, and, when one failed or nothing moved for
// ten minutes, "Try again" or save without the items whose pictures aren't ready. Nothing has been
// written yet, so Cancel throws everything away.
import { useTranslations } from 'next-intl'
import { useEffect, useRef } from 'react'

import { Button } from '@/components/ui/button'

export interface PictureWaitProps {
  readonly ready: number
  readonly total: number
  /** null = still going; else the pictures that are not ready, and why those that failed did. */
  readonly stuck: {
    readonly files: readonly string[]
    readonly failed: readonly { readonly file: string; readonly reason: string }[]
  } | null
  readonly onRetry: () => void
  readonly onWithout: () => void
  readonly onCancel: () => void
}

export function PictureWait({
  ready,
  total,
  stuck,
  onRetry,
  onWithout,
  onCancel,
}: PictureWaitProps) {
  const t = useTranslations('fill')
  const heading = useRef<HTMLHeadingElement>(null)
  const isStuck = stuck !== null
  // Save, and "Try again", are gone once pressed: the focus goes to what they started.
  useEffect(() => {
    if (!isStuck) heading.current?.focus()
  }, [isStuck])

  return (
    <section
      aria-labelledby="fill-waiting"
      className="space-y-3 rounded-lg border bg-card p-4 [overflow-wrap:anywhere]"
      data-testid="fill-waiting"
    >
      <h2
        id="fill-waiting"
        ref={heading}
        tabIndex={-1}
        aria-live="polite"
        className="text-base font-semibold"
      >
        {t('ready', { ready, total })}
      </h2>
      <progress
        max={total}
        value={ready}
        aria-labelledby="fill-waiting"
        className="h-2 w-full accent-info"
      />
      <p className="text-sm text-muted-foreground">{t('readyHint')}</p>
      {stuck === null ? null : (
        <div role="alert" className="space-y-1 text-sm text-warning">
          <p>{t('notReady', { files: stuck.files.join(', ') })}</p>
          {stuck.failed.map(({ file, reason }, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two files may have one name
            <p key={at}>{t('pictureFailed', { file, reason })}</p>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2 pt-2">
        {stuck === null ? null : (
          <>
            <Button type="button" onClick={onRetry}>
              {t('tryAgain')}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="h-auto min-h-9 whitespace-normal phone:h-auto phone:min-h-11"
              onClick={onWithout}
            >
              {t('saveWithout')}
            </Button>
          </>
        )}
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </section>
  )
}
