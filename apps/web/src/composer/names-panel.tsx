'use client'

// "Name in every language" (#1366): one field per language of the menu, the main one first, and
// one Save. An empty field shows the POS's own name where it has one. A save that fails leaves the
// panel open with what was typed. Closing it over typed names asks first; its own Cancel does not. It takes a name in every language, so a tag's name can use it too.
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
import { useTillLabel } from '@/fields/till-label'
import { useIsMobile } from '@/hooks/use-mobile'
import { useLeaveWarning } from '@/lib/use-leave-warning'

import { languageName } from './item-sheet-support'
import { ChangedName, HintLine } from './name-beside'
import { namedForGuests, nameHint } from './name-hint'
import { changedNames, sameNames } from './names'
import { ResponsiveSheet } from './responsive-sheet'

/** What only a section's panel has: the hint under each name, and the answers to a changed one. */
export interface NameHints {
  readonly main: Locale
  readonly stale: readonly Locale[]
  readonly noGuestName: boolean
}

export interface NameAnswers {
  readonly keep: Locale[]
  readonly take: Locale[]
}

export function NamesPanel({
  locales,
  main = locales[0],
  values,
  posNames,
  saved = { own: values, pos: posNames },
  hints,
  focusLocale,
  mayWrite = () => true,
  maxLength = 120,
  onSave,
  onClose,
}: {
  /** The languages of the menu, the main one first. */
  locales: readonly Locale[]
  /** The menu's main language, where `locales` may be without it. */
  main?: Locale | undefined
  /** Our own name per language. */
  values: LocalizedText
  /** The POS's own name per language: what guests get where our field is empty. */
  posNames: LocalizedText
  /**
   * Both as the server last sent them, without what a running save shows ahead of it: given
   * wherever a save can be refused.
   */
  saved?: { own: LocalizedText; pos: LocalizedText }
  hints?: NameHints
  /** The language whose field has the focus as the panel opens. */
  focusLocale?: Locale
  /** The languages whose field they may type in; the rest are shown. */
  mayWrite?: (locale: Locale) => boolean
  /** Most characters a name may have. */
  maxLength?: number
  /**
   * Saves the languages typed over; true when it did. `loaded` is what the fields were typed
   * over; `onStale` is called where that changed meanwhile and nothing was saved (#1370).
   */
  onSave: (
    next: LocalizedText,
    changed: Locale[],
    loaded: { own: LocalizedText; pos: LocalizedText },
    onStale: () => void,
    answers: NameAnswers,
  ) => Promise<boolean>
  onClose: () => void
}) {
  const t = useTranslations('composer')
  const itemPanel = useTranslations('itemSheet.panel')
  const translations = useTranslations('itemSheet.translations')
  const details = useTranslations('itemSheet.details')
  const source = useTillLabel()
  const owner = useTranslations('ownerSettings')
  const leave = useTranslations('reservations')
  const phone = useIsMobile()
  const uiLanguage = useLocale()
  const id = useId()
  // What the panel opened with: the screen's own values move on while a save runs.
  const [opened, setOpened] = useState({ own: values, pos: posNames })
  const [typed, setTyped] = useState(values)
  /** A save was refused, and the newer names it was refused over are not typed over yet. */
  const [stale, setStale] = useState(false)
  /** A save was refused at least once: the way out then says that it drops what was typed. */
  const [refused, setRefused] = useState(false)
  const [busy, setBusy] = useState(false)
  /** The languages typed in: what a rebase keeps. */
  const [touched, setTouched] = useState<ReadonlySet<Locale>>(new Set())
  /** Keep or take, per language where the POS changed its name. */
  const [choices, setChoices] = useState<Partial<Record<Locale, 'keep' | 'take'>>>({})
  const chosen = (choice: 'keep' | 'take') =>
    (Object.keys(choices) as Locale[]).filter((locale) => choices[locale] === choice)
  // Refused, and the new names are here: they are what is typed over now. A field nobody typed
  // in shows the new name; the rest keep what was typed, to save over it.
  // Once for each refusal: a later change from outside is for the next Save to be refused over.
  // Never against `values`, which may still show the very save that was refused.
  if (stale && !busy && !sameNames(opened, saved)) {
    const next: LocalizedText = { ...saved.own }
    for (const locale of touched) next[locale] = typed[locale] ?? ''
    setTyped(next)
    setOpened({ own: saved.own, pos: saved.pos })
    setStale(false)
    // An answer stays, beside the new text, while its language is still asked about.
    setChoices((before) =>
      Object.fromEntries(
        Object.entries(before).filter(([locale]) => hints?.stale.includes(locale as Locale)),
      ),
    )
  }
  const [leaving, setLeaving] = useState(false)
  // A drawer dragged down stays where the finger left it: it is drawn anew on "Keep editing".
  const [drawing, setDrawing] = useState(0)
  const lastField = useRef<string | null>(null)
  const dirty = changedNames(opened.own, typed).length > 0 || Object.keys(choices).length > 0
  useLeaveWarning(dirty)
  // A main name of ours is never emptied by accident. One that is missing holds nothing up: the
  // names the section does have are saved without it (D218).
  const keepsMain = main !== undefined && Boolean(opened.own[main]?.trim()) && !posNames[main]
  // Our names as a Save would leave them: a language answered "take" holds none.
  const left: LocalizedText = { ...typed }
  for (const locale of chosen('take')) left[locale] = ''
  /** Whether the section keeps a name in some language without ours in `locale`. */
  const namedWithout = (locale: Locale) =>
    [
      ...Object.entries(left).filter(([other]) => other !== locale),
      ...Object.entries(posNames),
    ].some(([, text]) => Boolean(text?.trim()))
  // Taking the POS's side of the main name empties it on purpose, where another name stays.
  const holdsMain =
    keepsMain && !(main !== undefined && choices[main] === 'take' && namedWithout(main))

  function keepEditing() {
    setLeaving(false)
    if (phone) setDrawing((count) => count + 1)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      const changed = changedNames(opened.own, typed)
      const answers = { keep: chosen('keep'), take: chosen('take') }
      // What was to be saved is what a rebase keeps: a name typed back is not a change.
      const onStale = () => {
        setTouched(new Set(changed))
        setStale(true)
        setRefused(true)
      }
      if (await onSave(typed, changed, opened, onStale, answers)) onClose()
    } finally {
      setBusy(false)
    }
  }

  /** The one thing to say under a name (#1370). */
  function beside(locale: Locale, { main, stale, noGuestName }: NameHints) {
    const choice = choices[locale]
    const own = typed[locale] ?? ''
    const theirs = posNames[locale]
    const untouched = choice !== undefined || own === (opened.own[locale] ?? '')
    if (stale.includes(locale) && untouched) {
      const pick = (next: 'keep' | 'take') =>
        setChoices(({ [locale]: before, ...rest }) =>
          before === next ? rest : { ...rest, [locale]: next },
        )
      return theirs === undefined ? (
        <div className="grid gap-2 rounded-md border bg-muted/30 p-2.5 text-xs">
          <p className="text-muted-foreground">{translations('tillGone', { source })}</p>
          {choice === 'take' || namedWithout(locale) ? (
            <Button
              type="button"
              variant={choice === 'take' ? 'default' : 'outline'}
              className="h-auto min-h-11 justify-self-start whitespace-normal"
              disabled={busy || !mayWrite(locale)}
              aria-pressed={choice === 'take'}
              onClick={() => pick('take')}
            >
              {details('takeTill', { source })}
            </Button>
          ) : null}
        </div>
      ) : (
        <ChangedName
          locale={locale}
          own={opened.own[locale] ?? ''}
          theirs={theirs}
          canKeep
          chosen={choice}
          readOnly={!mayWrite(locale)}
          busy={busy}
          onChoose={pick}
        />
      )
    }
    const shown = choice === 'take' ? '' : own
    const hint = nameHint({
      own: shown,
      till: theirs ?? null,
      nameFromTill: noGuestName,
      changed: false,
      guests: namedForGuests(locale, main, locales, left, posNames),
    })
    return hint ? (
      <HintLine
        hint={hint}
        locale={locale}
        readOnly={!mayWrite(locale)}
        busy={busy}
        onUseTill={() => {
          setTouched((before) => new Set(before).add(locale))
          setTyped({ ...typed, [locale]: '' })
        }}
      />
    ) : null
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
      description={null}
      busy={busy}
    >
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
        <div className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4">
          {(hints?.stale ?? [])
            .filter((locale) => !locales.includes(locale))
            .map((locale) => (
              <div key={locale} className="grid gap-1.5">
                <p className="text-sm font-medium">{languageName(locale, uiLanguage)}</p>
                {hints ? beside(locale, hints) : null}
              </div>
            ))}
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
                autoFocus={locale === focusLocale}
                onFocus={(event) => {
                  lastField.current = event.target.id
                }}
                lang={locale.split('_')[0]}
                disabled={!mayWrite(locale)}
                autoComplete="off"
                maxLength={maxLength}
                required={holdsMain && locale === main}
                pattern={holdsMain && locale === main ? '.*\\S.*' : undefined}
                className="phone:min-h-11"
                value={choices[locale] === 'take' ? '' : (typed[locale] ?? '')}
                placeholder={posNames[locale]}
                onChange={(event) => {
                  setTouched((before) => new Set(before).add(locale))
                  setChoices(({ [locale]: _before, ...rest }) => rest)
                  setTyped({ ...typed, [locale]: event.target.value })
                }}
              />
              {hints ? beside(locale, hints) : null}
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
            {refused ? itemPanel('discard') : t('rename.cancel')}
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
