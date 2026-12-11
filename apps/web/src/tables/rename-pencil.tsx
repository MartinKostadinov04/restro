'use client'

// The pencil that opens a name in place (the Rename pattern, docs/guides/operational-screens.md):
// the area's name or a table's name in the Table manager. When the name field closes the focus
// comes back to it (WCAG 2.4.3).
import { PencilIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'

import { Button } from '@/components/ui/button'
import { useFocusAfterRename } from '@/composer/rename-field'

export function RenamePencil({
  name,
  editing,
  disabled,
  onClick,
  testId,
}: {
  /** What is renamed, for the button's name ("Rename Terrace"). */
  name: string
  editing: boolean
  disabled: boolean
  onClick: () => void
  testId: string
}) {
  const t = useTranslations('composer.rename')
  const pencil = useFocusAfterRename(editing)
  return (
    <Button
      ref={pencil}
      type="button"
      variant="ghost"
      size="icon-sm"
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      <PencilIcon aria-hidden />
      <span className="sr-only">{t('item', { name })}</span>
    </Button>
  )
}
