'use client'

// "How it will look" (D208): one item of the menu as a guest sees it, with what its row brings
// marked. It follows the last choice made.
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import { localeChip } from '@/fields/localized'
import { cn } from '@/lib/utils'

import type { FillExample } from './draft'
import { ItemPicker } from './item-picker'
import type { FillList } from './rows'
import { Thumbnail } from './thumbnail'

/** A line that comes from the file is marked, for the eye and for a screen reader. */
function Value({
  value,
  missing,
  className,
}: {
  value: FillExample['portion']
  missing: string
  className?: string
}) {
  const t = useTranslations('fill')
  return (
    <p
      className={cn(
        'whitespace-pre-line',
        value.fromFile && 'border-l-[3px] border-info pl-2',
        value.text === undefined && 'text-muted-foreground',
        className,
      )}
      data-from-file={value.fromFile || undefined}
    >
      {value.text ?? missing}
      {value.fromFile ? <span className="sr-only"> ({t('fromFile')})</span> : null}
    </p>
  )
}

export function Example({
  list,
  itemId,
  example,
  file,
  language,
  onShow,
  onLanguage,
}: {
  list: FillList
  itemId: string
  example: FillExample
  /** The picture the item gets from the files; undefined = it keeps what it has. */
  file: File | undefined
  language: FillList['languages'][number]
  onShow: (itemId: string) => void
  onLanguage: (language: FillList['languages'][number]) => void
}) {
  const t = useTranslations('fill')
  const at = list.items.findIndex((item) => item.code === itemId)
  const step = (by: number) => {
    const next = list.items[(at + by + list.items.length) % list.items.length]
    if (next !== undefined) onShow(next.code)
  }

  return (
    <aside
      aria-labelledby="fill-example"
      className="order-first space-y-2 @3xl:sticky @3xl:top-4 @3xl:order-none"
      data-testid="fill-example"
    >
      <h2 id="fill-example" className="text-base font-semibold">
        {t('example')}
      </h2>
      <div className="flex items-start gap-2">
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={t('previous')}
          onClick={() => step(-1)}
        >
          <ChevronLeftIcon aria-hidden />
        </Button>
        <div className="min-w-0 flex-1">
          <ItemPicker
            id="fill-example-item"
            label={t('exampleItem')}
            items={list.items}
            value={itemId}
            placeholder={t('choose')}
            onChoose={(next) => next !== null && onShow(next)}
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon"
          aria-label={t('next')}
          onClick={() => step(1)}
        >
          <ChevronRightIcon aria-hidden />
        </Button>
      </div>
      <div
        className="grid grid-cols-[7rem_minmax(0,1fr)] overflow-hidden rounded-2xl border bg-card @3xl:grid-cols-1"
        data-testid="fill-example-card"
      >
        {file !== undefined ? (
          <Thumbnail
            file={file}
            width={640}
            className="h-full min-h-28 w-full @3xl:aspect-4/3 @3xl:h-auto"
          />
        ) : example.picture === undefined ? (
          <div className="grid min-h-28 place-items-center bg-muted p-2 text-center text-xs text-muted-foreground @3xl:aspect-4/3">
            {t('noPicture')}
          </div>
        ) : (
          // biome-ignore lint/performance/noImgElement: plain <img> by decision U7 (no Next.js image optimizer); a signed, expiring link
          <img
            src={example.picture}
            alt=""
            className="h-full min-h-28 w-full object-cover @3xl:aspect-4/3 @3xl:h-auto"
          />
        )}
        <div className="min-w-0 space-y-2 p-3 [overflow-wrap:anywhere]">
          <div className="flex flex-wrap justify-between gap-x-3 font-semibold">
            <Value value={example.name} missing="" />
            <span className="whitespace-nowrap">{example.price}</span>
          </div>
          <Value
            value={example.portion}
            missing={t('noPortion')}
            className="text-sm text-muted-foreground"
          />
          {example.abv.text === undefined ? null : (
            <Value
              value={{ ...example.abv, text: `${example.abv.text}%` }}
              missing=""
              className="text-sm text-muted-foreground"
            />
          )}
          <Value value={example.description} missing={t('noDescription')} />
        </div>
      </div>
      <fieldset className="flex gap-1">
        <legend className="sr-only">{t('menuLanguage')}</legend>
        {list.languages.map((one) => (
          <Button
            key={one}
            type="button"
            variant={one === language ? 'secondary' : 'ghost'}
            className="min-w-12"
            aria-pressed={one === language}
            onClick={() => onLanguage(one)}
          >
            {localeChip(one)}
          </Button>
        ))}
      </fieldset>
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <span aria-hidden className="h-4 w-[3px] bg-info" />
        {t('fromFile')}
      </p>
    </aside>
  )
}
