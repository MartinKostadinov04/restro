'use client'

// The tablet's half of pairing (D153, #311): the code from Settings › Staff and roles › Add a
// device, sent to Better Auth's API (`/api/auth/device/pair`) so its rate limit and origin check
// apply, as the sign-in's do. A right code signs this browser in as the venue's shared device;
// anything else says which way it went, and nothing is kept.
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { alertsHere, keepOnlyMyAlertsHere } from '@/service/push-device'

type PairError = 'code_wrong' | 'code_expired' | 'code_locked' | 'too_many' | 'failed'

const ERRORS: ReadonlySet<string> = new Set([
  'code_wrong',
  'code_expired',
  'code_locked',
  'too_many',
  'failed',
])

export function PairForm() {
  const t = useTranslations('pair')
  const router = useRouter()
  const [code, setCode] = useState('')
  const [error, setError] = useState<PairError | null>(null)
  const [busy, setBusy] = useState(false)
  // Until the page is interactive the button stays disabled (the login form's reason).
  const [ready, setReady] = useState(false)
  useEffect(() => setReady(true), [])

  async function pair() {
    setError(null)
    setBusy(true)
    try {
      // Whoever was signed in here until now gets no more alerts on what becomes the venue's tablet.
      const alerts = await alertsHere()
      const response = await fetch('/api/auth/device/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, ...(alerts === null ? {} : { alerts }) }),
      })
      if (response.status === 429) {
        setError('too_many')
        return
      }
      const answer = (await response.json().catch(() => null)) as {
        ok?: boolean
        error?: string
      } | null
      if (answer?.ok === true) {
        await keepOnlyMyAlertsHere()
        router.replace('/')
        router.refresh()
        return
      }
      const failure = answer?.error ?? 'failed'
      setError(ERRORS.has(failure) ? (failure as PairError) : 'failed')
    } catch {
      setError('failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <form
      method="post"
      className="grid gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        void pair()
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="pair-code">{t('code')}</Label>
        <Input
          id="pair-code"
          value={code}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
          maxLength={20}
          placeholder="ABC-DEF-GHJ"
          className="font-mono text-lg tracking-widest"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'pair-error' : undefined}
          onChange={(event) => setCode(event.target.value)}
        />
      </div>
      {error ? (
        <p
          id="pair-error"
          className="text-sm text-destructive"
          role="alert"
          data-testid="pair-error"
        >
          {t(`error.${error}`)}
        </p>
      ) : null}
      <Button type="submit" disabled={!ready || busy || code.trim() === ''}>
        {busy ? t('going') : t('go')}
      </Button>
    </form>
  )
}
