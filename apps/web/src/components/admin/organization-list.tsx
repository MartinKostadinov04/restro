'use client'

// Every organisation, for Restro's team to enter one (D211). The search filters as it is typed.
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useState, useTransition } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { enterOrganization } from '@/server/actions'

import type { OrganizationOption } from './organization-switcher'

export function OrganizationList({
  organizations,
}: {
  readonly organizations: readonly OrganizationOption[]
}) {
  const t = useTranslations('restroTeam')
  const router = useRouter()
  const [text, setText] = useState('')
  const [pending, startTransition] = useTransition()

  const looked = text.trim().toLocaleLowerCase()
  const found = organizations.filter(({ name }) => name.toLocaleLowerCase().includes(looked))

  function enter({ id, name }: OrganizationOption) {
    startTransition(async () => {
      const { ok } = await enterOrganization(id).catch(() => ({ ok: false }))
      if (ok) router.push('/venues')
      else toast.error(t('enterFailed', { organization: name }))
    })
  }

  if (organizations.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('empty')}</p>
  }
  return (
    <div className="grid gap-4">
      <Input
        type="search"
        value={text}
        placeholder={t('search')}
        aria-label={t('search')}
        autoComplete="off"
        onChange={(event) => setText(event.target.value)}
        data-testid="organizations-search"
      />
      {found.length === 0 ? (
        <p role="status" className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
          {t('none', { text: text.trim() })}
        </p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="organizations-list">
          {found.map((organization) => (
            <li key={organization.id} className="flex items-center justify-between gap-4 p-3">
              <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
                {organization.name}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={t('enterLabel', { organization: organization.name })}
                onClick={() => enter(organization)}
              >
                {t('enter')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
