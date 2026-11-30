import { useTranslations } from 'next-intl'

import { Skeleton } from '@/components/ui/skeleton'

/**
 * The DJ's screen while it loads: the door's row and two cards as grey blocks, `aria-busy`, and a
 * "Loading…" line for a screen reader. No spinner and no text over it; the pulse is off under
 * reduced motion.
 */
export function SongsSkeleton() {
  const t = useTranslations('songs')
  return (
    <div className="space-y-4" aria-busy="true" data-testid="songs-skeleton">
      <p className="sr-only">{t('loading')}</p>
      <Skeleton aria-hidden className="h-14 w-full motion-reduce:animate-none" />
      <Skeleton aria-hidden className="h-32 w-full motion-reduce:animate-none" />
      <Skeleton aria-hidden className="h-32 w-full motion-reduce:animate-none" />
    </div>
  )
}
