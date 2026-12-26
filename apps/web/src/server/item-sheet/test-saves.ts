// One-edit saves for the tests: each is one `saveItem`, the path the item panel's Save takes, so a
// test says what a single change does. Not used by the app.
import {
  type SheetActor,
  type SheetScope,
  type SheetServices,
  saveItem,
} from './service'
import type { ItemEdit, SheetLoadedValues, SheetResult } from './types'

async function one(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  edit: ItemEdit,
  loaded?: SheetLoadedValues,
): Promise<SheetResult> {
  const result = await saveItem(scope, services, actor, {
    edits: [edit],
    ...(loaded === undefined ? {} : { loaded: { [edit.fieldKey]: loaded } }),
  })
  if (result.ok) return { ok: true, data: result.data }
  const { fieldKey: _field, ...refusal } = result
  return refusal
}

interface Choice {
  readonly fieldKey: string
  readonly locale?: string
  readonly loaded?: SheetLoadedValues
}

export function saveField(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  { fieldKey, value, loaded }: { fieldKey: string; value: unknown; loaded?: SheetLoadedValues },
) {
  return one(scope, services, actor, { kind: 'value', fieldKey, value }, loaded)
}

const choose =
  (kind: 'keep' | 'take') =>
  (scope: SheetScope, services: SheetServices, actor: SheetActor, choice: Choice) => {
    const { loaded, ...edit } = choice
    return one(scope, services, actor, { kind, ...edit }, loaded)
  }

export const keepOverride = choose('keep')
export const revertField = choose('take')

export function saveTranslation(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  {
    loaded,
    ...edit
  }: {
    fieldKey: string
    locale: string
    text: string | null
    loaded?: SheetLoadedValues
  },
) {
  return one(scope, services, actor, { kind: 'text', ...edit }, loaded)
}

export function confirmTranslation(
  scope: SheetScope,
  services: SheetServices,
  actor: SheetActor,
  edit: { fieldKey: string; locale: string; text: string },
) {
  return one(scope, services, actor, { kind: 'confirm', ...edit })
}
