// /organizations: where a sign-in of Restro's team starts, and comes back to, to enter an
// organisation (D211). For everybody else the address leads to their own start page.
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { OrganizationList } from '@/components/admin/organization-list'
import { TeamBar } from '@/components/admin/team-bar'
import { SignOutButton } from '@/components/auth/sign-out-button'
import { LocaleToggle } from '@/components/locale-toggle'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { requireAccess } from '@/server/session'
import { everyOrganization } from '@/server/staff/team'

export async function generateMetadata() {
  const t = await getTranslations('restroTeam')
  return { title: t('title') }
}

export default async function OrganizationsPage() {
  const access = await requireAccess()
  if (!access.restroTeam) redirect('/')

  const t = await getTranslations('restroTeam')
  return (
    <div className="flex min-h-svh flex-col">
      {access.organization ? <TeamBar organization={access.organization.name} /> : null}
      <main className="mx-auto flex w-full max-w-xl flex-1 flex-col gap-4 p-4 md:p-6">
        <div className="flex justify-end gap-2">
          <LocaleToggle />
          <SignOutButton />
        </div>
        <Card>
          <CardHeader>
            <CardTitle>
              <h1>{t('title')}</h1>
            </CardTitle>
            <CardDescription>{t('line')}</CardDescription>
          </CardHeader>
          <CardContent>
            <OrganizationList organizations={await everyOrganization()} />
          </CardContent>
        </Card>
      </main>
    </div>
  )
}
