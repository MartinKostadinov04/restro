'use client'

// A person's own phone, set up with the code a manager read out to them (#1280). The phone asks for
// its own lock and makes a passkey; from then on the person signs in here with it. Whoever is signed
// in on this browser already may do it too: their sign-in ends and the person of the code is in.
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { lockHere, type PhoneTrouble, passkeysHere, setUpPhone } from '@/service/own-phone'
import { keepOnlyMyAlertsHere } from '@/service/push-device'

/** A trouble with a sentence here; `phone_gone` is a sign-in's, and can't be an answer to a code. */
const worded = (error: PhoneTrouble) => (error === 'phone_gone' ? 'failed' : error)

export function PhoneForm({ available }: { available: boolean }) {
  const t = useTranslations('phone')
  const router = useRouter()
  const [code, setCode] = useState('')
  const [error, setError] = useState<PhoneTrouble | null>(null)
  const [busy, setBusy] = useState(false)
  // Until the page is interactive nothing is known of the phone and the button stays disabled.
  const [phone, setPhone] = useState<
    'asking' | 'ready' | 'doubtful' | 'unsupported' | 'other_browser'
  >('asking')
  useEffect(() => {
    if (!available) return setPhone('unsupported')
    // The phone may have them where this browser has none, such as one inside another app.
    if (!passkeysHere()) return setPhone('other_browser')
    setPhone('ready')
    // A phone that says it has no lock is warned and may still try: some say so and have one.
    void lockHere().then((has) => setPhone(has ? 'ready' : 'doubtful'))
  }, [available])

  async function go() {
    setError(null)
    setBusy(true)
    const answer = await setUpPhone(code)
    if (!answer.ok) {
      setError(answer.error)
      setBusy(false)
      return
    }
    // Whoever had alerts on in this browser before gets none on a phone that isn't theirs.
    if (answer.signedIn) await keepOnlyMyAlertsHere()
    router.replace(answer.signedIn ? '/' : '/login')
    router.refresh()
  }

  const cantSetUp = (
    <>
      {t('error.no_lock_or_unsupported')} {t('error.in_app')}
    </>
  )
  if (phone === 'unsupported' || phone === 'other_browser') {
    return (
      <p className="text-sm" role="alert" data-testid="phone-error">
        {t('error.unsupported')}
        {phone === 'other_browser' ? ` ${t('error.other_browser')}` : null}
      </p>
    )
  }
  return (
    <form
      method="post"
      className="grid gap-4"
      noValidate
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && code.trim() !== '') void go()
      }}
    >
      {phone === 'doubtful' && error !== 'no_lock_or_unsupported' ? (
        <p className="text-sm text-muted-foreground" data-testid="phone-doubt">
          {cantSetUp}
        </p>
      ) : null}
      <div className="grid gap-2">
        <Label htmlFor="phone-code">{t('code')}</Label>
        <Input
          id="phone-code"
          value={code}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          autoFocus
          maxLength={20}
          placeholder="ABC-DEF-GHJ"
          className="h-14 font-mono text-2xl tracking-widest md:text-2xl"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'phone-error' : undefined}
          onChange={(event) => setCode(event.target.value)}
        />
      </div>
      {error ? (
        <p
          id="phone-error"
          className="text-sm text-destructive"
          role="alert"
          data-testid="phone-error"
        >
          {error === 'no_lock_or_unsupported' ? cantSetUp : t(`error.${worded(error)}`)}
        </p>
      ) : null}
      <Button
        type="submit"
        className="min-h-11"
        disabled={phone === 'asking' || busy || code.trim() === ''}
      >
        {busy ? t('going') : t('go')}
      </Button>
    </form>
  )
}
