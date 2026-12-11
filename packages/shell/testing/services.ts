// `stubServices()`: a services binding with nothing in it, for the contract tests of a face. The
// state is empty (no bill, no request, no quote, no receipt) and `dispatch` answers every command
// with `pending`, as a host that has not decided yet would. A face that is rendered with it must
// draw its service controls (when the view model has the services on) and nothing it has not been
// told: the stub never tells it a bill, a waiter on the way or a payment.

import type { CommandResult, GuestCommand, ServiceBinding } from '../src/services'
import { EMPTY_SERVICE_STATE } from '../src/services'
import type { SongsBinding } from '../src/songs'

const noop = (): void => {}

/**
 * A song-screen binding for the contract suite: the venue takes requests, the search is idle with
 * no results and nothing is asked. The screen draws the provider's mark wherever it draws the
 * search (D182 point 6), so this is enough to see it.
 */
export function stubSongs(): SongsBinding {
  return {
    stage: 'ready',
    state: {
      venueName: 'Songs Club',
      door: 'open',
      price: { requestMinor: 500, tiedGreetingMinor: 300, freeGreetingMinor: 400, currency: 'EUR' },
      tiedGreetings: true,
      freeStandingGreetings: false,
      // This venue has a price, so what it gives away for nothing never comes up (D196).
      freeTiedGreetings: false,
      freeStandaloneGreetings: false,
      freeRequests: false,
      livePaid: [],
      showNames: true,
      releaseMinutes: 90,
      timeZone: 'Europe/Sofia',
      canPay: true,
      mine: [],
    },
    retry: noop,
    query: '',
    setQuery: noop,
    searchStatus: 'idle',
    hits: [],
    narrowed: false,
    searchWider: noop,
    picked: null,
    pick: noop,
    name: '',
    setName: noop,
    email: '',
    setEmail: noop,
    greeting: '',
    setGreeting: noop,
    standaloneGreeting: '',
    setStandaloneGreeting: noop,
    askGreeting: noop,
    resendGreeting: noop,
    sentGreetingWords: () => undefined,
    resendTiedGreeting: noop,
    resendingTied: null,
    buyGreeting: noop,
    ask: noop,
    asking: false,
    refusal: null,
    joined: null,
    withDj: null,
    withdraw: noop,
    withdrawing: null,
    queue: null,
    support: noop,
    supporting: null,
    report: noop,
    reporting: null,
    reportRefusal: null,
    payment: null,
  }
}

/** An empty state and a `dispatch` that answers `pending`. */
export function stubServices(): ServiceBinding {
  return {
    state: EMPTY_SERVICE_STATE,
    dispatch: (command: GuestCommand): Promise<CommandResult> =>
      Promise.resolve({ actionId: command.actionId, status: 'pending', message: null, ref: null }),
  }
}
