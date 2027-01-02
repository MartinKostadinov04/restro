'use client'

import { zodResolver } from '@hookform/resolvers/zod'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { authClient } from '@/lib/auth-client'
import { passkeysHere, signInByPasskey, signInTrouble } from '@/service/own-phone'
import { keepOnlyMyAlertsHere } from '@/service/push-device'

const LoginSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
})

type LoginValues = z.infer<typeof LoginSchema>

type LoginError = 'invalid' | 'tooMany' | 'unknown' | 'phone_gone'

/**
 * Email + password sign-in against Better Auth's HTTP API, and above it the way in of whoever set
 * this device up with a code (#1280). There is no sign-up link: invite-only.
 */
export function LoginForm({ next, passkeys }: { next: string; passkeys: boolean }) {
  const t = useTranslations('auth')
  const router = useRouter()
  const [error, setError] = useState<LoginError | null>(null)
  // Until the page is interactive the button stays disabled: a submit before then would be the
  // browser's own form submit, which puts the email and password into the address bar.
  const [ready, setReady] = useState(false)
  const [byPhone, setByPhone] = useState(passkeys)
  const [asking, setAsking] = useState(false)
  useEffect(() => {
    setReady(true)
    setByPhone(passkeys && passkeysHere())
  }, [passkeys])
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginValues>({
    resolver: zodResolver(LoginSchema),
    defaultValues: { email: '', password: '' },
  })

  async function goIn() {
    // The last one here may have left alerts on, and may be somebody else.
    await keepOnlyMyAlertsHere()
    router.replace(next)
    router.refresh()
  }

  async function onSubmit(values: LoginValues) {
    setError(null)
    const { error: failure } = await authClient.signIn.email({
      email: values.email,
      password: values.password,
    })
    if (failure) {
      setError(failure.status === 429 ? 'tooMany' : failure.status === 401 ? 'invalid' : 'unknown')
      return
    }
    await goIn()
  }

  async function signInHere() {
    setError(null)
    setAsking(true)
    const answer = await signInByPasskey('sign_in')
    if (!answer.ok) {
      setError(signInTrouble(answer.error))
      setAsking(false)
      return
    }
    await goIn()
  }

  return (
    // method="post" is only a fallback: if JavaScript failed to load, credentials would not go
    // into the URL.
    <form method="post" onSubmit={handleSubmit(onSubmit)} className="grid gap-4" noValidate>
      {byPhone ? (
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={!ready || asking || isSubmitting}
          onClick={() => void signInHere()}
        >
          {asking ? t('signingIn') : t('phone')}
        </Button>
      ) : null}
      <div className="grid gap-2">
        <Label htmlFor="email">{t('email')}</Label>
        <Input
          id="email"
          type="email"
          autoComplete="username"
          autoFocus
          aria-invalid={errors.email || error ? true : undefined}
          aria-describedby={error ? 'login-error' : undefined}
          {...register('email')}
        />
        {errors.email ? (
          <p className="text-sm text-destructive" role="alert">
            {t('emailInvalid')}
          </p>
        ) : null}
      </div>
      <div className="grid gap-2">
        <Label htmlFor="password">{t('password')}</Label>
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          aria-invalid={errors.password || error ? true : undefined}
          aria-describedby={error ? 'login-error' : undefined}
          {...register('password')}
        />
        {errors.password ? (
          <p className="text-sm text-destructive" role="alert">
            {t('passwordRequired')}
          </p>
        ) : null}
      </div>
      {error ? (
        // Named by both fields, so a screen reader reads it with them (WCAG 3.3.1, lane 5 S29).
        <p
          id="login-error"
          className="text-sm text-destructive"
          role="alert"
          data-testid="login-error"
        >
          {t(`error.${error}`)}
        </p>
      ) : null}
      <Button type="submit" disabled={!ready || asking || isSubmitting}>
        {isSubmitting ? t('signingIn') : t('signIn')}
      </Button>
    </form>
  )
}
