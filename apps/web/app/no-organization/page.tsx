import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { NoOrganizationNotice } from '@/components/auth/no-organization-notice'
import { SignOutButton } from '@/components/auth/sign-out-button'
import { LocaleToggle } from '@/components/locale-toggle'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { shownEmail } from '@/lib/shown-email'
import { serverEnv } from '@/server/env'
import { requireAccess, TEAM_PATH } from '@/server/session'

export async function generateMetadata() {
  const t = await getTranslations('noOrganization')
  return { title: t('title') }
}

// A signed-in person who belongs to no organisation has nothing to see: the admin is invite-only.
export default async function NoOrganizationPage() {
  const access = await requireAccess()
  if (access.organization) redirect('/venues')
  if (access.restroTeam) redirect(TEAM_PATH)

  const t = await getTranslations('noOrganization')
  return (
    <main className="flex min-h-svh items-center justify-center p-6">
      {/* The same BG/EN switch as the sign-in page (lane 5 S28). */}
      <div className="absolute top-4 right-4">
        <LocaleToggle />
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            <h1>{t('title')}</h1>
          </CardTitle>
          <CardDescription>
            <NoOrganizationNotice
              email={shownEmail(access.user.email) ?? access.user.name}
              supportEmail={serverEnv().SUPPORT_EMAIL}
            />
          </CardDescription>
        </CardHeader>
        <CardContent>
          <SignOutButton />
        </CardContent>
      </Card>
    </main>
  )
}
