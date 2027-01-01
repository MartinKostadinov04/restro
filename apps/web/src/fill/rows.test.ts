import { LOCALES } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { FILL_KEYS, FillRowSchema } from './rows'

describe('a row of the list', () => {
  it('holds the cells of both lists, a text once per language', () => {
    expect(FILL_KEYS).toEqual([
      'code',
      'section',
      'name',
      'price',
      ...LOCALES.map((locale) => `menu_name.${locale}`),
      'abv',
      ...LOCALES.map((locale) => `description.${locale}`),
      'portion',
      ...LOCALES.map((locale) => `options.${locale}`),
      'allergens',
      'labels',
      'picture',
      ...LOCALES.map((locale) => `alt.${locale}`),
      ...LOCALES.map((locale) => `section_name.${locale}`),
    ])
    const full = Object.fromEntries(FILL_KEYS.map((key) => [key, `text of ${key}`]))
    expect(FillRowSchema.parse(full)).toEqual(full)
  })

  it('an empty cell and a missing one are the same thing', () => {
    expect(
      FillRowSchema.parse({
        code: '',
        name: 'Лимонада',
        portion: ' \t\n',
        'description.en_US': undefined,
      }),
    ).toEqual({ name: 'Лимонада' })
  })

  it('keeps a filled cell exactly as it came', () => {
    expect(FillRowSchema.parse({ 'description.bg_BG': ' Два\r\nреда ' })).toEqual({
      'description.bg_BG': ' Два\r\nреда ',
    })
  })

  it('lets a text over the limit through: it is one cell’s answer, not the whole batch’s', () => {
    expect(FillRowSchema.safeParse({ 'description.bg_BG': 'а'.repeat(6000) }).success).toBe(true)
  })

  it('refuses a cell the list does not have, and a cell that is not text', () => {
    for (const row of [
      { visible: 'true' },
      { picture_now: 'yes' },
      { options_now: 'Малка; Голяма' },
      { description: 'no language' },
      { 'description.pl_PL': 'not a language of ours' },
      { portion: 330 },
      { name: null },
      [],
      null,
    ]) {
      expect(FillRowSchema.safeParse(row).success, JSON.stringify(row)).toBe(false)
    }
  })
})
