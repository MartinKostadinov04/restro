# `@restro/youtube` — the music search's one boundary (D182)

Every call Restro makes to the music service is in this package, and nothing else anywhere speaks
to it (D182 point 2). It holds the search, the details call, the music-only filter ported from the
MVP, and Zod at the boundary on every response.

It is **not** a POS connector and **not** a payment provider (D182 point 3): it reads a public
catalogue and writes nothing. It is in neither `CONNECTOR_PACKAGES` nor `PAYMENT_PACKAGES` in
`.dependency-cruiser.cjs`, and the rules for those two must not be stretched to cover it. It has
its own rule instead, `music-only-from-web-music-and-worker`, which admits exactly two importers:

- `apps/web/src/music/` — the server action the guest's search goes through, and the key;
- `apps/worker/` — D174's refresh job, which calls the details endpoint by id on a clock.

`packages/shell`, `packages/faces/*`, `packages/core`, `packages/db`, a connector package and a
payment package are refused by name. A face never learns there is a provider at all: it is handed
songs.

## What #524 must put on the guest's screen (D182 point 6)

**This is an obligation of the provider's licence, not a design choice.** The guest's screen is
[#524](https://github.com/MartinKostadinov04/restro/issues/524) and not this package's, so this file
is the record, and it is here so that #524 cannot miss it. Martin accepted the obligation on
11-30 (D182 point 6). Three things, none of them optional while we use this provider:

1. **A brand feature beside the search**, and one of the marks the provider publishes — not a
   sentence of our own. The provider's Branding Guidelines allow only the logos they publish and
   place them next to where the API implementation appears on the page. Plain words such as
   "Powered by YouTube" are **not** established as sufficient; neither page says they are, so we do
   not assume it. Of the three marks, the guidelines' own test points to *developed with YouTube*
   for a song-request screen (D182 point 6).
2. **The mark links out**: "Any logo used within an application must link back to YouTube content
   or to a YouTube component of that application."
3. **A link to the provider's terms, and a line in ours** saying that by using the feature a guest
   agrees to be bound by the provider's terms (Developer Policies section III.A.1).

The quotation and the citations are in `docs/decisions/D182.md` point 6. Where the mark goes, and
the words our terms use, are Martin's with #524 under D105.

## What this package stores: nothing, and why that matters

The provider's API Services Developer Policies cap stored Non-Authorized Data at thirty calendar
days, identifiers included (D174). This package never writes anything. Our own song rows are
written by D173's one entry point in `packages/core/src/service/`, refreshed by their id before the
thirty days are up, and dropped by the purge job — never from here.

## The key

One platform server secret, read from the environment in `apps/web/src/music/` and in the worker
(D182 point 5). It is never `NEXT_PUBLIC_`, never in a snapshot, a face, a published file, a log,
a test fixture or this repository. Every test in this package runs on the recorded responses under
`fixtures/recordings/`; nothing here ever calls the real service.
