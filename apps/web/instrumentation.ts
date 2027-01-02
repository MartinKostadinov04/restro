// What the web app checks once, when the server starts, before it answers any request (Next.js's
// `register`, which `next build` never calls). A setting read per request by the proxy is checked
// here too, so a bad value stops the app at start-up instead of failing every page it touches.
import {
  bookingFrameAncestors,
  passkeySite,
  refuseTestValuesInProduction,
  refuseUnknownPaymentsEnv,
} from '@/server/env'

export function register(): void {
  // The sites that may frame the booking page (#581, D178): throws, naming the variable and never
  // its value, when it is not up to three origins.
  bookingFrameAncestors()
  // A PAYMENTS_ENV that is none of the four environments (#1412): throws, naming it, since a misspelt
  // `production` would switch off the check below and every card payment. Unset is allowed.
  refuseUnknownPaymentsEnv()
  // A Cloudflare test secret for the human check where money is real (#1029, RR-6): the app stops
  // here, naming TURNSTILE_SECRET_KEY, instead of starting healthy and failing its first page.
  refuseTestValuesInProduction()
  // What people's passkeys belong to (#1280): throws, naming PASSKEY_RP_ID, when it isn't this site's
  // host or a domain above it.
  passkeySite()
}
