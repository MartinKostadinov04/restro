import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { isBareAmount, isPriceText, namesPrice } from './price-words'

describe('a name that says it is a price', () => {
  it.each([
    ...['Цена', 'ЦЕНА', 'цени', 'ед. цена', 'Ед.цена', 'Ед. ц.', 'Цена (лв.)', 'Цена в евро'],
    ...['Цена1', 'цена_дребно', 'ЦенаЕвро', 'Продажна цена', 'Продажна', 'Стойност', 'лв.', 'ЛВ'],
    ...['лева', 'Евро', 'в лева', 'Себестойност', 'Ценоразпис', 'tsena', 'Cena'],
    ...['Price', 'PRICE EUR', 'Unit price', 'unitPrice', 'price_2', 'Prices', 'Cost', 'RRP'],
    ...['€', '$', 'EUR', 'BGN', 'Bottle €', 'Glass (EUR)', 'Euro', 'Value', 'Preis', 'Preț'],
  ])('%s', (name) => {
    expect(namesPrice(name)).toBe(true)
  })

  it('in look-alike letters, accents and hidden characters', () => {
    // Cyrillic р, і, с, е in "price"; Latin e, a in "цена"; Cyrillic Е and Р.
    for (const name of ['\u0440r\u0456\u0441\u0435', 'ц\u0065н\u0061', '\u0415UR', '\u0420RICE']) {
      expect(namesPrice(name)).toBe(true)
    }
    expect(namesPrice('Це\u200Bна')).toBe(true)
    expect(namesPrice('цена\u0301')).toBe(true)
    expect(namesPrice('ＰＲＩＣＥ')).toBe(true)
  })

  it.each([
    ...['Държава', 'Регион', 'Сорт', 'Производител', 'Реколта', 'Център', 'Централен склад'],
    ...['Хранителна стойност', 'Лева страна', 'Ценност', 'Брой', 'На', ''],
    ...['Country', 'Region', 'Supplier', 'Vintage', 'Distillery', 'Europe', 'Nutritional value'],
    ...['Ron añejo', 'Bottles per case', 'Coast', 'Precision'],
  ])('not %s', (name) => {
    expect(namesPrice(name)).toBe(false)
  })
})

describe('a value that is a price', () => {
  it.each([
    ...['12,50 лв.', '12.50лв', '5 €', '€5', '€ 5.00', '5,- €', 'BGN 12', '12.50 EUR', '3 лева'],
    ...['5,00 € / 9,78 лв.', '12 лв за 50 мл', 'от 5 лв.', '1 234,50 лв', 'цена 12 лв', '2 евро'],
    ...['12,50 \u043Bв', '12.50\u00A0€', '-5 €', '$7'],
  ])('%s', (text) => {
    expect(isPriceText(text)).toBe(true)
  })

  it.each([
    ...['България', '2019', '12,50', '700 мл', '€', '', 'Депозит за чашата 2 лв.', 'Водка 5 €'],
    ...['Europallet 5', '5 звезди', '12 ст.', '4.8%', 'лв.'],
  ])('not %s', (text) => {
    expect(isPriceText(text)).toBe(false)
  })

  it('whatever the amount, with its currency on either side', () => {
    const amount = fc
      .tuple(fc.nat(99_999), fc.nat(99), fc.constantFrom(',', '.'))
      .map(([whole, part, point]) => `${whole}${point}${String(part).padStart(2, '0')}`)
    const currency = fc.constantFrom('лв', 'лв.', '€', 'EUR', 'eur', 'BGN', '$', 'лева')
    fc.assert(
      fc.property(amount, currency, fc.constantFrom('', ' ', '\u00A0'), (number, sign, gap) => {
        expect(isPriceText(`${number}${gap}${sign}`)).toBe(true)
        expect(isPriceText(`${sign}${gap}${number}`)).toBe(true)
      }),
    )
  })

  it('answers for any text, however it repeats', () => {
    for (const text of ['1 '.repeat(100), ' '.repeat(200), '1'.repeat(200), '5 €-'.repeat(50)]) {
      expect(isPriceText(text)).toBe(text.includes('€'))
    }
    expect(isPriceText(`${'1'.repeat(200)} €`)).toBe(false)
  })
})

describe('the number of the item’s own price', () => {
  const price = { amount_minor: 1250, currency: 'EUR' } as const
  it('with a fraction', () => {
    for (const text of ['12,50', '12.50', '12.5', ' 12,5 ']) {
      expect(isBareAmount(text, price)).toBe(true)
    }
    expect(isBareAmount('1 234,50', { ...price, amount_minor: 123_450 })).toBe(true)
  })
  it('and no other number', () => {
    for (const text of ['12,60', '1250', '12', '12,50 %', 'x', '', '9'.repeat(190)]) {
      expect(isBareAmount(text, price)).toBe(false)
    }
    expect(isBareAmount('6', { ...price, amount_minor: 600 })).toBe(false)
  })
})
