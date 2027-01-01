'use client'

// Step 1, "Files" (D208): the list and the pictures come in by a drop or a file chooser, more
// pictures later too, or the person first takes the list of the menu as it is.
import { DownloadIcon, UploadIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { IMAGE_ACCEPT } from '@/composer/item-sheet-upload'
import { cn } from '@/lib/utils'

import { droppedFiles } from './dropped'

const LISTS = '.xlsx,.xlsm,.csv,.json'
const ACCEPT = `${LISTS},${IMAGE_ACCEPT}`

/** What the page says instead of going on with a file. */
export type FillFileError =
  | 'noHeadings'
  | 'tooBig'
  | 'tooManyColumns'
  | 'unreadable'
  | 'checkFailed'
  | 'emptyFolder'

export function FilesStep({
  fileName,
  pictures,
  reading,
  error,
  downloadFailed,
  preparing,
  onFiles,
  onRetry,
  onDownload,
}: {
  /** The list in hand; undefined = none yet. */
  fileName: string | undefined
  /** How many pictures are in hand. */
  pictures: number
  reading: boolean
  error: FillFileError | null
  /** Which download failed: the Excel file has its own sentence. */
  downloadFailed: 'excel' | 'other' | null
  /** The Excel file is being made. */
  preparing: boolean
  onFiles: (files: File[]) => void
  onRetry: () => void
  onDownload: (format: 'xlsx' | 'csv' | 'json') => void
}) {
  const t = useTranslations('fill')
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)

  const choose = (accept = ACCEPT) => {
    if (!input.current) return
    input.current.accept = accept
    input.current.click()
  }
  // A second drop waits until the first is read.
  const take = (files: File[]) => {
    if (!reading) onFiles(files)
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
          const { files, items } = event.dataTransfer
          if (files.length > 0) droppedFiles({ files, items }).then(take)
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
          accept={ACCEPT}
          multiple
          className="hidden"
          data-testid="fill-input"
          onChange={(event) => {
            const files = [...(event.target.files ?? [])]
            if (files.length > 0) take(files)
            // The same file chosen again is a change too.
            event.target.value = ''
          }}
        />
        <UploadIcon aria-hidden className="size-6 text-muted-foreground" />
        {fileName === undefined && pictures === 0 ? (
          <>
            <h2 className="text-base font-semibold">{t('drop')}</h2>
            <p className="text-sm text-muted-foreground">{t('dropHint')}</p>
            <Button type="button" onClick={() => choose()} disabled={reading}>
              {t('chooseFiles')}
            </Button>
          </>
        ) : (
          <>
            <div>
              {fileName === undefined ? null : (
                <p className="text-base font-semibold">{fileName}</p>
              )}
              {pictures === 0 ? null : <p>{t('picturesInHand', { count: pictures })}</p>}
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              <Button type="button" variant="outline" onClick={() => choose()} disabled={reading}>
                {t('chooseFiles')}
              </Button>
              {fileName === undefined ? null : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => choose(LISTS)}
                  disabled={reading}
                >
                  {t('otherList')}
                </Button>
              )}
            </div>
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
          {(['xlsx', 'csv', 'json'] as const).map((format) => (
            <Button
              key={format}
              type="button"
              variant="outline"
              className="h-auto min-h-9 whitespace-normal phone:h-auto phone:min-h-11"
              // Not `disabled`, which drops the focus: a press while the file is made does nothing.
              aria-disabled={(format === 'xlsx' && preparing) || undefined}
              onClick={format === 'xlsx' && preparing ? undefined : () => onDownload(format)}
            >
              <DownloadIcon aria-hidden />
              {t(
                format === 'xlsx'
                  ? preparing
                    ? 'downloadExcelBusy'
                    : 'downloadExcel'
                  : format === 'csv'
                    ? 'downloadCsv'
                    : 'downloadJson',
              )}
            </Button>
          ))}
        </div>
        {downloadFailed === null ? null : (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">
              {t(downloadFailed === 'excel' ? 'downloadExcelFailed' : 'downloadFailed')}
            </p>
            {downloadFailed === 'excel' ? (
              <Button type="button" variant="outline" onClick={() => onDownload('xlsx')}>
                {t('tryAgain')}
              </Button>
            ) : null}
          </div>
        )}
      </section>
    </div>
  )
}
