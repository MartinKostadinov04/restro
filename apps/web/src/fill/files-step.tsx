'use client'

// Step 1, "Files" (D208): the list comes in by a drop or a file chooser, or the person first takes
// the list of the menu as it is.
import { DownloadIcon, UploadIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

/** What the page says instead of going on with a file. */
export type FillFileError = 'noHeadings' | 'tooBig' | 'unreadable' | 'checkFailed'

export function FilesStep({
  fileName,
  reading,
  error,
  downloadFailed,
  onFile,
  onRetry,
  onDownload,
}: {
  /** The list in hand; undefined = none yet. */
  fileName: string | undefined
  reading: boolean
  error: FillFileError | null
  downloadFailed: boolean
  onFile: (file: File) => void
  onRetry: () => void
  onDownload: (format: 'csv' | 'json') => void
}) {
  const t = useTranslations('fill')
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)

  const choose = () => input.current?.click()
  // A second file waits until the first is read; of several dropped, the first is taken.
  const take = (files: FileList | null) => {
    const file = files?.[0]
    if (file && !reading) onFile(file)
  }

  return (
    <div className="space-y-6" data-testid="fill-files">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a drop target; the button inside is the control */}
      <div
        onDragOver={(event) => {
          event.preventDefault()
          setOver(true)
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setOver(false)
          take(event.dataTransfer.files)
        }}
        className={cn(
          'flex flex-col items-center gap-3 rounded-lg border border-dashed p-6 text-center [overflow-wrap:anywhere]',
          over && 'border-ring bg-accent',
        )}
        data-testid="fill-drop"
      >
        <input
          ref={input}
          type="file"
          accept=".xlsx,.xlsm,.csv,.json"
          className="hidden"
          data-testid="fill-input"
          onChange={(event) => {
            take(event.target.files)
            // The same file chosen again is a change too.
            event.target.value = ''
          }}
        />
        <UploadIcon aria-hidden className="size-6 text-muted-foreground" />
        {fileName === undefined ? (
          <>
            <h2 className="text-base font-semibold">{t('drop')}</h2>
            <p className="text-sm text-muted-foreground">{t('dropHint')}</p>
            <Button type="button" onClick={choose} disabled={reading}>
              {t('chooseFiles')}
            </Button>
          </>
        ) : (
          <>
            <p className="text-base font-semibold">{fileName}</p>
            <Button type="button" variant="outline" onClick={choose} disabled={reading}>
              {t('otherList')}
            </Button>
          </>
        )}
      </div>

      <p role="status" className="text-sm empty:hidden">
        {reading ? t('reading') : ''}
      </p>
      {error === null ? null : (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {t(error)}
          </p>
          {error === 'checkFailed' ? (
            <Button type="button" variant="outline" onClick={onRetry}>
              {t('tryAgain')}
            </Button>
          ) : null}
        </div>
      )}

      <section aria-labelledby="fill-download" className="space-y-2">
        <h2 id="fill-download" className="text-base font-semibold">
          {t('downloadTitle')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('downloadHint')}</p>
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {(['csv', 'json'] as const).map((format) => (
            <Button
              key={format}
              type="button"
              variant="outline"
              className="h-auto min-h-9 whitespace-normal phone:h-auto phone:min-h-11"
              onClick={() => onDownload(format)}
            >
              <DownloadIcon aria-hidden />
              {t(format === 'csv' ? 'downloadCsv' : 'downloadJson')}
            </Button>
          ))}
        </div>
        {downloadFailed ? (
          <p role="alert" className="text-sm text-destructive">
            {t('downloadFailed')}
          </p>
        ) : null}
      </section>
    </div>
  )
}
