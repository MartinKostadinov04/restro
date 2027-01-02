import { isPhoneAccountEmail } from '@restro/core'

/** An account's email as a screen may show it: null for the made-up one of a person's phones (#1280). */
export const shownEmail = (email: string): string | null =>
  isPhoneAccountEmail(email) ? null : email
