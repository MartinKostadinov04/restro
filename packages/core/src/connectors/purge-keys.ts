// The foreign keys into the first connector's own tables, and how the purge answers for each
// (#522; D67, D83). They live in this folder for one reason: a key carries the name Postgres
// gave it, and the first connector's tables are named after the vendor, which no platform file
// may spell (the vendor-word test). `apps/worker/src/jobs/purge-keys.ts` spreads this record into
// the platform's one, so the worker's own files stay free of the name while the record stays
// complete — the test there reads every key out of `pg_constraint` and fails on one nobody named.
//
// Pure data: no I/O, nothing to configure.

/**
 * The connector layer's share of `PURGED_KEY_ANSWERS`, by `<referring table>.<constraint>`.
 * The answers read the same way as the platform's: "children first" means the referring rows are
 * erased before the row they name.
 */
export const TILL_PURGED_KEY_ANSWERS: Readonly<Record<string, string>> = {
  // The till venues of an instance, erased by the instance purge (D91), and the places that hang
  // on them (D95).
  'places.places_barsy_venue_fk':
    'children first: the places go before the till venues they hang on',
  // Into `integrations`: the instance purge erases its till venues earlier in the same transaction.
  'barsy_venues.barsy_venues_integration_fk':
    'children first: erased earlier in the same transaction',
  // Into `venues`: a step of the venue purge erases the link before the venue row.
  'barsy_venues.barsy_venues_venue_fk':
    'children first: erased by a step of the venue purge before the venue row',
}
