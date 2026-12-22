// Which item a picture file is suggested for (D208). Everything here is made up (D190).
import { describe, expect, it } from 'vitest'

import type { FillCandidate } from './match'
import { type FillNamedPicture, suggestPictures } from './pictures'

const item = (id: string, ...names: string[]): FillCandidate => ({
  id,
  names,
  sections: [],
  price: undefined,
})

const MENU = [
  item('tea', 'Чай от мента', 'Mint tea'),
  item('iced', 'Леден чай'),
  item('vodka', 'Водка 40'),
  item('cola', 'Coca-Cola'),
]

const of = (files: string[], named: FillNamedPicture[] = []) =>
  suggestPictures(files, MENU, named).map((match) => match && [match.itemId, match.by])

describe('a picture file', () => {
  it('is compared without its extension, separators and copy number', () => {
    expect(of(['mint_tea (2).JPG'])).toEqual([['tea', 'name']])
    expect(of(['cocacola-2.png'])).toEqual([['cola', 'name']])
    // A number that is part of the name is compared with it first.
    expect(of(['водка-40.webp'])).toEqual([['vodka', 'name']])
  })

  it('is read in Latin letters too, whichever Unicode form the name has', () => {
    expect(of(['leden-chay.jpg'])).toEqual([['iced', 'name']])
    expect(of([`${'чай от мента'.normalize('NFD')}.jpg`])).toEqual([['tea', 'name']])
  })

  it('waits when it fits two items, none, or the same item as another file', () => {
    expect(of(['чай.jpg', 'IMG_2041.jpg'])).toEqual([null, null])
    expect(of(['mint.jpg', 'mint tea.png'])).toEqual([null, null])
    expect(of(['mint.jpg', 'MINT.JPG'])).toEqual([null, null])
  })

  it('waits when its name holds no letter or digit, whatever an item is called', () => {
    expect(suggestPictures(['___.jpg'], [item('stars', '***')])).toEqual([null])
  })

  it('belongs to the item of the row that names it, before any file name', () => {
    const named = [{ picture: ' Img_1.JPG ', itemId: 'tea' }]
    expect(of(['img_1.jpg', 'mint.jpg'], named)).toEqual([['tea', 'row'], null])
  })

  it('waits when its row has no item yet, or two rows name it', () => {
    expect(of(['mint.jpg'], [{ picture: 'mint.jpg', itemId: null }])).toEqual([null])
    const twice = ['tea', 'iced'].map((itemId) => ({ picture: 'a.jpg', itemId }))
    expect(of(['a.jpg'], twice)).toEqual([null])
  })
})
