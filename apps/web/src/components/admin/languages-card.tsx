'use client'

// Settings › the venue › Menu languages (D218): every language of the venue's menus, where it comes
// from and whether guests see it. A change shows at once and is saved with Undo; a refused one goes
// back and says why. Nothing here decides: the server checks each change on the list as it is then.
import { type LanguageChange, LOCALES, type Locale } from '@restro/core'
import { MoreHorizontalIcon, PlusIcon } from 'lucide-react'
import Link from 'next/link'
import { unstable_rethrow, useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Suspense, use, useEffect, useOptimistic, useRef, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { FormSection } from '@/components/ui/form-section'
import { Switch } from '@/components/ui/switch'
import { languageName } from '@/composer/item-sheet-support'
import { changeLanguagesAction } from '@/server/languages-actions'
import type { UntranslatedRows } from '@/server/untranslated'
import { STAYS } from '@/service/use-settings-run'

/** One language of the venue's menus. */
export interface LanguageRow {
  readonly locale: Locale
  readonly main: boolean
  /** Guests see it. */
  readonly shown: boolean
  /** The POS fills it; the others were added by hand. */
  readonly fromTill: boolean
  /** The items and sections guests see that have no name in it; null while it is not known. */
  readonly missing: number | null
}

/** The main one first, then the order every list of languages has. */
const inOrder = (rows: readonly LanguageRow[]) =>
  rows.toSorted(
    (a, b) =>
      Number(b.main) - Number(a.main) || LOCALES.indexOf(a.locale) - LOCALES.indexOf(b.locale),
  )

/** The list as it reads until the server's own list arrives. */
function changed(rows: readonly LanguageRow[], change: LanguageChange): readonly LanguageRow[] {
  const { language } = change
  switch (change.kind) {
    case 'add':
      return inOrder([
        ...rows.filter(({ locale }) => locale !== language),
        {
          locale: language,
          main: false,
          shown: change.shown ?? false,
          fromTill: false,
          missing: null,
        },
      ])
    case 'remove':
      return rows.filter(({ locale }) => locale !== language)
    case 'show':
      return rows.map((row) => (row.locale === language ? { ...row, shown: change.shown } : row))
    case 'main':
      return inOrder(
        rows.map((row) => {
          const main = row.locale === language
          return { ...row, main, shown: main || row.shown }
        }),
      )
    case 'undo_main':
      // Whether the other language was on before is the server's to say.
      return rows
  }
}

/** Where the keyboard goes when the control it was on leaves the card. */
const ADD = '[data-add-language]'
const switchIn = (locale: Locale) => `[data-language="${locale}"] [role="switch"]`
const moreIn = (locale: Locale) => `[data-language="${locale}"] [aria-haspopup="menu"]`

/** Puts the keyboard on a control of the card; false when the card has none like it. */
function focusOn(card: HTMLElement | null, selector: string): boolean {
  const control = card?.querySelector<HTMLElement>(selector)
  control?.focus()
  return control != null
}

/** A toast keeps from the one before it with the same id whatever it does not name itself. */
const FRESH = { action: undefined, duration: undefined, closeButton: undefined }

type Refused = Extract<Awaited<ReturnType<typeof changeLanguagesAction>>, { ok: false }>

/** The second line of a language: what it still lacks, and the way to finish it (#1374). */
const STATUS_LINE = 'flex min-h-11 items-center gap-2'

function Status({
  counts,
  locale,
  language,
}: {
  counts: Promise<UntranslatedRows | null>
  locale: Locale
  language: string
}) {
  const t = useTranslations('workspace.menuLanguages')
  const row = use(counts)?.[locale]
  if (row === undefined) return <div className={STATUS_LINE} />
  const parts = (['items', 'sections', 'tags'] as const)
    .filter((kind) => row[kind] > 0)
    .map((kind) => t(kind, { count: row[kind] }))
  const last = parts.pop()
  const list = parts.length > 0 ? `${parts.join(', ')}${t('and')}${last}` : last
  return (
    <div className={STATUS_LINE}>
      <p className="min-w-0 flex-1 text-sm text-muted-foreground" data-testid="language-status">
        {list === undefined ? t('translated') : t('notTranslated', { list })}
      </p>
      {row.href === null ? null : (
        <Button asChild variant="outline" size="sm" className="phone:min-h-11">
          <Link href={row.href} aria-label={`${t('translate')}: ${language}`}>
            {t('translate')}
          </Link>
        </Button>
      )}
    </div>
  )
}

export function LanguagesCard({
  venueId,
  rows: saved,
  untranslated,
  till,
  canChange,
}: {
  venueId: string
  /** The main one first. */
  rows: readonly LanguageRow[]
  /** Counted after the list is drawn; resolves to null when the count failed. */
  untranslated: Promise<UntranslatedRows | null>
  /** The POS's name, for the languages it fills. */
  till: string
  /** False shows the same list in words, with nothing to press. */
  canChange: boolean
}) {
  const t = useTranslations('workspace.menuLanguages')
  const tAll = useTranslations()
  const uiLanguage = useLocale()
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [rows, show] = useOptimistic(saved, changed)
  const card = useRef<HTMLDivElement>(null)
  const focusOnClose = useRef<string | null>(null)
  const focusOnRefusal = useRef<string | null>(null)
  const unlisted = LOCALES.filter((locale) => !rows.some((row) => row.locale === locale))
  const nameOf = (locale: Locale) => {
    const name = languageName(locale, uiLanguage)
    return name.charAt(0).toLocaleUpperCase(uiLanguage) + name.slice(1)
  }

  /** A menu closed: the keyboard goes back to its button, unless the choice took that away. */
  const afterMenu = (event: Event) => {
    const selector = focusOnClose.current
    focusOnClose.current = null
    if (selector !== null && focusOn(card.current, selector)) event.preventDefault()
  }
  // A refused change puts the list back, and may take away the control the keyboard went to.
  useEffect(() => {
    if (pending || focusOnRefusal.current === null) return
    const selector = focusOnRefusal.current
    focusOnRefusal.current = null
    if (document.activeElement === document.body) focusOn(card.current, selector)
  }, [pending])

  /** Why nothing was changed: a change made here, or the Undo of one. */
  function refusal(answer: Refused, isUndo: boolean): string {
    switch (answer.error) {
      case 'names_missing':
        return t('missing', { count: answer.missing })
      case 'forbidden':
        return tAll('ownerSettings.err.permission_denied')
      case 'invalid':
        // The list no longer allows it: somebody changed it since it was read.
        return isUndo ? t('undoStale') : tAll('tonight.errors.undo_stale')
      case 'failed':
        return tAll('ownerSettings.err.failed')
    }
  }

  /** Saves a change; `done` words its toast from the missing names (an Undo needs none). */
  function run(change: LanguageChange, done?: (missing: number) => string) {
    // One toast per language, and one for which is the main one, so that each Undo is its own.
    const ofMain = change.kind === 'main' || change.kind === 'undo_main'
    const id = `language:${ofMain ? 'main' : change.language}`
    startTransition(async () => {
      show(change)
      const answer = await changeLanguagesAction({ venueId, change }).catch(
        (error: unknown): Refused => {
          // A redirect is the router's; anything else is a change that was not saved.
          unstable_rethrow(error)
          return { ok: false, error: 'failed' }
        },
      )
      if (!answer.ok) {
        // An Undo was pressed in its toast, not on a control of the card.
        if (done !== undefined) {
          focusOnRefusal.current = change.kind === 'main' ? moreIn(change.language) : ADD
        }
        toast.error(refusal(answer, done === undefined), { ...FRESH, ...STAYS, id })
        // The list this change was made on is out of date.
        if (answer.error !== 'failed') router.refresh()
        return
      }
      // An Undo still open for this language is about the time before it was the main one.
      if (change.kind === 'main') toast.dismiss(`language:${change.language}`)
      if (done === undefined) return
      const { undo, missing } = answer
      toast.success(done(missing), {
        ...FRESH,
        id,
        action:
          undo === null
            ? undefined
            : { label: tAll('songs.toasts.undo'), onClick: () => run(undo) },
      })
    })
  }

  function add(language: Locale) {
    // The eleventh takes the button away.
    if (unlisted.length === 1) focusOnClose.current = switchIn(language)
    run({ kind: 'add', language }, () => t('done.added', { language: nameOf(language) }))
  }

  function remove(language: Locale) {
    focusOnClose.current = ADD
    run({ kind: 'remove', language }, () => t('done.removed', { language: nameOf(language) }))
  }

  function makeMain(language: Locale) {
    const earlier = rows.find(({ main }) => main)
    if (earlier !== undefined) focusOnClose.current = moreIn(earlier.locale)
    run({ kind: 'main', language }, () => t('done.main', { language: nameOf(language) }))
  }

  return (
    <div ref={card} data-testid="languages-card">
      <FormSection
        title={t('title')}
        description={t('description')}
        actions={
          canChange && unlisted.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" data-add-language>
                  <PlusIcon aria-hidden />
                  {t('add')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={afterMenu}>
                {unlisted.map((locale) => (
                  <DropdownMenuItem key={locale} onSelect={() => add(locale)}>
                    {nameOf(locale)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : undefined
        }
      >
        <ul className="divide-y" aria-busy={pending}>
          {rows.map((row) => {
            const { locale, main, shown, fromTill, missing } = row
            const language = nameOf(locale)
            return (
              <li key={locale} data-language={locale} className="py-1">
                <div className="flex min-h-11 items-center gap-2">
                  <p className="min-w-0 flex-1 text-sm">
                    <span className="font-medium">{language}</span>
                    <span className="text-muted-foreground">
                      {' · '}
                      {fromTill ? tAll('fields.provenance.till', { source: till }) : t('byYou')}
                    </span>
                  </p>
                  {main || !canChange ? (
                    <span className="text-sm text-muted-foreground">
                      {t(main ? 'main' : shown ? 'on' : 'off')}
                    </span>
                  ) : (
                    <Switch
                      checked={shown}
                      aria-label={t('shows', { language })}
                      onCheckedChange={(on) =>
                        run({ kind: 'show', language: locale, shown: on }, (count) =>
                          on ? t('done.on', { language, count }) : t('done.off', { language }),
                        )
                      }
                    />
                  )}
                  {main || !canChange ? null : (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={t('more', { language })}
                        >
                          <MoreHorizontalIcon />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" onCloseAutoFocus={afterMenu}>
                        {/* Not known yet for a language added this moment: the server's list has it. */}
                        {missing === null ? null : missing === 0 ? (
                          <DropdownMenuItem onSelect={() => makeMain(locale)}>
                            {t('makeMain')}
                          </DropdownMenuItem>
                        ) : (
                          // Not `disabled`: the keyboard would pass over it, and the reason with it.
                          <DropdownMenuItem
                            aria-disabled
                            className="flex-col items-start gap-0 text-muted-foreground focus:text-muted-foreground"
                            onSelect={(event) => event.preventDefault()}
                          >
                            <span>{t('makeMain')}</span>
                            <span className="text-xs">{t('missing', { count: missing })}</span>
                          </DropdownMenuItem>
                        )}
                        {fromTill ? null : (
                          <DropdownMenuItem onSelect={() => remove(locale)}>
                            {tAll('integration.instance.remove.button')}
                          </DropdownMenuItem>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </div>
                <Suspense fallback={<div className={STATUS_LINE} />}>
                  <Status counts={untranslated} locale={locale} language={language} />
                </Suspense>
              </li>
            )
          })}
        </ul>
        <p className="text-sm text-muted-foreground">{t('foot')}</p>
      </FormSection>
    </div>
  )
}
