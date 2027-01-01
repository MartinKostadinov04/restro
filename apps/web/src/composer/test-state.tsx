// A composer state for the component tests of this folder: the hand-made view of ./test-view.ts
// and an action that is a spy. Not part of the app.
import { PERMISSION_KEYS } from '@restro/core'
import { vi } from 'vitest'

import { canOf, type MenuKey } from '@/lib/held'

import { ComposerProvider, type ComposerState } from './composer-context'
import { makeTestView, type TestView } from './test-view'

/** The state with its parts writable (a test sets up the screen it needs) and the ids it uses. */
export type TestState = { -readonly [K in keyof ComposerState]: ComposerState[K] } & {
  readonly ids: TestView['ids']
}

/** Every permission of the menu, as a role that holds the whole of it. */
export const MENU_HELD: readonly MenuKey[] = PERMISSION_KEYS.filter((key): key is MenuKey =>
  key.startsWith('menu.'),
)

/** The menu's permissions without these. */
export const allBut = (...keys: readonly MenuKey[]): readonly MenuKey[] =>
  MENU_HELD.filter((key) => !keys.includes(key))

/** A state with every action a spy, over the test view; `overrides` replaces any part of it. */
export function makeTestState(overrides: Partial<ComposerState> = {}): TestState {
  const { view, ids } = makeTestView()
  return {
    ids,
    view,
    selection: ids.cocktails,
    expanded: new Set(),
    locale: 'en_US',
    overTarget: null,
    selected: new Set(),
    narrowed: null,
    languages: ['en_US'],
    shownLanguages: ['en_US'],
    can: canOf(MENU_HELD),
    canCreateItem: true,
    hasTill: false,
    payFirstDefault: null,
    renaming: null,
    select: vi.fn(),
    openItem: vi.fn(),
    toggleExpanded: vi.fn(),
    toggleItemHidden: vi.fn(),
    toggleSectionHidden: vi.fn(),
    moveItemToSection: vi.fn(),
    moveSelectedTo: vi.fn(),
    moveSectionTo: vi.fn(),
    newSection: vi.fn(),
    newItem: vi.fn(),
    setSectionLayout: vi.fn(),
    startRename: vi.fn(),
    renameSection: vi.fn(),
    renameItem: vi.fn(),
    setNarrowed: vi.fn(),
    openNames: vi.fn(),
    deleteSection: vi.fn(),
    deleteItem: vi.fn(),
    moveItemUp: vi.fn(),
    moveItemDown: vi.fn(),
    moveSectionUp: vi.fn(),
    moveSectionDown: vi.fn(),
    createTag: vi.fn(async () => true),
    setPaymentMode: vi.fn(),
    setSoldOut: vi.fn(),
    toggleSelected: vi.fn(),
    selectItems: vi.fn(),
    clearSelection: vi.fn(),
    ...overrides,
  }
}

/** Provides `state` to the composer parts below it. */
export function WithComposer({
  state,
  children,
}: {
  state: ComposerState
  children: React.ReactNode
}) {
  return <ComposerProvider value={state}>{children}</ComposerProvider>
}
