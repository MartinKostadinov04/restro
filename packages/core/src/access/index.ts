// The permission list and its closed types (the permissions plan, §3). The three classes leave as
// types only and their makers not at all: `core/service/access` makes them, from the roles it reads.

export type { Access, Can, Held, Need, SystemReason, Where, Who } from './closed'
export { proves } from './closed'
export * from './entry'
export * from './list'
export * from './shipped'
export * from './ways-in'
