'use client'

// Settings › Song requests (#529; D171, D162, D169): the venue's own song-request settings, in the
// rows every settings list uses (`SettingRow`). Every control saves at once with Undo ("a single
// reversible write"): nothing here is a form saved as a whole. Writes go through the song commands,
// which need `settings.songs` and the person's own sign-in; a role without it sees the same values
// as text. The price is typed as an amount and sent in minor units through the money module (rule
// 8). Each save also rewrites the published queue file (`server/settings/songs-file.ts`): names and
// the switch decide its contents.
import { decimalToMinor, MoneyError, minorToDecimal } from '@restro/core'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'

import { FieldError } from '@/components/ui/field-error'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import {
  clearSongPricesAction,
  saveSongPricesAction,
  saveSongSetSizeAction,
  saveSongSettingsAction,
} from '@/server/settings/songs-actions'
import type { SongsSettingsView } from '@/server/settings/songs-view'
import { useMoney } from '@/service/money'
import { ReadOnlyLine } from '@/service/section-notices'
import { SettingRow, SettingValue } from '@/service/settings-row'
import { useSettingsRun } from '@/service/use-settings-run'

type Runner = ReturnType<typeof useSettingsRun>
type Answer = Awaited<ReturnType<typeof saveSongSettingsAction>>

/** The switches, by the key the command takes. */
type SwitchKey =
  | 'requestsOn'
  | 'freeRequestsOn'
  | 'tiedGreetingsOn'
  | 'freeStandingGreetingsOn'
  | 'freeTiedGreetingsOn'
  | 'freeStandaloneGreetingsOn'
  | 'showGuestNames'

/** The numbers saved through `song_settings.set`, with the command's own bounds. */
type NumberKey = 'autoStopMinutes' | 'sameSongMinutes' | 'releaseMinutes' | 'freeRequestsPerGuest'
const BOUNDS: Record<NumberKey | 'awaitingSetSize', { min: number; max: number }> = {
  awaitingSetSize: { min: 1, max: 20 },
  autoStopMinutes: { min: 0, max: 240 },
  sameSongMinutes: { min: 0, max: 1440 },
  releaseMinutes: { min: 5, max: 720 },
  freeRequestsPerGuest: { min: 1, max: 20 },
}

/** The words each setting goes by in a toast and in an error. */
const NAMES: Record<SwitchKey | NumberKey | 'awaitingSetSize', string> = {
  requestsOn: 'sg_on',
  freeRequestsOn: 'sg_free',
  tiedGreetingsOn: 'sg_tied_on',
  freeStandingGreetingsOn: 'sg_alone_on',
  freeTiedGreetingsOn: 'sg_tied_free',
  freeStandaloneGreetingsOn: 'sg_alone_free',
  showGuestNames: 'sg_names',
  autoStopMinutes: 'sg_stop',
  sameSongMinutes: 'sg_same',
  releaseMinutes: 'sg_release',
  freeRequestsPerGuest: 'sg_free_cap',
  awaitingSetSize: 'sg_set',
}

function SwitchRow({
  id,
  label,
  description,
  saved,
  can,
  pending,
  onChange,
}: {
  id: string
  label: string
  description: string
  saved: boolean
  can: boolean
  pending: boolean
  onChange: (next: boolean, revert: () => void) => void
}) {
  const t = useTranslations('ownerSettings')
  // The choice shows at once; it follows the saved value and returns to it if a save fails.
  const [shown, setShown] = useState(saved)
  useEffect(() => setShown(saved), [saved])
  return (
    <SettingRow label={label} htmlFor={id} description={description}>
      {can ? (
        <Switch
          id={id}
          checked={shown}
          disabled={pending}
          onCheckedChange={(next) => {
            setShown(next)
            onChange(next, () => setShown(saved))
          }}
          aria-describedby={`${id}-description`}
          data-testid={id}
        />
      ) : (
        <SettingValue testId={`${id}-value`}>{saved ? t('rs_on') : t('rs_off')}</SettingValue>
      )}
    </SettingRow>
  )
}

function NumberRow({
  id,
  label,
  description,
  saved,
  bounds,
  can,
  pending,
  onSave,
}: {
  id: string
  label: string
  description: string
  saved: number
  bounds: { min: number; max: number }
  can: boolean
  pending: boolean
  onSave: (value: number) => void
}) {
  const t = useTranslations('ownerSettings')
  const [text, setText] = useState(String(saved))
  const [problem, setProblem] = useState(false)
  useEffect(() => {
    setText(String(saved))
    setProblem(false)
  }, [saved])

  function save() {
    const typed = text.trim()
    if (typed === String(saved)) {
      setProblem(false)
      return
    }
    const value = Number(typed)
    if (typed === '' || !Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      setProblem(true)
      return
    }
    setProblem(false)
    onSave(value)
  }

  return (
    <SettingRow label={label} htmlFor={id} description={description}>
      {can ? (
        <div className="grid grid-cols-1 gap-1">
          <Input
            id={id}
            inputMode="numeric"
            className="w-24 max-w-full"
            value={text}
            disabled={pending}
            aria-invalid={problem ? true : undefined}
            // What went wrong first, then what the setting does (#1003): a refusal is no use read
            // after the explanation of the field that refused it.
            aria-describedby={[problem ? `${id}-problem` : null, `${id}-description`]
              .filter((each) => each !== null)
              .join(' ')}
            data-testid={id}
            onChange={(event) => {
              setText(event.target.value)
              setProblem(false)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') save()
              if (event.key === 'Escape') {
                setText(String(saved))
                setProblem(false)
              }
            }}
            onBlur={save}
          />
          <FieldError id={`${id}-problem`}>{problem ? t('sg_bad', bounds) : null}</FieldError>
        </div>
      ) : (
        <SettingValue testId={`${id}-value`}>{saved}</SettingValue>
      )}
    </SettingRow>
  )
}

/**
 * One price, typed as an amount. Where the price may be none, an empty field is that none: it says
 * "not offered" unless the row gives it a word of its own, as the request price does (#991).
 */
function AmountRow({
  id,
  label,
  description,
  savedMinor,
  optional,
  emptyLabel,
  currency,
  can,
  pending,
  onSave,
}: {
  id: string
  label: string
  description: string
  savedMinor: number | null
  optional: boolean
  /** What an empty field says where the price may be none; "not offered" unless a row says else. */
  emptyLabel?: string
  currency: string
  can: boolean
  pending: boolean
  onSave: (minor: number | null) => void
}) {
  const t = useTranslations('ownerSettings')
  const money = useMoney()
  const savedText = savedMinor === null ? '' : minorToDecimal(savedMinor)
  const [text, setText] = useState(savedText)
  const [problem, setProblem] = useState(false)
  useEffect(() => {
    setText(savedText)
    setProblem(false)
  }, [savedText])

  function save() {
    const typed = text.trim()
    if (typed === savedText) {
      setProblem(false)
      return
    }
    if (typed === '') {
      if (optional) {
        setProblem(false)
        onSave(null)
      } else setProblem(true)
      return
    }
    let minor: number
    try {
      minor = decimalToMinor(typed.replace(',', '.'))
    } catch (error) {
      if (!(error instanceof MoneyError)) throw error
      setProblem(true)
      return
    }
    if (minor < 1) {
      setProblem(true)
      return
    }
    setProblem(false)
    onSave(minor)
  }

  return (
    <SettingRow label={label} htmlFor={id} description={description}>
      {can ? (
        <div className="grid grid-cols-1 gap-1">
          <div className="flex items-center gap-2">
            <Input
              id={id}
              inputMode="decimal"
              className="w-28 max-w-full"
              value={text}
              placeholder={optional ? (emptyLabel ?? t('sg_not_offered')) : undefined}
              disabled={pending}
              aria-invalid={problem ? true : undefined}
              // The problem first where there is one, and the row's description with it: a screen
              // reader reads what went wrong, then what the setting does (#991, #1003).
              aria-describedby={[problem ? `${id}-problem` : null, `${id}-description`]
                .filter((each) => each !== null)
                .join(' ')}
              data-testid={id}
              onChange={(event) => {
                setText(event.target.value)
                setProblem(false)
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') save()
                if (event.key === 'Escape') {
                  setText(savedText)
                  setProblem(false)
                }
              }}
              onBlur={save}
            />
            <span className="text-sm text-muted-foreground">{currency}</span>
          </div>
          <FieldError id={`${id}-problem`}>{problem ? t('sg_price_bad') : null}</FieldError>
        </div>
      ) : (
        <SettingValue testId={`${id}-value`}>
          {savedMinor === null ? t('sg_not_offered') : money(savedMinor, currency)}
        </SettingValue>
      )}
    </SettingRow>
  )
}

export function SongsPanel({ view }: { view: SongsSettingsView }) {
  const t = useTranslations('ownerSettings')
  const runner: Runner = useSettingsRun(view.email)
  const { pending, run } = runner
  const money = useMoney()
  const { settings, venueId } = view
  const can = view.canChange
  const prices = settings.prices
  /**
   * The venue has set no price, so every request it takes is free (D196). The rows that only mean
   * something beside a price are not shown: the free-requests switch, which is moot where there is
   * nothing to be free of, and the two greeting prices, since a greeting rides along free and a
   * price on one would charge for it. The two no-charge switches are the mirror, shown only here,
   * because beside a price it is the price that decides (#990). The price row says so where the
   * owner is looking.
   */
  const noPrice = prices === null
  /**
   * What the venue last charged for a greeting, where it has taken its price away (#999). An owner
   * who said songs are free tonight did not say forget what a greeting costs, and clearing lost
   * nothing: the ended price row keeps both amounts. So setting a price again sends these rather
   * than nulls. Null while a price stands, since `prices` carries them then.
   *
   * **The remembering is this screen's, deliberately, and not `song_prices.set`'s.** A command that
   * substituted remembered values for the nulls it was given would make "take no greeting" and
   * "take what you took before" the same request, and the one write path should mean what it says.
   * The cost of that choice, which the ticket's title hides: a caller that sets a price without
   * going through this panel still sends nulls, and nothing brings the greeting prices back.
   */
  const before = settings.greetingPricesBefore

  /**
   * The refusals this screen words itself. `no_price` is the greeting price asked for with no
   * request price (`setPrices` below): since D196 nothing else produces it, and the sentence says
   * which price to set first.
   */
  const words = (error: string): string | undefined =>
    error === 'no_price' ? t('sg_no_price') : undefined

  function setSwitch(key: SwitchKey, next: boolean, revert: () => void) {
    const previous = settings[key]
    run(() => saveSongSettingsAction({ venueId, [key]: next }), {
      done: t('sg_done', { name: t(NAMES[key]), value: t(next ? 'rs_on' : 'rs_off') }),
      words,
      // The switch shows the saved value again when the save was refused.
      onFail: revert,
      undo: () => saveSongSettingsAction({ venueId, [key]: previous }),
    })
  }

  function setNumber(key: NumberKey, value: number) {
    const previous = settings[key]
    run(() => saveSongSettingsAction({ venueId, [key]: value }), {
      done: t('sg_done', {
        name: t(NAMES[key]),
        value: key === 'freeRequestsPerGuest' ? value : t('st_min', { n: value }),
      }),
      words,
      undo: () => saveSongSettingsAction({ venueId, [key]: previous }),
    })
  }

  function setSize(value: number) {
    const previous = settings.awaitingSetSize
    run(() => saveSongSetSizeAction({ venueId, awaitingSetSize: value }), {
      done: t('sg_done', { name: t(NAMES.awaitingSetSize), value }),
      words,
      undo: () => saveSongSetSizeAction({ venueId, awaitingSetSize: previous }),
    })
  }

  /** The prices go together: a change names the one that moved and keeps the others. */
  function setPrices(
    next: Partial<{
      requestMinor: number
      tiedGreetingMinor: number | null
      freeGreetingMinor: number | null
    }>,
    name: string,
    shown: string,
  ) {
    const now: {
      requestMinor: number | null
      tiedGreetingMinor: number | null
      freeGreetingMinor: number | null
    } =
      prices === null
        ? {
            // Setting the price again brings the greeting prices back as they were (#999), and a
            // greeting price the owner cleared on purpose was already none on that row.
            requestMinor: null,
            tiedGreetingMinor: before?.tiedGreetingMinor ?? null,
            freeGreetingMinor: before?.freeGreetingMinor ?? null,
          }
        : {
            requestMinor: prices.requestMinor,
            tiedGreetingMinor: prices.tiedGreetingMinor,
            freeGreetingMinor: prices.freeGreetingMinor,
          }
    const merged = { ...now, ...next }
    if (merged.requestMinor === null) {
      // A greeting's price waits for the request's: nothing to price a greeting beside.
      run(async () => ({ ok: false as const, error: 'no_price' }), { words })
      return
    }
    run(() => saveSongPricesAction({ venueId, ...merged }), {
      done: t('sg_done', { name, value: shown }),
      words,
      // The first price has nothing to go back to.
      ...(now.requestMinor === null
        ? {}
        : { undo: (): Promise<Answer> => saveSongPricesAction({ venueId, ...now }) }),
    })
  }

  /**
   * Taking the price away (D196): every request from then on is free, and the ones already waiting
   * keep the price they were asked at. Undo puts back what stood, since the clear ends the price
   * row rather than losing what was in it.
   */
  function clearPrice() {
    const now = {
      requestMinor: prices?.requestMinor ?? null,
      tiedGreetingMinor: prices?.tiedGreetingMinor ?? null,
      freeGreetingMinor: prices?.freeGreetingMinor ?? null,
    }
    const was = now.requestMinor
    run(() => clearSongPricesAction({ venueId }), {
      done: t('sg_done', { name: t('sg_price'), value: t('sg_price_free') }),
      words,
      // Nothing to put back where nothing stood: the clear of an already cleared venue is a no-op.
      ...(was === null
        ? {}
        : {
            undo: (): Promise<Answer> =>
              saveSongPricesAction({ venueId, ...now, requestMinor: was }),
          }),
    })
  }

  const amount = (minor: number | null) =>
    minor === null ? t('sg_not_offered') : money(minor, view.currency)

  return (
    <div className="grid grid-cols-1 gap-4" data-testid="songs-panel" aria-busy={pending}>
      <h2 className="text-xl font-semibold tracking-tight">{t('sg_title')}</h2>
      {can ? null : <ReadOnlyLine />}
      <div className="grid grid-cols-1 divide-y rounded-lg border bg-card">
        <SwitchRow
          id="sg-on"
          label={t('sg_on')}
          description={t('sg_on_d')}
          saved={settings.requestsOn}
          can={can}
          pending={pending}
          onChange={(next, revert) => setSwitch('requestsOn', next, revert)}
        />
        {/* Emptying the field takes the price away rather than refusing: a venue may stop charging
            at any time, and then every request is free (D196). Its own word for the empty field —
            "not offered" would say the opposite of what a cleared venue does, which is take every
            request, free. */}
        <AmountRow
          id="sg-price"
          label={t('sg_price')}
          description={noPrice ? t('sg_price_unset_d') : t('sg_price_d')}
          savedMinor={prices?.requestMinor ?? null}
          optional
          emptyLabel={t('sg_price_free')}
          currency={view.currency}
          can={can}
          pending={pending}
          onSave={(minor) =>
            minor === null
              ? clearPrice()
              : setPrices({ requestMinor: minor }, t('sg_price'), amount(minor))
          }
        />
        {/* Not where no price is set: every request is free then (D196), and the switch shown off
            beside "every request is free" would contradict itself. D162's second door — a priced
            venue also taking free requests — is what it is for, so it stays wherever a price is. */}
        {noPrice ? null : (
          <SwitchRow
            id="sg-free"
            label={t('sg_free')}
            description={t('sg_free_d')}
            saved={settings.freeRequestsOn}
            can={can}
            pending={pending}
            onChange={(next, revert) => setSwitch('freeRequestsOn', next, revert)}
          />
        )}
        {/* The cap stays wherever requests are taken, and where no price is set it is the only
            limit on a guest: every request is free there, and the switch above is hidden. So its
            description says the limit covers every request, rather than leaving "free requests"
            reading as a subset of some other, uncapped kind (D196). */}
        <NumberRow
          id="sg-free-cap"
          label={t('sg_free_cap')}
          description={noPrice ? t('sg_free_cap_unset_d') : t('sg_free_cap_d')}
          saved={settings.freeRequestsPerGuest}
          bounds={BOUNDS.freeRequestsPerGuest}
          can={can}
          pending={pending}
          onSave={(value) => setNumber('freeRequestsPerGuest', value)}
        />
        <NumberRow
          id="sg-set"
          label={t('sg_set')}
          description={t('sg_set_d')}
          saved={settings.awaitingSetSize}
          bounds={BOUNDS.awaitingSetSize}
          can={can}
          pending={pending}
          onSave={setSize}
        />
        <NumberRow
          id="sg-same"
          label={t('sg_same')}
          description={t('sg_same_d')}
          saved={settings.sameSongMinutes}
          bounds={BOUNDS.sameSongMinutes}
          can={can}
          pending={pending}
          onSave={(value) => setNumber('sameSongMinutes', value)}
        />
        <NumberRow
          id="sg-stop"
          label={t('sg_stop')}
          description={t('sg_stop_d')}
          saved={settings.autoStopMinutes}
          bounds={BOUNDS.autoStopMinutes}
          can={can}
          pending={pending}
          onSave={(value) => setNumber('autoStopMinutes', value)}
        />
        <NumberRow
          id="sg-release"
          label={t('sg_release')}
          description={t('sg_release_d')}
          saved={settings.releaseMinutes}
          bounds={BOUNDS.releaseMinutes}
          can={can}
          pending={pending}
          onSave={(value) => setNumber('releaseMinutes', value)}
        />
        <SwitchRow
          id="sg-names"
          label={t('sg_names')}
          description={t('sg_names_d')}
          saved={settings.showGuestNames}
          can={can}
          pending={pending}
          onChange={(next, revert) => setSwitch('showGuestNames', next, revert)}
        />
        {/* On at a price-less venue, this switch alone takes no greeting: the ask refuses one
            unless that kind's no-charge switch is on too, and both are off by default (#990). So
            where the plain description would promise what the venue does not do, the row says what
            else is needed. Gated on the kind being on as well, because that is the condition of
            the row it sends the owner to: tied to its referent, "below" cannot name a row the
            screen is not drawing. */}
        <SwitchRow
          id="sg-tied"
          label={t('sg_tied_on')}
          description={
            noPrice && settings.tiedGreetingsOn ? t('sg_tied_on_unset_d') : t('sg_tied_on_d')
          }
          saved={settings.tiedGreetingsOn}
          can={can}
          pending={pending}
          onChange={(next, revert) => setSwitch('tiedGreetingsOn', next, revert)}
        />
        {/* Whether that kind may be given away (D196), directly under the switch that takes it and
            drawn only while it is on: off, the row says nothing a venue could act on, and the
            dependency needs no words of its own. And only where a request can be free at all: with
            no price set every request is, and beside a price only when the venue has opened the
            free door (`sg-free`, D162), where a guest may choose a free request. There this switch
            decides exactly one thing, whether a greeting rides along free on that free request
            (the command reads it on the free path, `free_greeting_not_allowed`). Beside a price
            with the door shut it decides nothing, because no request is free — the mirror of the
            greeting price below, which is the row that means something there. The standalone kind
            (`sg-alone-free`) keeps its price-less gate: the free door is for songs only (#992). */}
        {(noPrice || settings.freeRequestsOn) && settings.tiedGreetingsOn ? (
          <SwitchRow
            id="sg-tied-free"
            label={t('sg_tied_free')}
            description={t('sg_tied_free_d')}
            saved={settings.freeTiedGreetingsOn}
            can={can}
            pending={pending}
            onChange={(next, revert) => setSwitch('freeTiedGreetingsOn', next, revert)}
          />
        ) : null}
        {/* A greeting rides along free where the venue has set no price (D196), so there is no
            greeting price to set: a set one would charge for the greeting on a free request. */}
        {noPrice ? null : (
          <AmountRow
            id="sg-tied-price"
            label={t('sg_tied_price')}
            description={t('sg_greeting_price_d')}
            savedMinor={prices?.tiedGreetingMinor ?? null}
            optional
            currency={view.currency}
            can={can}
            pending={pending}
            onSave={(minor) =>
              setPrices({ tiedGreetingMinor: minor }, t('sg_tied_price'), amount(minor))
            }
          />
        )}
        {/* The same for the kind sent on its own, on the same condition and for the same reason. */}
        <SwitchRow
          id="sg-alone"
          label={t('sg_alone_on')}
          description={
            noPrice && settings.freeStandingGreetingsOn
              ? t('sg_alone_on_unset_d')
              : t('sg_alone_on_d')
          }
          saved={settings.freeStandingGreetingsOn}
          can={can}
          pending={pending}
          onChange={(next, revert) => setSwitch('freeStandingGreetingsOn', next, revert)}
        />
        {/* The same, for the kind sent on its own: its kind on, and no price set. */}
        {noPrice && settings.freeStandingGreetingsOn ? (
          <SwitchRow
            id="sg-alone-free"
            label={t('sg_alone_free')}
            description={t('sg_alone_free_d')}
            saved={settings.freeStandaloneGreetingsOn}
            can={can}
            pending={pending}
            onChange={(next, revert) => setSwitch('freeStandaloneGreetingsOn', next, revert)}
          />
        ) : null}
        {/* As the tied greeting's price: nothing to price a greeting beside (D196). */}
        {noPrice ? null : (
          <AmountRow
            id="sg-alone-price"
            label={t('sg_alone_price')}
            description={t('sg_greeting_price_d')}
            savedMinor={prices?.freeGreetingMinor ?? null}
            optional
            currency={view.currency}
            can={can}
            pending={pending}
            onSave={(minor) =>
              setPrices({ freeGreetingMinor: minor }, t('sg_alone_price'), amount(minor))
            }
          />
        )}
      </div>
      {runner.dialog}
    </div>
  )
}
