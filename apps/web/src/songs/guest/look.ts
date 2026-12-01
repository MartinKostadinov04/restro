// The card form's look on the song page (D130): the venue's General, read from the published
// snapshot's view model (rule 4), exactly as the booking page makes it.

import type { Locale, MenuSnapshot } from '@restro/core'
import { buildViewModel } from '@restro/shell'

import { faceEntry } from '@/faces/registry'
import { fontVariableOfFamily, plainFontStack } from '@/fonts'
import type { CardFormLook } from '../../connectors/card-form-types'
import { cardFormLookOf, fontFilesOf } from '../../guest/card-form-look'
import { buildContext } from '../../guest/context'

/** The one face (D128): the look is the venue's, whichever screen asks. */
const RENDERER = faceEntry(null)

export function cardLookFor(snapshot: MenuSnapshot, locale: Locale): CardFormLook {
  const view = buildViewModel(
    snapshot,
    null,
    buildContext({ locale, now: new Date(), tableToken: null, manifest: RENDERER.manifest }),
  )
  const look = cardFormLookOf(view, plainFontStack)
  const fontFiles = fontFilesOf(
    typeof document === 'undefined' ? undefined : document,
    view.theme.font,
    fontVariableOfFamily(view.theme.font),
  )
  return fontFiles.length === 0 ? look : { ...look, fontFiles }
}
