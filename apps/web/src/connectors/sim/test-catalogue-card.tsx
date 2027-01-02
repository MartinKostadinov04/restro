'use client'

// "Load a test catalogue" (#895, D190): a card of the simulated POS's instance panel, beside "Sync
// everything now". Only an operator of Restro's team sees it, and only outside production (the
// page decides; the route and the worker check both again). One `menu.json` of at most 2 MiB for
// one venue that uses this connection: the route lands it and queues the worker, which loads it
// into the simulator and writes the menu. The outcome is a run in the history below.
//
// States: while the file goes up and until its run shows in the history, the button says
// "Loading…" and a line under it says the catalogue is loading (the page refreshes itself, as it
// does while a sync runs). The start is a toast; a refusal is an error toast that stays until it
// is closed and says what to do.
import { MAX_CATALOGUE_UPLOAD_BYTES } from '@restro/core'
import { UploadIcon } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { FormSection } from '@/components/ui/form-section'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { refreshIfReachable, useTimedRefresh } from '@/hooks/use-timed-refresh'
import { Notice } from '@/integration/error-note'
import { REFRESH_INTERVAL_MS } from '@/integration/live-refresh'
import type { InstanceView, RunView } from '@/server/integration/view'

/** The worker's run kind for an upload (apps/worker/src/jobs/catalogue-upload.ts). */
const RUN_KIND = 'catalogue_upload'
/** The route the file goes to (app/api/integrations/test-catalogue/route.ts). */
const ROUTE = '/api/integrations/test-catalogue'
/** How long the card waits for the run before it stops refreshing the page. */
const WAIT_LIMIT_MS = 3 * 60 * 1000

/** The route's refusals that have a line of their own; anything else reads as `server_error`. */
const SERVER_ERRORS = new Set([
  'unauthorized',
  'bad_origin',
  'not_allowed',
  'own_sign_in',
  'not_offered',
  'not_found',
  'empty',
  'too_large',
  'busy',
  'queue_unavailable',
  'server_error',
])

/** The newest finished upload run in the history, or null. */
function latestFinishedUpload(runs: readonly RunView[]): string | null {
  return (
    runs.find(
      (run) => run.kind === RUN_KIND && (run.status === 'completed' || run.status === 'failed'),
    )?.id ?? null
  )
}

type Phase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'uploading' }
  /** Queued: waiting for a finished upload run other than `before`. */
  | { readonly kind: 'waiting'; readonly before: string | null }

export function TestCatalogueCard({ instance }: { instance: InstanceView }) {
  const t = useTranslations('connectors.sim.testCatalogue')
  const formId = useId()
  const toastId = `test-catalogue-${instance.id}`
  const fileInput = useRef<HTMLInputElement>(null)
  const [venueId, setVenueId] = useState<string>(
    instance.venues.length === 1 ? (instance.venues[0]?.id ?? '') : '',
  )
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })

  const latest = latestFinishedUpload(instance.runs)
  const waiting = phase.kind === 'waiting' && latest === phase.before
  const busy = phase.kind === 'uploading' || waiting
  useTimedRefresh({ every: REFRESH_INTERVAL_MS, enabled: waiting, quiet: true })

  // The run showed up (or the wait ran out): back to idle.
  useEffect(() => {
    if (phase.kind === 'waiting' && !waiting) setPhase({ kind: 'idle' })
  }, [phase.kind, waiting])
  // The waiting's refreshes stop at the limit, and a run can have finished since the last one (or
  // while the computer slept), so the limit brings one more (#1203): at once on a shown tab, else
  // when it is shown again.
  const router = useRouter()
  const refresh = useRef(router.refresh)
  refresh.current = router.refresh
  const onShown = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (phase.kind !== 'waiting') return
    const timer = setTimeout(() => {
      setPhase({ kind: 'idle' })
      if (document.visibilityState === 'visible') {
        void refreshIfReachable(() => refresh.current())
        return
      }
      const shown = () => {
        if (document.visibilityState !== 'visible') return
        document.removeEventListener('visibilitychange', shown)
        onShown.current = null
        void refreshIfReachable(() => refresh.current())
      }
      onShown.current?.()
      document.addEventListener('visibilitychange', shown)
      onShown.current = () => document.removeEventListener('visibilitychange', shown)
    }, WAIT_LIMIT_MS)
    return () => clearTimeout(timer)
  }, [phase.kind])
  useEffect(() => () => onShown.current?.(), [])

  function refuse(code: string): void {
    toast.error(t(`errors.${code}`), {
      id: toastId,
      duration: Number.POSITIVE_INFINITY,
      closeButton: true,
    })
  }

  /** A refusal before anything is sent, or null when the file may go up. */
  function refusalBeforeUpload(file: File | undefined): string | null {
    if (!instance.venues.some((venue) => venue.id === venueId)) return 'no_venue'
    if (file === undefined) return 'no_file'
    if (file.size === 0) return 'empty'
    if (file.size > MAX_CATALOGUE_UPLOAD_BYTES) return 'too_large'
    return null
  }

  async function load(): Promise<void> {
    const file = fileInput.current?.files?.[0]
    const refusal = refusalBeforeUpload(file)
    if (refusal !== null || file === undefined) {
      refuse(refusal ?? 'no_file')
      return
    }

    toast.dismiss(toastId)
    setPhase({ kind: 'uploading' })
    const before = latest
    let response: Response
    try {
      const query = new URLSearchParams({ integrationId: instance.id, venueId })
      response = await fetch(`${ROUTE}?${query.toString()}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: file,
      })
    } catch {
      setPhase({ kind: 'idle' })
      refuse('network')
      return
    }
    if (response.status === 202) {
      setPhase({ kind: 'waiting', before })
      if (fileInput.current) fileInput.current.value = ''
      toast.success(t('started'), { id: toastId })
      return
    }
    setPhase({ kind: 'idle' })
    const body: unknown = await response.json().catch(() => null)
    const code =
      typeof body === 'object' && body !== null && 'error' in body ? String(body.error) : ''
    refuse(SERVER_ERRORS.has(code) ? code : 'server_error')
  }

  return (
    <FormSection title={t('title')} description={t('description')}>
      <div className="grid gap-5" data-testid="test-catalogue">
        {instance.venues.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('noVenue')}</p>
        ) : (
          <>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor={`${formId}-venue`}>{t('venue')}</Label>
              <Select value={venueId} onValueChange={setVenueId} disabled={busy}>
                <SelectTrigger
                  id={`${formId}-venue`}
                  className="w-full"
                  data-testid="test-catalogue-venue"
                >
                  <SelectValue placeholder={t('venuePlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {instance.venues.map((venue) => (
                    <SelectItem key={venue.id} value={venue.id}>
                      {venue.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid min-w-0 gap-1.5">
              <Label htmlFor={`${formId}-file`}>{t('file')}</Label>
              <Input
                ref={fileInput}
                id={`${formId}-file`}
                type="file"
                accept="application/json,.json"
                disabled={busy}
                data-testid="test-catalogue-file"
                aria-describedby={`${formId}-file-description`}
              />
              <p id={`${formId}-file-description`} className="text-xs text-muted-foreground">
                {t('fileHelp')}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                onClick={() => void load()}
                disabled={busy}
                data-testid="test-catalogue-load"
              >
                <UploadIcon aria-hidden className={busy ? 'animate-pulse' : undefined} />
                {busy ? t('loading') : t('button')}
              </Button>
            </div>
            {busy ? <Notice>{t('started')}</Notice> : null}
          </>
        )}
      </div>
    </FormSection>
  )
}
