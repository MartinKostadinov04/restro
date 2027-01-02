// Setting up a person's own phone with a one-time code (#1280). Public, and open to somebody signed in
// too: the code says whose phone this becomes, and whoever was signed in here is signed out by it.
import { getTranslations } from 'next-intl/server'

import { PhoneForm } from '@/components/auth/phone-form'
import { LocaleToggle } from '@/components/locale-toggle'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { passkeySite } from '@/server/env'
import { getAccess } from '@/server/session'

export async function generateMetadata() {
  const t = await getTranslations('phone')
  return { title: t('title') }
}

export default async function PhonePage() {
  const [access, t] = await Promise.all([getAccess(), getTranslations('phone')])
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-6 p-6">
      <div className="absolute top-4 right-4">
        <LocaleToggle />
      </div>
      <div className="flex flex-col items-center gap-2 text-center">
        <div className="flex size-10 items-center justify-center rounded-lg bg-primary text-lg font-semibold text-primary-foreground">
          R
        </div>
        <p className="text-xl font-semibold tracking-tight">Restro</p>
      </div>
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>
            <h1>{t('title')}</h1>
          </CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <PhoneForm available={passkeySite() !== null} />
          {access === null ? null : (
            <p className="text-sm text-muted-foreground">{t('ends_other')}</p>
          )}
        </CardContent>
      </Card>
    </main>
  )
}
