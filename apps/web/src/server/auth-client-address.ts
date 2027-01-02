// Better Auth's rate limits count per client network, read as the app's own limiters read it
// (#867). Better Auth keys each limit by the client's address and the path: sign-in 3 tries in
// 10 seconds, tablet pairing (`/device/pair`) and the code of a person's own phone 10 a minute, a
// passkey 300.
//
// Better Auth 1.7.32 reads that address from the headers named in `advanced.ipAddress.
// ipAddressHeaders` (`getIP` in `@better-auth/core/dist/utils/ip.mjs`). Of a header holding several
// addresses it takes none (only `trustedProxies` would walk the list, and only by the proxies'
// own addresses, which a hosting platform does not promise); so a chain of proxies used to put
// every client into one bucket, and a single `X-Forwarded-For` a client sent went through as
// its address. And its limiter runs before any plugin's request hook, so a plugin cannot fix that.
//
// So every request Better Auth answers over HTTP first passes `withClientAddress`: one header of
// our own, `x-restro-client-address`, holds exactly the address `clientAddress` reads by the
// deployment's `CLIENT_ADDRESS_FROM` (the last `X-Forwarded-For` entry in `proxy`; the edge's
// header first in `cloudflare`), and Better Auth reads only that header. One a client sends is
// thrown away first, so a client cannot choose its bucket. Better Auth counts an IPv6 address by
// its /64 (`ipv6Subnet`), as `networkOf` does.
//
// A request with no address (none of the headers came; or one that is not an IP address, which a
// correct setting never gives) gets no header, and Better Auth then puts it in one bucket shared
// by every such request on that path (`127.0.0.1` under NODE_ENV test or development,
// `no-trusted-ip` otherwise). Next.js fills a missing `X-Forwarded-For` with the connection's own
// address, so behind `next start` this only happens to a request handed to the handler in code.
//
// The address is never logged.
import { type ClientAddressSource, clientAddress } from './guard/bad-codes'

/** The header Better Auth reads the client's address from; only `withClientAddress` sets it. */
export const CLIENT_ADDRESS_HEADER = 'x-restro-client-address'

/** Better Auth's `advanced.ipAddress`: our one header, and an IPv6 address by its /64. */
export const AUTH_IP_ADDRESS = {
  ipAddressHeaders: [CLIENT_ADDRESS_HEADER],
  ipv6Subnet: 64,
}

/**
 * The request with `x-restro-client-address` set to the client's address, or removed. Built from
 * the request's parts, never `new Request(request, …)`: a route handler gets a Proxy that Next.js
 * puts around the request (`proxyNextRequest` in its app-route module), and copying a request
 * reads its private fields, which the Proxy does not have ("Cannot read private member #state").
 */
export function withClientAddress(request: Request, from: ClientAddressSource): Request {
  const headers = new Headers(request.headers)
  headers.delete(CLIENT_ADDRESS_HEADER)
  const address = clientAddress(request.headers, from)
  if (address !== null) headers.set(CLIENT_ADDRESS_HEADER, address)
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    body: request.body,
    signal: request.signal,
    redirect: request.redirect,
    // A streamed body (POST) must say it is sent in one direction (the fetch standard).
    ...(request.body === null ? {} : { duplex: 'half' }),
  }
  return new Request(request.url, init)
}

type HandlesRequests = {
  handler: (request: Request) => Promise<Response>
  fetch: (request: Request) => Promise<Response>
}

/** The Better Auth instance with its handler (and `fetch`, its alias) reading the address first. */
export function countingByClientNetwork<Auth extends HandlesRequests>(
  auth: Auth,
  from: ClientAddressSource,
): Auth {
  const handler = auth.handler
  const counted = (request: Request) => handler(withClientAddress(request, from))
  return { ...auth, handler: counted, fetch: counted }
}
