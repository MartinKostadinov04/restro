'use client'

import { TriangleAlertIcon } from 'lucide-react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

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

// A page that failed to render, inside the admin frame (lane 6 step 0, C8): the sidebar stays (the
// layout above is not part of what failed) and the person can try again or go back. What went
// wrong is never drawn: the digest stays in the server's log.
export default function AdminError({
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  const t = useTranslations('adminFrame.error')
  const tNav = useTranslations('nav')
  return (
    <>
      <AdminHeader trail={[{ label: tNav('venues'), href: '/venues' }]} current={t('title')} />
      <div className="mx-auto flex w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
        <Empty data-testid="admin-error">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <TriangleAlertIcon aria-hidden />
            </EmptyMedia>
            <EmptyTitle>
              <h1>{t('title')}</h1>
            </EmptyTitle>
            <EmptyDescription>{t('description')}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row justify-center">
            <Button onClick={reset}>{t('retry')}</Button>
            <Button asChild variant="outline">
              <Link href="/venues">{t('back')}</Link>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </>
  )
}
