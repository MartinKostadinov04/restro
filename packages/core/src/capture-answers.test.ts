// Whether a capture is left without a definite answer (D213 §5): pure, no database.
import { describe, expect, it } from 'vitest'

import { captureUnanswered } from './capture-answers'

const steps = (...written: string[]) =>
  written.map((text) => {
    const [outcome = '', answer = null] = text.split(':')
    return { outcome, answer }
  })

describe('captureUnanswered (D213)', () => {
  it.each<[string, string[], boolean]>([
    ['never attempted', [], false],
    ['attempted, nothing after it', ['attempting'], true],
    ['answered "unknown"', ['attempting', 'unknown:timeout'], true],
    ['refused', ['attempting', 'refused:card_declined'], false],
    [
      'unknown, then asked again and refused',
      ['attempting', 'unknown:timeout', 'attempting', 'refused:card_declined'],
      true,
    ],
    [
      'read as still held after no answer, then refused',
      [
        'attempting',
        'unknown:timeout',
        'unknown:not_landed',
        'attempting',
        'refused:card_declined',
      ],
      true,
    ],
    ['refused twice, once per try', ['attempting', 'refused:x', 'attempting', 'refused:y'], false],
    ['refused as already captured', ['attempting', 'refused:already_captured'], true],
  ])('%s', (_what, written, expected) => {
    expect(captureUnanswered(steps(...written))).toBe(expected)
  })
})
