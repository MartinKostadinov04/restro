import { FileQuestionIcon } from 'lucide-react'
import Link from 'next/link'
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

// A 404 inside the admin frame (lane 6 step 0, C8): the sidebar around it (the admin layout's) and
// the bar above it, so a deleted venue's old link leaves the person a way on instead of Next's bare
// English page. The venue's own address answers the same 404 for another organisation's venue, and
// says nothing about which it was.
export default async function AdminNotFound() {
  const t = await getTranslations('adminFrame.notFound')
  const tNav = await getTranslations('nav')
  return (
    <>
      <AdminHeader trail={[{ label: tNav('venues'), href: '/venues' }]} current={t('title')} />
      <div className="mx-auto flex w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <Empty data-testid="admin-not-found">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FileQuestionIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>
              <h1>{t('title')}</h1>
            </EmptyTitle>
            <EmptyDescription>{t('description')}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild>
              <Link href="/venues">{t('back')}</Link>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </>
  )
}
