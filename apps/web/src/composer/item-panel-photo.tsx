'use client'

// The item's photo on the panel (#1371). Ported from the Platform's FileBrowser upload (a file
// input and drop target) and image card. Changed: one image of three accepted types; the field
// value holds the asset id, a description per language and a focal point, never a link. A chosen
// file waits in the browser, shown from its own copy, and nothing is sent until the panel's Save:
// the photo, its description and its focus are part of the one draft and the one change set.
import type { Locale } from '@restro/core'
import { ExternalLinkIcon, ImageOffIcon, ImagePlusIcon, Trash2Icon, UploadIcon } from 'lucide-react'
import { useLocale, useTranslations } from 'next-intl'
import { type DragEvent, useEffect, useId, useState } from 'react'

import { Button, buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ProvenanceBadge } from '@/fields/provenance-badge'
import { cn } from '@/lib/utils'
import type { ItemSheetData } from '@/server/item-sheet/types'

import {
  choosePhoto,
  type Draft,
  type Focal,
  photoAlt,
  photoFocal,
  photoShown,
  removePhoto,
  setPhotoAlt,
  setPhotoFocal,
} from './item-panel-draft'
import { Folded } from './item-panel-fields'
import { badgeProvenance, languageName, type UploadFailure } from './item-sheet-support'
import { IMAGE_ACCEPT, precheckImage } from './item-sheet-upload'

/** A fraction as a CSS percentage without floating-point noise (0.55 is `55%`, not `55.0000…%`). */
const share = (fraction: number) => Math.round(fraction * 10_000) / 100
const percent = (fraction: number) => `${share(fraction)}%`

/** How far an arrow key moves the focal point: a twentieth of the photo. */
const KEY_STEPS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-0.05, 0],
  ArrowRight: [0.05, 0],
  ArrowUp: [0, -0.05],
  ArrowDown: [0, 0.05],
}

/** Rounds a fraction to two decimals: a focal point needs no more. */
const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 100) / 100

/**
 * The browser's own link to a file that is not uploaded yet; released when the file is replaced,
 * discarded or saved, and when the panel closes.
 */
function useObjectUrl(file: File | null): string | null {
  const [made, setMade] = useState<{ file: File; url: string } | null>(null)
  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    setMade({ file, url })
    return () => URL.revokeObjectURL(url)
  }, [file])
  return made && made.file === file ? made.url : null
}

export interface ItemPanelPhotoProps {
  data: ItemSheetData
  draft: Draft
  onDraft: (change: (draft: Draft) => Draft) => void
  readOnly: boolean
  busy: boolean
  /** The language of the panel's switch: the description shown and typed is this one's. */
  language: Locale
  open: boolean
  onToggle: () => void
  /** 0 to 1 while Save sends the file; null otherwise. */
  progress: number | null
  /** Why the file chosen, or its upload, was refused. */
  failure: UploadFailure | null
  onFailure: (failure: UploadFailure | null) => void
}

export function ItemPanelPhoto({
  data,
  draft,
  onDraft,
  readOnly,
  busy,
  language,
  open,
  onToggle,
  progress,
  failure,
  onFailure,
}: ItemPanelPhotoProps) {
  const t = useTranslations('itemSheet.media')
  const uiLanguage = useLocale()
  const id = useId()
  const [dragging, setDragging] = useState(false)
  /** What a screen reader hears after the focus moved: never while a pointer is only passing. */
  const [said, setSaid] = useState('')
  const { file, picture } = photoShown(data, draft)
  const objectUrl = useObjectUrl(file)
  const url = file ? objectUrl : (picture?.url ?? null)
  const present = file !== null || picture !== null
  const focal = photoFocal(data, draft)
  const alt = photoAlt(data, draft, language)
  const shownAlt = photoAlt(data, draft, data.defaultLocale) || alt || (present ? t('noAlt') : '')
  const removable = file !== null || (data.image?.canRemove === true && !draft.photo?.removed)
  // While a removal waits, the POS's photo under ours is only shown: it is not ours to describe.
  const fixed = readOnly || (draft.photo?.removed === true && !file)
  // The stored picture as it is, not a change waiting for Save.
  const stored = !file && !draft.photo?.removed ? data.image : null
  const badge = stored ? badgeProvenance(stored.provenance) : null

  function choose(chosen: File | undefined) {
    if (!chosen || busy) return
    const refusal = precheckImage(chosen)
    onFailure(refusal)
    if (!refusal) onDraft((current) => choosePhoto(data, current, chosen))
  }

  const drop = {
    'data-dragging': dragging,
    onDragOver: (event: DragEvent) => {
      event.preventDefault()
      setDragging(true)
    },
    onDragLeave: () => setDragging(false),
    onDrop: (event: DragEvent) => {
      event.preventDefault()
      setDragging(false)
      choose(event.dataTransfer.files[0])
    },
  }

  // A photo that came from the till says what uploading replaces, and the file control names it.
  const fromTillHint = picture && data.image?.provenance === 'till' && !file
  const input = (
    <input
      id={`${id}-file`}
      type="file"
      accept={IMAGE_ACCEPT}
      data-testid="photo-input"
      className="sr-only"
      disabled={busy}
      aria-describedby={fromTillHint ? `${id}-file-description` : undefined}
      onChange={(event) => {
        choose(event.target.files?.[0])
        // The same file can be chosen again after an error.
        event.target.value = ''
      }}
    />
  )

  function pick(next: Focal) {
    onDraft((current) => setPhotoFocal(data, current, next))
    setSaid(t('focalSaid', { x: share(next.x), y: share(next.y) }))
  }

  return (
    <section
      className="grid min-w-0 gap-3"
      aria-label={t('title')}
      data-panel-field="image"
      data-testid="item-sheet-media"
    >
      {progress !== null ? (
        <div className="grid gap-1" role="status" aria-live="polite">
          <div className="h-2 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-primary transition-[width]"
              style={{ width: `${Math.round(progress * 100)}%` }}
            />
          </div>
          <span className="text-xs text-muted-foreground">
            {progress >= 1 ? t('saving') : t('uploading')}
          </span>
        </div>
      ) : null}
      {failure ? (
        <p role="alert" data-testid="upload-error" className="text-sm text-destructive">
          {t(`errors.${failure}`)}
        </p>
      ) : null}

      {present ? (
        <>
          {url ? (
            <div className="grid justify-items-center rounded-lg border bg-muted/50 p-2">
              {/* biome-ignore lint/performance/noImgElement: plain <img> by decision U7 (no Next.js image optimizer); a signed link or the browser's own */}
              <img
                src={url}
                alt={shownAlt}
                data-testid="item-image"
                data-asset-id={file ? (draft.photo?.assetId ?? '') : picture?.assetId}
                className="block max-h-56 w-auto max-w-full rounded-md object-contain"
              />
            </div>
          ) : file ? null : (
            <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-lg border bg-muted text-sm text-muted-foreground">
              <ImageOffIcon className="size-6" aria-hidden />
              {t('noPreview')}
            </div>
          )}
          {badge ? (
            <div>
              <ProvenanceBadge provenance={badge} />
            </div>
          ) : null}
          {fromTillHint ? (
            <p id={`${id}-file-description`} className="text-xs text-muted-foreground">
              {t('fromTillHint', { source: data.tillLabel })}
            </p>
          ) : null}
        </>
      ) : readOnly ? (
        <p className="text-sm text-muted-foreground">{t('none')}</p>
      ) : null}

      {readOnly ? null : present ? (
        <div className="flex flex-wrap gap-2" {...drop}>
          <label
            htmlFor={`${id}-file`}
            data-testid="photo-drop"
            className={cn(
              buttonVariants({ variant: 'outline' }),
              'min-h-11 cursor-pointer focus-within:ring-[3px] focus-within:ring-ring',
              dragging && 'border-primary',
              busy && 'pointer-events-none opacity-60',
            )}
          >
            <UploadIcon aria-hidden />
            {t('replace')}
            {input}
          </label>
          {removable ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => {
                onFailure(null)
                onDraft((current) => removePhoto(data, current))
              }}
            >
              <Trash2Icon aria-hidden />
              {t('remove')}
            </Button>
          ) : null}
        </div>
      ) : (
        <label
          htmlFor={`${id}-file`}
          data-testid="photo-drop"
          {...drop}
          className={cn(
            'flex w-full cursor-pointer flex-col items-center gap-1.5 rounded-lg border border-dashed p-5 text-center text-sm transition-colors focus-within:ring-[3px] focus-within:ring-ring',
            dragging ? 'border-primary bg-primary/5' : 'bg-muted/30 hover:bg-muted/50',
            busy && 'pointer-events-none opacity-60',
          )}
        >
          <ImagePlusIcon className="size-5 text-muted-foreground" aria-hidden />
          <span className="font-medium">{t('upload')}</span>
          <span className="text-xs text-muted-foreground">{t('limits')}</span>
          {input}
        </label>
      )}

      {present ? (
        <Folded fold="photo" title={t('detailsTitle')} summary="" open={open} onFold={onToggle}>
          <div className="grid min-w-0 gap-1.5" data-testid="image-details">
            <Label htmlFor={`${id}-alt`}>
              {t('altFor', { language: languageName(language, uiLanguage) })}
            </Label>
            <Input
              id={`${id}-alt`}
              lang={language.split('_')[0]}
              className="min-h-11"
              value={alt}
              maxLength={300}
              readOnly={fixed}
              disabled={busy}
              aria-describedby={`${id}-alt-hint`}
              onChange={(event) =>
                onDraft((current) => setPhotoAlt(data, current, language, event.target.value))
              }
            />
            <p id={`${id}-alt-hint`} className="text-xs text-muted-foreground">
              {t('altHint')}
            </p>
          </div>
          {url ? (
            <div className="grid min-w-0 justify-items-start gap-2">
              {readOnly ? null : (
                <p id={`${id}-focal-description`} className="text-xs text-muted-foreground">
                  {t('focalHint')}
                </p>
              )}
              <div className="relative w-fit max-w-full">
                {/* biome-ignore lint/performance/noImgElement: see above */}
                <img
                  src={url}
                  alt=""
                  className="block max-h-64 w-auto max-w-full rounded-md object-contain"
                />
                {fixed ? null : (
                  // A button covers the photo: a press sets the focal point, and the arrow keys
                  // move it for people who do not use a pointer.
                  <button
                    type="button"
                    data-testid="focal-picker"
                    aria-describedby={`${id}-focal-description`}
                    aria-label={t('focalPicker')}
                    disabled={busy}
                    className="absolute inset-0 min-h-6 min-w-6 cursor-crosshair rounded-md outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={(event) => {
                      // Pressing Enter or Space on a button also clicks it, with no position.
                      if (event.detail === 0) return
                      const box = event.currentTarget.getBoundingClientRect()
                      pick({
                        x: round((event.clientX - box.left) / box.width),
                        y: round((event.clientY - box.top) / box.height),
                      })
                    }}
                    onKeyDown={(event) => {
                      const step = KEY_STEPS[event.key]
                      if (!step) return
                      event.preventDefault()
                      const from = focal ?? { x: 0.5, y: 0.5 }
                      pick({ x: round(from.x + step[0]), y: round(from.y + step[1]) })
                    }}
                  />
                )}
                {focal ? (
                  <span
                    aria-hidden
                    data-testid="focal-marker"
                    className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-primary shadow-md ring-1 ring-black/30"
                    style={{ left: percent(focal.x), top: percent(focal.y) }}
                  />
                ) : null}
              </div>
              <span className="sr-only" role="status" data-testid="focal-said">
                {said}
              </span>
              {focal && !fixed ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  disabled={busy}
                  onClick={() => {
                    setSaid('')
                    onDraft((current) => setPhotoFocal(data, current, null))
                  }}
                >
                  {t('focalClear')}
                </Button>
              ) : null}
            </div>
          ) : null}
          {stored ? (
            <dl className="flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground">
              {stored.width && stored.height ? (
                <div className="flex gap-1.5">
                  <dt>{t('dimensions')}</dt>
                  <dd className="tabular-nums" data-testid="image-dimensions">
                    {stored.width} × {stored.height}
                  </dd>
                </div>
              ) : null}
              {stored.contentType ? (
                <div className="flex gap-1.5">
                  <dt>{t('type')}</dt>
                  <dd>{stored.contentType.replace('image/', '').toUpperCase()}</dd>
                </div>
              ) : null}
              {stored.url ? (
                <a
                  href={stored.url}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex min-h-11 items-center gap-1 text-foreground underline underline-offset-4"
                >
                  {t('openFull')}
                  <ExternalLinkIcon className="size-3" aria-hidden />
                </a>
              ) : null}
            </dl>
          ) : null}
        </Folded>
      ) : null}
    </section>
  )
}
