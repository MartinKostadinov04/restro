import { getTranslations } from 'next-intl/server'

import { simOffered } from '@/connectors/server'
import { IntegrationsScreen } from '@/integration/integrations-screen'
import { connectionsToShow } from '@/server/composer/access'
import { getPool } from '@/server/db'
import { serverEnv } from '@/server/env'
import { loadIntegrationsView } from '@/server/integration/service'
import { canManageIntegration } from '@/server/roles'
import { isRestroTeam } from '@/server/staff/acting'
import { organizationSettingsGuard } from '@/server/venue-page-guard'

export async function generateMetadata() {
  const t = await getTranslations('settings')
  return { title: t('sections.integrations') }
}

// Settings -> Integrations (D81): the systems the organisation uses, a tab for each, and in it the
// named connections to that system. A server component (U4): it reads the whole page in one go and
// hands the cards plain data. Owners, admins and members with more than Staff's rights at a venue
// open it, never a shared device (D157, `organizationSettingsGuard`); owners and admins change
// things, the others see it read-only (the actions check the role again).
export default async function SettingsIntegrationsPage() {
  const tenant = await organizationSettingsGuard()
  const { organization } = tenant
  const t = await getTranslations('settings')
  const operator = await isRestroTeam({
    tenantId: organization.id,
    userId: tenant.user.id,
    sessionId: tenant.sessionId,
  })
  const view = await loadIntegrationsView(
    {
      pool: getPool(),
      tenantId: organization.id,
      canManage: canManageIntegration(organization.role),
      operator,
    },
    await connectionsToShow(),
    { sealPublicKey: serverEnv().SEAL_PUBLIC_KEY },
  )
  // "Load a test catalogue" (#895, D190): only Restro's operators, never in production, and only
  // where the deployment has a folder the worker reads uploads from.
  const testCatalogue = simOffered() && serverEnv().CATALOGUE_IMPORT_DIR !== undefined && operator

  return (
    <section aria-labelledby="settings-integrations-heading" className="space-y-4">
      <div>
        <h2 id="settings-integrations-heading" className="text-lg font-semibold tracking-tight">
          {t('sections.integrations')}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('integrations.description')}</p>
      </div>
      <IntegrationsScreen view={view} testCatalogue={testCatalogue} />
    </section>
  )
}
