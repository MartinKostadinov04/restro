import { describe, expect, it } from 'vitest'

import { changedNames, namesWrite } from './names'

describe('changedNames', () => {
  it('lists the languages whose own name differs, blanks and spaces included', () => {
    expect(changedNames({ bg_BG: 'Бира' }, { bg_BG: ' Бира ', en_US: '  ' })).toEqual([])
    expect(changedNames({ bg_BG: 'Бира', en_US: 'Beer' }, { bg_BG: 'Бира', en_US: '' })).toEqual([
      'en_US',
    ])
  })
})

describe('namesWrite', () => {
  it('writes only the changed languages and clears an emptied one', () => {
    expect(namesWrite(['en_US', 'de_DE'], { en_US: ' Beer ' }, {})).toEqual({
      title: { en_US: 'Beer' },
      clear: ['de_DE'],
    })
  })

  it('says the POS’s own text for an emptied language the POS has, so ours goes (D64)', () => {
    expect(namesWrite(['bg_BG'], {}, { bg_BG: 'Бира' })).toEqual({ title: { bg_BG: 'Бира' } })
  })
})
