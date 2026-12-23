// /venues/<id>/songs/off: what a DJ is told where the venue's song requests are off (#1265), instead
// of the 404 their one screen gave. The same frame as the admin's own not-found page, and no more
// than its words: no screen (D161), so no venue header, and nothing about the venue is on it.
import { venuePath } from '@restro/core'
import { MusicIcon } from 'lucide-react'
import { getTranslations } from 'next-intl/server'

import { AdminHeader } from '@/components/admin/admin-header'
import { Button } from '@/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty'
import { songsOffGuard } from '@/server/venue-page-guard'

export async function generateMetadata() {
  return { title: (await getTranslations('songs.moduleOff'))('title') }
}

export default async function SongsOffPage({ params }: PageProps<'/venues/[venueId]/songs/off'>) {
  const { venueId } = await songsOffGuard((await params).venueId)
  const t = await getTranslations('songs.moduleOff')
  const tNav = await getTranslations('nav')
  return (
    <>
      <AdminHeader trail={[{ label: tNav('venues'), href: '/venues' }]} current={t('title')} />
      <div className="mx-auto flex w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <Empty data-testid="songs-off">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <MusicIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>
              <h1>{t('title')}</h1>
            </EmptyTitle>
            <EmptyDescription>{t('description')}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild>
              {/* A plain link: the whole page loads anew, so the sidebar lists the venue again as
                  soon as song requests are on. A client-side move would keep the old one. */}
              <a href={venuePath(venueId)}>{t('checkAgain')}</a>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </>
  )
}
