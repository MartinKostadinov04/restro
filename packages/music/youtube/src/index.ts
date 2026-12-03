// The music service's one boundary (D182). Only `apps/web/src/music/` and `apps/worker/` may
// import this package; see README.md for the rule and for what #524 owes the provider's licence.

export { type MusicFailure, MusicServiceError, safeReason } from './errors'
export { cleanText, durationMs, isRecording, isSongTitle, PROVIDER_REF } from './filter'
export {
  type CallDeps,
  collapseDuplicates,
  DETAILS_REFS_PER_CALL,
  type FoundSong,
  MUSIC_PROVIDER_KIND,
  type RefreshResult,
  recordingKey,
  refreshSongs,
  SERVICE_SEARCH_CEILING,
  type SearchResult,
  searchMusic,
} from './search'
