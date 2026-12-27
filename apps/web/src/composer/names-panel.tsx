'use client'

// "Name in every language" (#1366): one field per language of the menu, the main one first, and
// one Save. An empty field shows the POS's own name where it has one, and the line above the
// fields says what guests read where there is none. A save that fails leaves the panel open with
// what was typed. Closing it over typed names asks first; its own Cancel does not. It takes a name in every language, so a tag's name can use it too.
import type { Locale, LocalizedText } from '@restro/core'
import { useLocale, useTranslations } from 'next-intl'
import { type FormEvent, useId, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useIsMobile } from '@/hooks/use-mobile'
import { useLeaveWarning } from '@/lib/use-leave-warning'

import { languageName } from './item-sheet-support'
import { changedNames } from './names'
import { ResponsiveSheet } from './responsive-sheet'

export function NamesPanel({
  locales,
  values,
  posNames,
  onSave,
  onClose,
}: {
  /** The languages of the menu, the main one first. */
  locales: readonly Locale[]
  /** Our own name per language. */
  values: LocalizedText
  /** The POS's own name per language: what guests get where our field is empty. */
  posNames: LocalizedText
  /**
   * Saves the languages typed over; true when it did. `loaded` is what the fields were typed
   * over; `onStale` is called where that changed meanwhile and nothing was saved (#1370).
   */
  onSave: (
    next: LocalizedText,
    changed: Locale[],
    loaded: { own: LocalizedText; pos: LocalizedText },
    onStale: () => void,
  ) => Promise<boolean>
  onClose: () => void
}) {
  const t = useTranslations('composer')
  const itemPanel = useTranslations('itemSheet.panel')
  const owner = useTranslations('ownerSettings')
  const leave = useTranslations('reservations')
  const phone = useIsMobile()
  const uiLanguage = useLocale()
  const id = useId()
  // What the panel opened with: the screen's own values move on while a save runs.
  const [opened, setOpened] = useState({ own: values, pos: posNames })
  const [typed, setTyped] = useState(values)
  /** A save was refused: the names changed meanwhile. */
  const [stale, setStale] = useState(false)
  const [busy, setBusy] = useState(false)
  /** The languages typed in: what a rebase keeps. */
  const [touched, setTouched] = useState<ReadonlySet<Locale>>(new Set())
  // Refused, and the new names are here: they are what is typed over now. A field nobody typed
  // in shows the new name; the rest keep what was typed, to save over it.
  if (
    stale &&
    !busy &&
    JSON.stringify([opened.own, opened.pos]) !== JSON.stringify([values, posNames])
  ) {
    const next: LocalizedText = { ...values }
    for (const locale of touched) next[locale] = typed[locale] ?? ''
    setTyped(next)
    setOpened({ own: values, pos: posNames })
  }
  const [leaving, setLeaving] = useState(false)
  // A drawer dragged down stays where the finger left it: it is drawn anew on "Keep editing".
  const [drawing, setDrawing] = useState(0)
  const lastField = useRef<string | null>(null)
  const main = locales[0]
  const dirty = changedNames(opened.own, typed).length > 0
  useLeaveWarning(dirty)
  const mainName = (main && (typed[main]?.trim() || posNames[main])) || ''
  // A main name of ours is never emptied by accident. One that is missing holds nothing up: the
  // names the section does have are saved without it (D218).
  const keepsMain = main !== undefined && Boolean(opened.own[main]?.trim()) && !posNames[main]

  function keepEditing() {
    setLeaving(false)
    if (phone) setDrawing((count) => count + 1)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      if (await onSave(typed, changedNames(opened.own, typed), opened, () => setStale(true)))
        onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ResponsiveSheet
      key={drawing}
      open
      onOpenChange={(open) => {
        if (open) return
        if (dirty) setLeaving(true)
        else onClose()
      }}
      testId="names-panel"
      sheetClassName="sm:max-w-md"
      title={t('names.title')}
      // With no main name there is nothing guests would see to name.
      description={
        mainName ? (
          <span data-testid="names-fallback">{t('names.help', { name: mainName })}</span>
        ) : null
      }
      busy={busy}
    >
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4">
          {locales.map((locale) => (
            <div key={locale} className="grid gap-1.5">
              <Label htmlFor={`${id}-${locale}`}>
                {languageName(locale, uiLanguage)}
                {locale === main ? (
                  <span className="font-normal text-muted-foreground">({t('names.main')})</span>
                ) : null}
              </Label>
              <Input
                id={`${id}-${locale}`}
                onFocus={(event) => {
                  lastField.current = event.target.id
                }}
                lang={locale.split('_')[0]}
                autoComplete="off"
                maxLength={120}
                required={keepsMain && locale === main}
                pattern={keepsMain && locale === main ? '.*\\S.*' : undefined}
                className="phone:min-h-11"
                value={typed[locale] ?? ''}
                placeholder={posNames[locale]}
                onChange={(event) => {
                  setTouched((before) => new Set(before).add(locale))
                  setTyped({ ...typed, [locale]: event.target.value })
                }}
              />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 border-t p-4">
          {dirty ? (
            <span className="mr-auto text-sm text-muted-foreground">{owner('pa_unsaved')}</span>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="phone:min-h-11"
            disabled={busy}
            onClick={onClose}
          >
            {stale ? itemPanel('discard') : t('rename.cancel')}
          </Button>
          <Button type="submit" className="phone:min-h-11" disabled={!dirty || busy}>
            {t('tags.save')}
          </Button>
        </div>
      </form>
      {leaving ? (
        <Dialog open onOpenChange={(open) => !open && keepEditing()}>
          <DialogContent
            className="max-w-md"
            data-testid="names-leave"
            onCloseAutoFocus={(event) => {
              const field = lastField.current && document.getElementById(lastField.current)
              if (!field) return
              event.preventDefault()
              field.focus()
            }}
          >
            <DialogHeader>
              <DialogTitle>{leave('bk_leave_t')}</DialogTitle>
              <DialogDescription>{leave('bk_leave_b')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal"
                onClick={onClose}
              >
                {leave('bk_leave_do')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-auto min-h-11 whitespace-normal"
                onClick={keepEditing}
              >
                {leave('bk_leave_keep')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </ResponsiveSheet>
  )
}
