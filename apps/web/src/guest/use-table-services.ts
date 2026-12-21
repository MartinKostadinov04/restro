'use client'

// Binds the services client (./services-client.ts) to the guest page: one client per table code,
// polling while the page is visible and stopped when it hides or the code changes. Answers the
// binding a face draws, or undefined when the page has no table or the template doesn't draw the
// shared order. The page gives the client what only a browser has (#76): the phone value made at
// load, the tab's session storage, the phone's position and Turnstile's token.

import type { PayFormSlot, ServiceBinding } from '@restro/shell'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import type { CardFormLook } from '../connectors/card-form-types'
import { cardFormFor, cardReturnUrl } from '../connectors/card-forms'
import { shareInviteUrl } from './context'
import {
  createTableServices,
  locateWith,
  newPhoneValue,
  PAY_RETURNED_KEY,
  type SessionMemory,
  type TableServices,
} from './services-client'
import { shareQrImage } from './share-qr'
import { turnstileTokens } from './turnstile'

/**
 * The templates that draw the table's shared order (#75) and the table services around it (the
 * bill, paying, the waiter): the page binds the services client for these. A template outside the
 * list gets no table and the menu only.
 */
export const SHARED_ORDER_FACES: ReadonlySet<string> = new Set(['editorial-market'])

const NO_STATE = () => null

/** The phone value of this page load: kept in memory only, gone with the page (D122 §4). */
let phone: string | null = null

function phoneValue(): string {
  phone ??= newPhoneValue(crypto.getRandomValues(new Uint8Array(16)))
  return phone
}

/** The tab's session storage; a private window or blocked storage just remembers nothing. */
const sessionMemory: SessionMemory = {
  get(key) {
    try {
      return window.sessionStorage.getItem(key)
    } catch {
      return null
    }
  },
  set(key, value) {
    try {
      window.sessionStorage.setItem(key, value)
    } catch {
      // Nothing kept: the guest is asked again.
    }
  },
  remove(key) {
    try {
      window.sessionStorage.removeItem(key)
    } catch {
      // Nothing was kept.
    }
  },
}

/**
 * The browser's local storage: what outlives the tab for the sitting (the payment handle, D127 log
 * 2.2) and the guest's answer to the consent screen (D119). A private window or blocked storage
 * just remembers nothing.
 */
const localMemory: SessionMemory = {
  get(key) {
    try {
      return window.localStorage.getItem(key)
    } catch {
      return null
    }
  },
  set(key, value) {
    try {
      window.localStorage.setItem(key, value)
    } catch {
      // Nothing kept: the payment is found again by the tab's own poll only, and the guest is asked
      // again.
    }
  },
  remove(key) {
    try {
      window.localStorage.removeItem(key)
    } catch {
      // Nothing was kept.
    }
  },
}

/**
 * The form slot the face places (#114, D127): the page fills it with the card form of the payment's
 * provider, from the values the client holds. A payment of a provider the page has no form for gets
 * none, and the face draws the paying screen without it.
 */
function payFormSlot(
  services: TableServices,
  /** The venue's look as it stands when the form opens (from the snapshot's view). */
  lookNow: () => CardFormLook | null,
): PayFormSlot {
  return {
    mount(target, props) {
      const values = services.formValues()
      const form = values === null ? null : cardFormFor(values.provider)
      if (values === null || form === null) return { update: () => {}, unmount: () => {} }
      // A part of the table's share is its own payment (#544): its form comes back with its own
      // command, and the redirect marker says which, so the page nudges the right one.
      const share = values.kind === 'share'
      return form.mount(target as HTMLElement, props, {
        look: lookNow(),
        values: values.values,
        returnUrl: cardReturnUrl(window.location.href),
        onReturned: () => {
          void services.dispatch({
            kind: share ? 'share.returned' : 'pay.returned',
            actionId: crypto.randomUUID(),
          })
        },
        markRedirect: (on) => {
          if (on) sessionMemory.set(PAY_RETURNED_KEY, share ? 'share' : '1')
          else sessionMemory.remove(PAY_RETURNED_KEY)
        },
      })
    },
  }
}

/**
 * "Show the others" (#544, D160 §3): the table's own address with the pay screen open, and its QR
 * code, for the guests who are not holding the phone that started the share. The address is this
 * page's, so a venue's own domain or path comes along; the code is made here, because a face takes
 * no library of its own (`packages/faces/CLAUDE.md`).
 */
function useShareInvite(
  /** The table's code while a share is on, null otherwise. */
  code: string | null,
): { readonly url: string; readonly qrImage: string | null } | null {
  const [invite, setInvite] = useState<{ url: string; qrImage: string | null } | null>(null)
  useEffect(() => {
    if (code === null) return
    // The table code travels in the fragment: a phone that never saw the table reaches the same
    // table's share (#987 item 1).
    const url = shareInviteUrl(window.location.href, code)
    setInvite((before) => (before?.url === url ? before : { url, qrImage: null }))
    let alive = true
    void shareQrImage(url).then((qrImage) => {
      if (alive && qrImage !== null) setInvite({ url, qrImage })
    })
    return () => {
      alive = false
    }
  }, [code])
  return code === null ? null : invite
}

export function useTableServices(
  code: string | null,
  /** The venue's General look for the card form (#258), from the snapshot's view; null for none. */
  look: CardFormLook | null = null,
  /**
   * The venue's public code, from the files the page read (#1136): the links to Restro's privacy
   * notice name it. Null for none: the links then name no venue.
   */
  venue: string | null = null,
): ServiceBinding | undefined {
  // The form reads the look when it opens, so a look that changes later never remounts a form.
  const lookRef = useRef(look)
  lookRef.current = look
  const services = useMemo<TableServices | null>(() => {
    if (code === null) return null
    const humanToken = turnstileTokens(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY)
    return createTableServices({
      code,
      fetch: (url, init) => fetch(url, init),
      now: () => Date.now(),
      setTimer: (run, ms) => {
        const timer = setTimeout(run, ms)
        return () => clearTimeout(timer)
      },
      phone: phoneValue(),
      memory: sessionMemory,
      durable: localMemory,
      locate: () => locateWith('geolocation' in navigator ? navigator.geolocation : undefined),
      ...(humanToken === undefined ? {} : { humanToken }),
    })
  }, [code])

  useEffect(() => {
    if (services === null) return
    const onVisibility = () => {
      if (document.visibilityState === 'visible') services.start()
      else services.stop()
    }
    onVisibility()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      services.stop()
    }
  }, [services])

  const state = useSyncExternalStore(
    services?.subscribe ?? (() => () => {}),
    services?.getState ?? NO_STATE,
    NO_STATE,
  )
  const shareInvite = useShareInvite(state?.share != null ? code : null)
  // One slot per client: a face mounts the form once and keeps it across the polls' new states.
  const payForm = useMemo(
    () => (services === null ? null : payFormSlot(services, () => lookRef.current)),
    [services],
  )
  return useMemo(
    () =>
      services === null || state === null || payForm === null
        ? undefined
        : {
            state,
            dispatch: services.dispatch,
            location: services.location,
            setScreen: services.setScreen,
            refresh: services.refresh,
            payForm,
            payControls: { dismiss: services.dismissPayment },
            shareControls: { dismiss: services.dismissShare },
            shareInvite,
            ...(venue === null ? {} : { venue }),
          },
    [services, state, payForm, shareInvite, venue],
  )
}
