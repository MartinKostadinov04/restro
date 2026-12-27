// @vitest-environment jsdom
// Settings › the venue › Menu languages (D218): the card's rows at a venue with a POS and at one made
// by hand, what each tap sends, what is said after it, Undo, a refusal that puts the list back,
// where the keyboard goes when a control leaves, and what a person without the right reads. The
// action is mocked: who may do what and what reaches the database are `languages-actions.test.ts`'s.
import { LOCALES, type Locale } from '@restro/core'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { changeLanguagesAction } from '@/server/languages-actions'
import type { UntranslatedRows } from '@/server/untranslated'
import { renderWithIntl } from '@/test-utils'

import { type LanguageRow, LanguagesCard } from './languages-card'

const router = vi.hoisted(() => ({ refresh: vi.fn() }))

vi.mock('@/server/languages-actions', () => ({ changeLanguagesAction: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  unstable_rethrow: () => undefined,
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))

const VENUE = 'vn_0000000000000000000001'
/** The till fills German and Italian; the venue added French by hand. */
const ROWS: readonly LanguageRow[] = [
  { locale: 'bg_BG', main: true, shown: true, fromTill: true, missing: 0 },
  { locale: 'de_DE', main: false, shown: false, fromTill: true, missing: 0 },
  { locale: 'fr_FR', main: false, shown: true, fromTill: false, missing: 3 },
  { locale: 'it_IT', main: false, shown: true, fromTill: true, missing: 1 },
]

type Props = ComponentProps<typeof LanguagesCard>

/** The count that failed, or has nothing to say: the list alone. */
const NO_COUNTS: Props['untranslated'] = Promise.resolve(null)

const card = (props: Partial<Props> = {}, locale: 'bg' | 'en' = 'bg') =>
  renderWithIntl(
    <LanguagesCard
      venueId={VENUE}
      till="POS"
      rows={ROWS}
      untranslated={NO_COUNTS}
      canChange
      {...props}
    />,
    { locale },
  )

const row = (locale: Locale) => {
  const found = document.querySelector(`[data-language="${locale}"]`)
  if (!(found instanceof HTMLElement)) throw new Error(`no row for ${locale}`)
  return found
}
const rowsShown = () =>
  [...document.querySelectorAll('[data-language]')].map((one) => one.textContent)
const switchOf = (locale: Locale) => within(row(locale)).getByRole('switch')
const isOn = (locale: Locale) => switchOf(locale).getAttribute('aria-checked') === 'true'
/** The card is back on the list it was given: that is drawn a moment after the answer is said. */
const settled = (locale: Locale, on: boolean) => waitFor(() => expect(isOn(locale)).toBe(on))

beforeEach(() => vi.resetAllMocks())

describe('LanguagesCard: the list', () => {
  it('lists the main language first, each with where it comes from and a switch, at a venue with a POS', () => {
    card()
    expect(screen.getByRole('heading', { name: 'Езици на менюто' })).toBeTruthy()
    expect(rowsShown()).toEqual([
      'Български · От POSОсновен',
      'Немски · От POS',
      'Френски · Добавен от вас',
      'Италиански · От POS',
    ])
    expect(within(row('bg_BG')).queryByRole('switch')).toBeNull()
    expect(within(row('bg_BG')).queryByRole('button')).toBeNull()
    expect(screen.getAllByRole('switch').map((one) => one.getAttribute('aria-label'))).toEqual([
      'Гостите виждат Немски',
      'Гостите виждат Френски',
      'Гостите виждат Италиански',
    ])
    expect([isOn('de_DE'), isOn('fr_FR'), isOn('it_IT')]).toEqual([false, true, true])
  })

  it('says "added by you" for every language of a venue made by hand', () => {
    card({ rows: ROWS.map((one) => ({ ...one, fromTill: false })), till: '' })
    for (const { locale } of ROWS) expect(row(locale).textContent).toContain('Добавен от вас')
    expect(screen.queryByText(/От /)).toBeNull()
  })

  it('is one line without a switch or "…" when the menu has one language', () => {
    card({ rows: ROWS.slice(0, 1) })
    expect(rowsShown()).toEqual(['Български · От POSОсновен'])
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.getAllByRole('button').map((one) => one.textContent)).toEqual(['Добави език'])
  })

  it('gives a person without the right the same list in words, and nothing to press', () => {
    card({ canChange: false, rows: ROWS.map((one) => ({ ...one, missing: null })) })
    expect(rowsShown()).toEqual([
      'Български · От POSОсновен',
      'Немски · От POSИзключен',
      'Френски · Добавен от васВключен',
      'Италиански · От POSВключен',
    ])
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('reads in English where the interface is English', () => {
    card({}, 'en')
    expect(rowsShown().slice(0, 3)).toEqual([
      'Bulgarian · From POSMain',
      'German · From POS',
      'French · Added by you',
    ])
    expect(screen.getByRole('switch', { name: 'Guests see German' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add a language' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'More for German' })).toBeTruthy()
  })
})

/** What the server answers next. */
const answers = (
  answer: Partial<Extract<Awaited<ReturnType<typeof changeLanguagesAction>>, { ok: true }>> = {},
) =>
  vi.mocked(changeLanguagesAction).mockResolvedValueOnce({
    ok: true,
    undo: null,
    missing: 0,
    ...answer,
  })
const refuses = (
  answer: Extract<Awaited<ReturnType<typeof changeLanguagesAction>>, { ok: false }>,
) => vi.mocked(changeLanguagesAction).mockResolvedValueOnce(answer)
/** An answer the test gives when it wants to: until then the change is on its way. */
const waits = () => {
  let answer: (value: Awaited<ReturnType<typeof changeLanguagesAction>>) => void = () => undefined
  vi.mocked(changeLanguagesAction).mockReturnValueOnce(
    new Promise((resolve) => {
      answer = resolve
    }),
  )
  return (value: Awaited<ReturnType<typeof changeLanguagesAction>>) =>
    act(async () => answer(value))
}
const sent = () => vi.mocked(changeLanguagesAction).mock.calls.map(([input]) => input)
/** The last success toast: its sentence, its id and its Undo. */
const lastDone = () => {
  const [message, options] = vi.mocked(toast.success).mock.calls.at(-1) ?? []
  const { id, action } = (options ?? {}) as {
    id?: string
    action?: { label: string; onClick: () => void }
  }
  return { message, id, undo: action }
}
const lastError = () => vi.mocked(toast.error).mock.calls.at(-1) ?? []

describe('LanguagesCard: the switch', () => {
  it('lets guests see a language with one tap, says when, and offers to take it back', async () => {
    const user = userEvent.setup()
    card()
    answers({ undo: { kind: 'show', language: 'de_DE', shown: false } })
    await user.click(switchOf('de_DE'))
    expect(sent()).toEqual([
      { venueId: VENUE, change: { kind: 'show', language: 'de_DE', shown: true } },
    ])
    await waitFor(() =>
      expect(lastDone()).toMatchObject({
        message: 'Немски е включен. Гостите ще го виждат след следващото публикуване.',
        id: 'language:de_DE',
        undo: { label: 'Отмени' },
      }),
    )
  })

  it.each([
    [1, 'Немски е включен. Липсва 1 име, гостите ще го виждат на друг език.'],
    [21, 'Немски е включен. Липсват 21 имена, гостите ще ги виждат на друг език.'],
  ])(
    'says %i missing names when a language with gaps is switched on',
    async (missing, sentence) => {
      const user = userEvent.setup()
      card()
      answers({ missing })
      await user.click(switchOf('de_DE'))
      await waitFor(() => expect(lastDone().message).toBe(sentence))
    },
  )

  it('stops showing a language with one tap', async () => {
    const user = userEvent.setup()
    card()
    // The server answers what the language misses for this change too; only switching on says it.
    answers({ undo: { kind: 'show', language: 'fr_FR', shown: true }, missing: 3 })
    await user.click(switchOf('fr_FR'))
    expect(sent()).toEqual([
      { venueId: VENUE, change: { kind: 'show', language: 'fr_FR', shown: false } },
    ])
    await waitFor(() =>
      expect(lastDone().message).toBe(
        'Френски е изключен. Гостите няма да го виждат след следващото публикуване. Текстовете се пазят.',
      ),
    )
  })

  it('sends what the server said takes the change back, and nothing more is said', async () => {
    const user = userEvent.setup()
    card()
    answers({ undo: { kind: 'show', language: 'de_DE', shown: false } })
    await user.click(switchOf('de_DE'))
    await waitFor(() => expect(lastDone().undo).toBeDefined())
    answers({ undo: { kind: 'show', language: 'de_DE', shown: true } })
    await act(async () => lastDone().undo?.onClick())
    expect(sent().at(-1)).toEqual({
      venueId: VENUE,
      change: { kind: 'show', language: 'de_DE', shown: false },
    })
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it('says only its own change: no Undo of the one before, and no refusal that stays', async () => {
    const user = userEvent.setup()
    // Sonner keeps, for a toast with the same id, everything the new one does not name.
    const { toast: real, Toaster } = await vi.importActual<typeof import('sonner')>('sonner')
    vi.mocked(toast.success).mockImplementation(real.success)
    vi.mocked(toast.error).mockImplementation(real.error)
    render(<Toaster />)
    card()
    answers({ undo: { kind: 'show', language: 'de_DE', shown: false } })
    await user.click(switchOf('de_DE'))
    expect(await screen.findByRole('button', { name: 'Отмени' })).toBeTruthy()
    await settled('de_DE', false)

    refuses({ ok: false, error: 'invalid' })
    await user.click(switchOf('de_DE'))
    expect(await screen.findByText('Някой друг вече промени това.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Отмени' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close toast' })).toBeTruthy()
    await settled('de_DE', false)

    // Nothing changed this time: there is nothing to take back.
    answers()
    await user.click(switchOf('de_DE'))
    expect(await screen.findByText(/^Немски е включен\./)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Отмени' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close toast' })).toBeNull()
  })

  it('turns at once and keeps the keyboard on the switch while the change is on its way', async () => {
    const user = userEvent.setup()
    card()
    const answer = waits()
    await user.click(switchOf('de_DE'))
    expect(isOn('de_DE')).toBe(true)
    expect(document.activeElement).toBe(switchOf('de_DE'))
    await answer({ ok: true, undo: null, missing: 0 })
  })

  it('goes back when it is refused, says why, and reads the list again', async () => {
    const user = userEvent.setup()
    card()
    const answer = waits()
    await user.click(switchOf('de_DE'))
    await answer({ ok: false, error: 'invalid' })
    await settled('de_DE', false)
    expect(lastError()).toEqual([
      'Някой друг вече промени това.',
      { id: 'language:de_DE', duration: Number.POSITIVE_INFINITY, closeButton: true },
    ])
    expect(router.refresh).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
  })

  it.each([
    ['bg', 'Гостите виждат Немски', 'Вече не може да се отмени: езиците са променени след това.'],
    ['en', 'Guests see German', 'This can no longer be undone: the languages have changed since.'],
  ] as const)('says in %s that an Undo no longer applies', async (locale, shows, sentence) => {
    const user = userEvent.setup()
    card({}, locale)
    answers({ undo: { kind: 'show', language: 'de_DE', shown: false } })
    await user.click(screen.getByRole('switch', { name: shows }))
    await waitFor(() => expect(lastDone().undo).toBeDefined())
    refuses({ ok: false, error: 'invalid' })
    await act(async () => lastDone().undo?.onClick())
    await waitFor(() => expect(lastError()[0]).toBe(sentence))
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('says a right that was taken away in the meantime', async () => {
    const user = userEvent.setup()
    card()
    refuses({ ok: false, error: 'forbidden' })
    await user.click(switchOf('de_DE'))
    await waitFor(() => expect(lastError()[0]).toBe('Нямате право да променяте това.'))
  })

  it('goes back when the connection is down', async () => {
    const user = userEvent.setup()
    card()
    vi.mocked(changeLanguagesAction).mockRejectedValueOnce(new Error('offline'))
    await user.click(switchOf('de_DE'))
    await waitFor(() =>
      expect(lastError()[0]).toBe('Не се запази. Проверете връзката и опитайте пак.'),
    )
    await settled('de_DE', false)
    // Asking for the page again without a connection would leave the screen.
    expect(router.refresh).not.toHaveBeenCalled()
  })
})

const addButton = () => screen.getByRole('button', { name: 'Добави език' })
const moreButton = (name: string) => screen.getByRole('button', { name: `Още за ${name}` })
const choices = () => screen.getAllByRole('menuitem').map((one) => one.textContent)

describe('LanguagesCard: adding and removing', () => {
  it('adds a language in two taps, from those that are not listed yet', async () => {
    const user = userEvent.setup()
    card()
    await user.click(addButton())
    expect(choices()).toEqual([
      'Английски',
      'Испански',
      'Румънски',
      'Руски',
      'Сръбски',
      'Гръцки',
      'Турски',
    ])
    const answer = waits()
    await user.click(screen.getByRole('menuitem', { name: 'Испански' }))
    expect(sent()).toEqual([{ venueId: VENUE, change: { kind: 'add', language: 'es_ES' } }])
    // At once, off, and where the server's own list will have it: after German, before French.
    expect(rowsShown()[2]).toBe('Испански · Добавен от вас')
    expect(isOn('es_ES')).toBe(false)
    await answer({
      ok: true,
      undo: { kind: 'remove', language: 'es_ES', shown: false },
      missing: 0,
    })
    expect(lastDone()).toMatchObject({
      message: 'Испански е добавен. Включете го, когато преводът е готов.',
      id: 'language:es_ES',
      undo: { label: 'Отмени' },
    })
  })

  it('does not offer to add when all eleven are listed', () => {
    card({
      rows: LOCALES.map((locale, at) => ({
        locale,
        main: at === 0,
        shown: at === 0,
        fromTill: false,
        missing: 0,
      })),
    })
    expect(document.querySelectorAll('[data-language]')).toHaveLength(11)
    expect(screen.queryByRole('button', { name: 'Добави език' })).toBeNull()
  })

  it('removes a language added by hand in two taps, and says its texts are kept', async () => {
    const user = userEvent.setup()
    card()
    await user.click(moreButton('Френски'))
    expect(choices()).toEqual(['Направи основенЛипсват 3 имена. Добавете ги в Студио.', 'Премахни'])
    const answer = waits()
    await user.click(screen.getByRole('menuitem', { name: 'Премахни' }))
    expect(sent()).toEqual([{ venueId: VENUE, change: { kind: 'remove', language: 'fr_FR' } }])
    expect(document.querySelector('[data-language="fr_FR"]')).toBeNull()
    await answer({
      ok: true,
      undo: { kind: 'add', language: 'fr_FR', shown: true },
      missing: 0,
    })
    expect(lastDone()).toMatchObject({
      message: 'Френски е премахнат. Текстовете се пазят и се връщат, ако го добавите пак.',
      id: 'language:fr_FR',
      undo: { label: 'Отмени' },
    })
  })

  it('has no "Remove" for a language the POS fills', async () => {
    const user = userEvent.setup()
    card()
    await user.click(moreButton('Немски'))
    expect(choices()).toEqual(['Направи основен'])
  })
})

describe('LanguagesCard: the main language', () => {
  it('makes a language the main one in two taps, and it is on from then', async () => {
    const user = userEvent.setup()
    card()
    await user.click(moreButton('Немски'))
    const answer = waits()
    await user.click(screen.getByRole('menuitem', { name: 'Направи основен' }))
    expect(sent()).toEqual([{ venueId: VENUE, change: { kind: 'main', language: 'de_DE' } }])
    expect(rowsShown().slice(0, 2)).toEqual(['Немски · От POSОсновен', 'Български · От POS'])
    expect(isOn('bg_BG')).toBe(true)
    await answer({ ok: true, undo: { kind: 'undo_main', language: 'bg_BG' }, missing: 0 })
    expect(lastDone()).toMatchObject({
      message: 'Немски вече е основният език',
      id: 'language:main',
      undo: { label: 'Отмени' },
    })
    // An earlier toast about German could take back something this change has settled.
    expect(vi.mocked(toast.dismiss).mock.calls).toEqual([['language:de_DE']])
    answers()
    await act(async () => lastDone().undo?.onClick())
    expect(sent().at(-1)).toEqual({
      venueId: VENUE,
      change: { kind: 'undo_main', language: 'bg_BG' },
    })
  })

  it.each([
    ['Френски', 'Липсват 3 имена. Добавете ги в Студио.'],
    ['Италиански', 'Липсва 1 име. Добавете го в Студио.'],
  ])(
    'is not offered for %s while names are missing in it, and says how many',
    async (name, gap) => {
      const user = userEvent.setup()
      card()
      await user.click(moreButton(name))
      // One name for a screen reader: what it is and why it is not available.
      const choice = screen.getByRole('menuitem', {
        name: new RegExp(`^Направи основен\\s*${gap}$`),
      })
      expect(choice.getAttribute('aria-disabled')).toBe('true')
      // The keyboard reaches it, so a person who does not see the screen hears the number too.
      expect(choice.hasAttribute('data-disabled')).toBe(false)
      await user.click(choice)
      expect(changeLanguagesAction).not.toHaveBeenCalled()
    },
  )

  it.each([
    ['French', '3 names are missing. Add them in the Studio.'],
    ['Italian', '1 name is missing. Add it in the Studio.'],
  ])('says in English where to add the names %s misses', async (name, gap) => {
    const user = userEvent.setup()
    card({}, 'en')
    await user.click(screen.getByRole('button', { name: `More for ${name}` }))
    expect(screen.getByRole('menuitem', { name: /^Make main/ }).textContent).toBe(`Make main${gap}`)
  })

  it('says the number when names went missing after the screen was read', async () => {
    const user = userEvent.setup()
    card()
    refuses({ ok: false, error: 'names_missing', missing: 2 })
    await user.click(moreButton('Немски'))
    await user.click(screen.getByRole('menuitem', { name: 'Направи основен' }))
    await waitFor(() => expect(lastError()[0]).toBe('Липсват 2 имена. Добавете ги в Студио.'))
    await waitFor(() => expect(rowsShown()[0]).toBe('Български · От POSОсновен'))
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })
})

describe('LanguagesCard: the keyboard when a control leaves', () => {
  it('goes to "Add a language" when a language is removed', async () => {
    const user = userEvent.setup()
    card()
    const answer = waits()
    await user.click(moreButton('Френски'))
    await user.click(screen.getByRole('menuitem', { name: 'Премахни' }))
    await waitFor(() => expect(document.activeElement).toBe(addButton()))
    await answer({ ok: true, undo: null, missing: 0 })
  })

  it('goes to the new language when it was the last one to add', async () => {
    const user = userEvent.setup()
    card({
      rows: LOCALES.slice(0, 10).map((locale, at) => ({
        locale,
        main: at === 0,
        shown: at === 0,
        fromTill: false,
        missing: 0,
      })),
    })
    const answer = waits()
    await user.click(addButton())
    await user.click(screen.getByRole('menuitem', { name: 'Турски' }))
    await waitFor(() => expect(document.activeElement).toBe(switchOf('tr_TR')))
    await answer({ ok: true, undo: null, missing: 0 })
  })

  it('goes to the earlier main language\'s "…" when another becomes the main one', async () => {
    const user = userEvent.setup()
    card()
    const answer = waits()
    await user.click(moreButton('Немски'))
    await user.click(screen.getByRole('menuitem', { name: 'Направи основен' }))
    await waitFor(() => expect(document.activeElement).toBe(moreButton('Български')))
    await answer({ ok: true, undo: null, missing: 0 })
  })

  it('comes back to a control when the change is refused and its control leaves again', async () => {
    const user = userEvent.setup()
    card()
    const answer = waits()
    await user.click(moreButton('Немски'))
    await user.click(screen.getByRole('menuitem', { name: 'Направи основен' }))
    await waitFor(() => expect(document.activeElement).toBe(moreButton('Български')))
    await answer({ ok: false, error: 'invalid' })
    await waitFor(() => expect(document.activeElement).toBe(moreButton('Немски')))
  })

  it('stays on "Add a language" and on a "…" that remain', async () => {
    const user = userEvent.setup()
    card()
    answers()
    await user.click(addButton())
    await user.click(screen.getByRole('menuitem', { name: 'Испански' }))
    await waitFor(() => expect(document.activeElement).toBe(addButton()))
    await user.click(moreButton('Немски'))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(document.activeElement).toBe(moreButton('Немски')))
  })
})

describe('LanguagesCard: what is still untranslated (#1374)', () => {
  const href = '/venues/vn_1/studio?untranslated=de_DE'
  const counts: UntranslatedRows = {
    bg_BG: { items: 0, sections: 0, tags: 0, href: null },
    de_DE: { items: 12, sections: 3, tags: 1, href },
    fr_FR: { items: 1, sections: 0, tags: 2, href: null },
    it_IT: { items: 0, sections: 1, tags: 0, href },
  }
  const status = (locale: Locale) => within(row(locale)).getByTestId('language-status').textContent
  const shown = async (locale: 'bg' | 'en' = 'bg') => {
    await act(async () => {
      card({ untranslated: Promise.resolve(counts) }, locale)
    })
    await screen.findAllByTestId('language-status')
  }

  it('says on each line what is missing, or that everything is translated', async () => {
    await shown()
    expect(status('bg_BG')).toBe('всичко е преведено')
    expect(status('de_DE')).toBe('без превод: 12 артикула, 3 секции и 1 таг')
    expect(status('fr_FR')).toBe('без превод: 1 артикул и 2 тага')
    expect(status('it_IT')).toBe('без превод: 1 секция')
  })

  it('says it in English too', async () => {
    await shown('en')
    expect(status('de_DE')).toBe('not translated: 12 items, 3 sections and 1 tag')
    expect(status('bg_BG')).toBe('everything is translated')
  })

  it('has "Translate" only where there is somewhere to go', async () => {
    await shown()
    const link = within(row('de_DE')).getByRole('link', { name: 'Преведи: Немски' })
    expect(link.getAttribute('href')).toBe(href)
    // Nothing missing; and missing, but this person may not edit the menu.
    expect(within(row('bg_BG')).queryByRole('link')).toBeNull()
    expect(within(row('fr_FR')).queryByRole('link')).toBeNull()
  })

  it('keeps the list working without counts when the count fails', async () => {
    await act(async () => {
      card()
    })
    expect(screen.queryByTestId('language-status')).toBeNull()
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getAllByRole('switch')).toHaveLength(3)
  })
})
