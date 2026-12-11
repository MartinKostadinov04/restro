'use client'

// The "Unsaved" mark a form that is saved as a whole shows while it holds edits (T88). One word,
// one key: the same "Unsaved" the legal details form shows.
import { useTranslations } from 'next-intl'

import { Badge } from '@/components/ui/badge'

export function UnsavedBadge() {
  const t = useTranslations('ownerSettings')
  return (
    <Badge variant="secondary" data-testid="unsaved">
      {t('pa_unsaved')}
    </Badge>
  )
}
