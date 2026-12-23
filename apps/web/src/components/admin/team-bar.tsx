'use client'

// The bar Restro's team sees on every page of an organisation it has entered (D211): where they
// are, and the way out. Nobody else gets it.
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { leaveOrganization } from '@/server/actions'

/** `md:h-12` is known to the Design page, which fills the window under it (`--team-bar`). */
export function TeamBar({ organization }: { readonly organization: string }) {
  const t = useTranslations('restroTeam')
  const router = useRouter()
  const [pending, startTransition] = useTransition()

  function leave() {
    startTransition(async () => {
      const { ok } = await leaveOrganization().catch(() => ({ ok: false }))
      if (ok) router.push('/organizations')
      else toast.error(t('leaveFailed', { organization }))
    })
  }

  return (
    <section
      aria-label={t('barLabel')}
      className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b bg-muted px-4 py-1.5 text-sm md:h-12 md:flex-nowrap md:py-0 print:hidden"
      data-testid="team-bar"
    >
      <p className="min-w-0 [overflow-wrap:anywhere] md:truncate">{t('bar', { organization })}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={pending}
        onClick={leave}
        data-testid="team-bar-leave"
      >
        {t('leave')}
      </Button>
    </section>
  )
}
