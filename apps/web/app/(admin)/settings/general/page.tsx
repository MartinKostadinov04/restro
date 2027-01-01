import { organizationAddress } from '@restro/core/apply'
import { notFound } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { OrganizationGeneral } from '@/components/admin/organization-general'
import { organizationToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { organizationKeysShown } from '@/server/settings/rights'
import { organizationSettingsGuard } from '@/server/venue-page-guard'

export async function generateMetadata() {
  const t = await getTranslations('settings')
  return { title: t('sections.general') }
}

// Settings -> General (D91): the organisation's name and its address name, the first part of every
// guest address `/m/<organisation>/<venue>` (D84). A server component (U4): it reads the saved
// values and hands them to the form. Who opens it is `organizationSettingsGuard`'s (D157), never a
// shared device; whoever holds `owner.rename` changes the two values, the others see them (the
// action asks it again).
export default async function SettingsGeneralPage() {
  await organizationSettingsGuard()
  const t = await getTranslations('settings')
  const address = await organizationAddress(getPool(), await organizationToShow())
  if (address === null) notFound()
  const held = await organizationKeysShown(['owner.rename'])

  return (
    <section aria-labelledby="settings-general-heading" className="space-y-4">
      <div>
        <h2 id="settings-general-heading" className="text-lg font-semibold tracking-tight">
          {t('sections.general')}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('general.description')}</p>
      </div>
      {/* The form keeps what it saved itself; the values here are where it starts from. */}
      <OrganizationGeneral
        name={address.name}
        slug={address.slug}
        canEdit={held.includes('owner.rename')}
      />
    </section>
  )
}
