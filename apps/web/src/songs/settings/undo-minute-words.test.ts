// The owner's setting for the pause between two requests for one song says that 0 still waits
// 1 minute (D209). That minute is the DJ's time to undo a play-mark, a constant of the service path,
// so the words are read against it here: whoever changes one is told about the other.

import { MARK_UNDO_MS } from '@restro/core/service'
import { describe, expect, it } from 'vitest'

import bg from '../../../messages/bg.json'
import en from '../../../messages/en.json'

const MINUTES = MARK_UNDO_MS / 60_000

describe('the pause between two requests for one song, in the owner’s words', () => {
  it('names the undo’s own length as the wait at 0', () => {
    expect(en.ownerSettings.sg_same_d).toContain(`With 0 the wait is ${MINUTES} minute:`)
    expect(bg.ownerSettings.sg_same_d).toContain(`При 0 изчакването е ${MINUTES} минута:`)
  })
})
