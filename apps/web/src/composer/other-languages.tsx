'use client'

// A name in the venue's other languages, and the panel that edits them (#1366): for a tag and for
// an attribute.
import type { Locale, LocalizedText } from '@restro/core'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'

export function OtherLanguages({
  label,
  locale,
  languages,
  onOpen,
  testId,
}: {
  label: LocalizedText
  locale: Locale
  languages: readonly Locale[]
  onOpen: (() => void) | undefined
  testId: string
}) {
  const t = useTranslations('composer')
  if (languages.length < 2) return null
  // The line names one language, in the words of this screen's: Bulgarian to an English reader and
  // English to a Bulgarian one. Any other set of languages has the button alone.
  const [other, ...more] = languages.filter((language) => language !== locale)
  const named =
    other !== undefined &&
    more.length === 0 &&
    languages.includes(locale) &&
    other === (locale === 'bg_BG' ? 'en_US' : 'bg_BG')
  const text = other === undefined ? undefined : label[other]
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
      {named ? (
        <span className="[overflow-wrap:anywhere]">
          {text ? t('tagsView.otherName', { n: text }) : t('tagsView.otherNone')}
        </span>
      ) : null}
      {onOpen ? (
        <Button
          type="button"
          variant="link"
          size="sm"
          className="h-auto p-0 phone:min-h-11"
          onClick={onOpen}
          data-testid={testId}
        >
          {t('names.menu')}
        </Button>
      ) : null}
    </p>
  )
}
