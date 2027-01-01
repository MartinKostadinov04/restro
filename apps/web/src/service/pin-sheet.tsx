'use client'

// The PIN sheet on a shared device (plan §5, Patterns row "Who is acting on a shared device"): the
// action as its title, its consequence in one sentence, "Enter your PIN" or the PIN of somebody
// whose role includes it, four dots, a 3 × 4 pad of 56 px keys, "Leave it". It submits on the fourth digit, so there
// is no confirm tap; a wrong PIN clears the dots and says what to do. The pad also takes the
// keyboard. A right PIN whose role doesn't include the action is told so.
import { DeleteIcon } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import type { TonightResult } from '@/server/tonight/tables'

import { useFailureText } from './failure'
import { CLOSE_44 } from './tab-parts'

/**
 * The PIN a write asks for on a shared device: a person's own, or that of somebody whose role
 * includes this, where the Staff role doesn't or the person the device remembered may not.
 * `pinFor` says which, from the permissions the write needs.
 */
export type PinLevel = 'own' | 'includes'

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'] as const

export function PinSheet({
  title,
  body,
  level,
  onLeave,
  onSubmit,
  wording,
}: {
  title: string
  body: string
  level: PinLevel
  onLeave: () => void
  onSubmit: (pin: string) => Promise<TonightResult>
  /**
   * How a refusal is worded, for a screen outside Tonight whose refusals have their own sentences
   * (Reservations, #327). Left out, Tonight's own words are used: the pad, the dots and "Leave it"
   * are about PINs, not about one screen, so they stay the same everywhere.
   */
  wording?: (
    error: string,
    retryAfterSeconds?: number,
    details?: Readonly<Record<string, unknown>>,
  ) => string
}) {
  const t = useTranslations('tonight')
  const tonightText = useFailureText()
  const failureText = wording ?? tonightText
  const [digits, setDigits] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(false)
  const sending = useRef(false)
  // The digits typed so far, kept beside the state: the fourth digit starts the write, and starting
  // it inside a state updater would set the screen's own state while this sheet renders (RR-93).
  const typed = useRef('')
  const setTyped = useCallback((next: string) => {
    typed.current = next
    setDigits(next)
  }, [])

  const submit = useCallback(
    async (pin: string) => {
      if (sending.current) return
      sending.current = true
      setWaiting(true)
      const result = await onSubmit(pin)
      sending.current = false
      setWaiting(false)
      if (result.ok) return
      setTyped('')
      // The write was refused for the role behind the PIN, which is not a wrong PIN.
      setProblem(
        result.error === 'permission_denied' && wording === undefined
          ? t('pin.staff')
          : result.error === 'pin_wrong'
            ? t('pin.wrong')
            : failureText(result.error, result.retryAfterSeconds, result.details),
      )
    },
    [failureText, onSubmit, setTyped, t, wording],
  )

  const press = useCallback(
    (digit: string) => {
      if (sending.current) return
      setProblem(null)
      if (typed.current.length >= 4) return
      const next = typed.current + digit
      setTyped(next)
      if (next.length === 4) void submit(next)
    },
    [setTyped, submit],
  )
  const erase = useCallback(() => {
    if (sending.current) return
    setProblem(null)
    setTyped(typed.current.slice(0, -1))
  }, [setTyped])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (/^\d$/.test(event.key)) {
        event.preventDefault()
        press(event.key)
      } else if (event.key === 'Backspace') {
        event.preventDefault()
        erase()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [erase, press])

  const key = 'h-14 w-full text-xl tabular-nums'
  return (
    <Dialog open onOpenChange={(open) => !open && onLeave()}>
      <DialogContent className={cn('max-w-sm', CLOSE_44)} data-testid="pin-sheet">
        <DialogHeader className="pr-8">
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{body}</DialogDescription>
        </DialogHeader>
        <p className="text-center text-base font-medium">{t(`pin.${level}`)}</p>
        <div
          role="img"
          aria-label={`${t('pin.label')}: ${digits.length}`}
          className="flex justify-center gap-3"
        >
          {[0, 1, 2, 3].map((index) => (
            <span
              key={index}
              aria-hidden
              className={`size-4 rounded-full border-2 border-foreground ${index < digits.length ? 'bg-foreground' : ''}`}
            />
          ))}
        </div>
        <p role="alert" className="min-h-10 text-center text-sm text-destructive">
          {problem}
        </p>
        <div className="grid grid-cols-3 gap-2" aria-busy={waiting}>
          {KEYS.map((digit) => (
            <Button
              key={digit}
              type="button"
              variant="outline"
              className={key}
              disabled={waiting}
              onClick={() => press(digit)}
            >
              {digit}
            </Button>
          ))}
          <span aria-hidden />
          <Button
            type="button"
            variant="outline"
            className={key}
            disabled={waiting}
            onClick={() => press('0')}
          >
            0
          </Button>
          <Button
            type="button"
            variant="outline"
            className={key}
            disabled={waiting || digits.length === 0}
            onClick={erase}
            aria-label={t('pin.delete')}
          >
            <DeleteIcon aria-hidden className="size-5" />
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" className="h-11" onClick={onLeave}>
            {t('leave')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
