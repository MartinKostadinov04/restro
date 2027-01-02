// The permission list and its closed types (the permissions plan, §3). The classes leave as types
// only and their makers not at all: `core/service/access` makes them, from the roles it reads. The
// system's own authority has its own way out (`system-authority.ts`), which the web app may not use.

export * from './action-sign-in'
export type {
  Access,
  AnyOf,
  Authority,
  Can,
  Held,
  JobPurpose,
  Need,
  Purpose,
  Signed,
  Stated,
  SystemReason,
  Where,
  Who,
} from './closed'
export { proves } from './closed'
export { changedKeys, countedKeys, withDependents, withNeeds } from './closure'
export * from './entry'
export * from './list'
export * from './shipped'
export * from './view'
export * from './ways-in'
