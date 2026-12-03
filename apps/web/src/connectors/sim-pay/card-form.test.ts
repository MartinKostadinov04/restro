// @vitest-environment jsdom

// The simulated provider's card form (#114): one button that says the guest came back. After a
// press it takes another a moment later, as the provider's own form does after a declined card, so
// the guest can try another card at the same form (#597); never twice at once, and nothing after
// the form is gone.

import { afterEach, describe, expect, it, vi } from 'vitest'

import { mountSimCardForm, SIM_FORM_PRESS_MS } from './card-form'

const PROPS = { label: 'Pay €22.50', buttonClass: 'rq-pay', locale: 'en', failedText: 'x' }

afterEach(() => {
  vi.useRealTimers()
})

function mounted() {
  vi.useFakeTimers()
  const target = document.createElement('div')
  const onReturned = vi.fn()
  const handle = mountSimCardForm(target, PROPS, { onReturned })
  const button = target.querySelector<HTMLButtonElement>('[data-slot="pay.form.submit"]')
  if (button === null) throw new Error('no button')
  return { target, onReturned, handle, button }
}

describe('the simulated card form', () => {
  it('reports the guest back once per press, and takes another press a moment later (#597)', () => {
    const { onReturned, button } = mounted()
    expect(button.textContent).toBe('Pay €22.50')
    button.click()
    button.click()
    expect(onReturned).toHaveBeenCalledTimes(1)
    expect(button.disabled).toBe(true)
    vi.advanceTimersByTime(SIM_FORM_PRESS_MS)
    expect(button.disabled).toBe(false)
    button.click()
    expect(onReturned).toHaveBeenCalledTimes(2)
  })

  it('leaves nothing behind once unmounted', () => {
    const { target, onReturned, handle, button } = mounted()
    button.click()
    handle.unmount()
    expect(target.childElementCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(onReturned).toHaveBeenCalledTimes(1)
  })
})
