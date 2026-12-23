// /venues/<id>/songs/off: what somebody with a role at the venue is told where they open no screen
// of it (#1265, #1305), instead of the 404 their screens gave. A DJ with song requests off is told
// that; everybody else, a staff-only sign-in and a shared device, that this account has nothing to
// open here. The same frame as the admin's own not-found page, and no more than its words: no screen
// (D161), so no venue header, and nothing about the venue is on it.
import { venuePath } from '@restro/core'
import { Building2Icon, MusicIcon } from 'lucide-react'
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
import { nothingToOpenGuard } from '@/server/venue-page-guard'

const WORDS = { 'songs-off': 'songs.moduleOff', nothing: 'venues.nothingAtVenue' } as const

export async function generateMetadata({ params }: PageProps<'/venues/[venueId]/songs/off'>) {
  const { words } = await nothingToOpenGuard((await params).venueId)
  return { title: (await getTranslations(WORDS[words]))('title') }
}

export default async function NothingToOpenPage({
  params,
}: PageProps<'/venues/[venueId]/songs/off'>) {
  const { venueId, words } = await nothingToOpenGuard((await params).venueId)
  const t = await getTranslations(WORDS[words])
  const tNav = await getTranslations('nav')
  const Icon = words === 'songs-off' ? MusicIcon : Building2Icon
  return (
    <>
      <AdminHeader trail={[{ label: tNav('venues'), href: '/venues' }]} current={t('title')} />
      <div className="mx-auto flex w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <Empty data-testid={words === 'songs-off' ? 'songs-off' : 'nothing-to-open'}>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>
              <h1>{t('title')}</h1>
            </EmptyTitle>
            <EmptyDescription>{t('description')}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild>
              {/* A plain link: the whole page loads anew, so the sidebar lists the venue again as
                  soon as a screen opens. A client-side move would keep the old one. */}
              <a href={venuePath(venueId)}>{t('checkAgain')}</a>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </>
  )
}
