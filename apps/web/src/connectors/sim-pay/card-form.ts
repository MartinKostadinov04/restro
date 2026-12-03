// The simulated provider's "card form" on the guest page (#114; #108): no card, no frame and no
// script, a single button that says the guest came back, for the end-to-end checks that play the
// guest at the form through the worker's harness. Never offered in production: the route and the
// worker refuse the simulator there, so no payment of this kind exists to ask for it.
//
// As the provider's own form does after a declined card, the button takes a press again a moment
// after one (#597): the form stays open for another card while the payment waits for the guest.

import type { PayFormHandle, PayFormProps } from '@restro/shell'

import type { CardFormConnector, CardFormContext } from '../card-form-types'

/** How long the button stays pressed before it takes another press. */
export const SIM_FORM_PRESS_MS = 1_500

/** Mounts the simulator's form into `target`. */
export function mountSimCardForm(
  target: HTMLElement,
  props: PayFormProps,
  context: Pick<CardFormContext, 'onReturned'>,
): PayFormHandle {
  const button = target.ownerDocument.createElement('button')
  button.type = 'button'
  button.className = props.buttonClass
  button.textContent = props.label
  button.dataset.slot = 'pay.form.submit'
  let pressed: ReturnType<typeof setTimeout> | null = null
  button.addEventListener('click', () => {
    if (button.disabled) return
    button.disabled = true
    context.onReturned()
    pressed = setTimeout(() => {
      pressed = null
      button.disabled = false
    }, SIM_FORM_PRESS_MS)
  })
  target.replaceChildren(button)
  return {
    update: (next) => {
      button.textContent = next.label
      button.className = next.buttonClass
    },
    unmount: () => {
      if (pressed !== null) clearTimeout(pressed)
      target.replaceChildren()
    },
  }
}

/** The simulator's card form, as the page's registry finds it. */
export const cardForm: CardFormConnector = {
  kind: 'sim-pay',
  processor: 'Simulated payments',
  returnKeys: [],
  mount: mountSimCardForm,
}
