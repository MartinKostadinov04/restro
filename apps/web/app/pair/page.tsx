// Pairing a bar tablet with the owner's one-time code (D153, #311). Public, like the sign-in page:
// a tablet that is signed in already has nothing to do here.
import { redirect } from 'next/navigation'
import { getTranslations } from 'next-intl/server'

import { PairForm } from '@/components/auth/pair-form'
import { LocaleToggle } from '@/components/locale-toggle'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { getAccess } from '@/server/session'

export async function generateMetadata() {
  const t = await getTranslations('pair')
  return { title: t('title') }
}

export default async function PairPage() {
  if (await getAccess()) redirect('/')
  const t = await getTranslations('pair')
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
          <PairForm />
        </CardContent>
      </Card>
    </main>
  )
}
