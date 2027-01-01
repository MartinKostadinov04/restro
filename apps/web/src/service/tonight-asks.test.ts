// What the browser knows of Tonight's permissions, held to the list itself (D212).
import { PERMISSION_LIST } from '@restro/core'
import { describe, expect, it } from 'vitest'

import { canOf, offered, pinFor, TONIGHT_ASKS, type TonightAsk } from './tonight-asks'

const asks = Object.entries(TONIGHT_ASKS)

describe('what the controls of Tonight ask for', () => {
  it.each(asks)('%s says what the list says', (_, { key, pin, staff }) => {
    const { signIn, roles } = PERMISSION_LIST[key]
    expect({ pin, staff }).toEqual({
      pin: signIn === 'pin',
      staff: (roles as readonly string[]).includes('staff'),
    })
  })

  it('draws a control for whoever holds its own permission, and for nobody else', () => {
    for (const [name, { key }] of asks) {
      const can = canOf([key])
      expect(Object.entries(can).filter(([, held]) => held)).toEqual([[name, true]])
      expect(offered({ device: false, can }, name as TonightAsk)).toBe(true)
      expect(offered({ device: false, can: canOf([]) }, name as TonightAsk)).toBe(false)
    }
  })

  it('draws on a shared device what a PIN can name somebody for, and nothing its role lacks', () => {
    for (const [name, { pin }] of asks) {
      expect(offered({ device: true, can: canOf([]) }, name as TonightAsk)).toBe(pin)
    }
  })

  it("asks for the person's own PIN only where the Staff role comes with all of it", () => {
    expect(pinFor('resume')).toBe('own')
    expect(pinFor('storno')).toBe('includes')
    expect(pinFor('alertDone')).toBe('own')
    expect(pinFor('alertDone', 'moneyTodo')).toBe('includes')
  })
})
