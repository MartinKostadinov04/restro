'use client'

// "Name in every language" (#1366): one field per language of the menu, the main one first, and
// one Save. An empty field shows the POS's own name where it has one, and the line above the
// fields says what guests read where there is none. A save that fails leaves the panel open with
// what was typed. It takes a name in every language, so a tag's name can use it too.
import type { Locale, LocalizedText } from '@restro/core'
import { useLocale, useTranslations } from 'next-intl'
import { type FormEvent, useId, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
  /** Saves the languages typed over; true when it did. */
  onSave: (next: LocalizedText, changed: Locale[]) => Promise<boolean>
  onClose: () => void
}) {
  const t = useTranslations('composer')
  const owner = useTranslations('ownerSettings')
  const uiLanguage = useLocale()
  const id = useId()
  // What the panel opened with: the screen's own values move on while a save runs.
  const [opened] = useState(values)
  const [typed, setTyped] = useState(values)
  const [busy, setBusy] = useState(false)
  const main = locales[0]
  const dirty = changedNames(opened, typed).length > 0
  useLeaveWarning(dirty)
  const mainName = (main && (typed[main]?.trim() || posNames[main])) || ''

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      if (await onSave(typed, changedNames(opened, typed))) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <ResponsiveSheet
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      testId="names-panel"
      sheetClassName="sm:max-w-md"
      title={t('names.title')}
      description={<span data-testid="names-fallback">{t('names.help', { name: mainName })}</span>}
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
                lang={locale.split('_')[0]}
                autoComplete="off"
                maxLength={120}
                // The main name is what keeps the section on the menu: never saved empty.
                required={locale === main && !posNames[locale]}
                pattern={locale === main && !posNames[locale] ? '.*\\S.*' : undefined}
                className="phone:min-h-11"
                value={typed[locale] ?? ''}
                placeholder={posNames[locale]}
                onChange={(event) => setTyped({ ...typed, [locale]: event.target.value })}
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
            {t('rename.cancel')}
          </Button>
          <Button type="submit" className="phone:min-h-11" disabled={!dirty || busy}>
            {t('tags.save')}
          </Button>
        </div>
      </form>
    </ResponsiveSheet>
  )
}
