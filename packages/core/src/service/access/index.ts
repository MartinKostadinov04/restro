// What somebody may do, for the web app and the worker: the only files that may make an `Access`.
export { newPermissionsOfRole, oldPermissionsOfRole } from './convert'
export {
  type ActorFacts,
  loadFacts,
  type SignedIn,
  type TabletFacts,
} from './facts'
export {
  type RoleThere,
  readStanding,
  type Standing,
  type StandingInput,
  standingIn,
  type WhyNot,
} from './standing'
