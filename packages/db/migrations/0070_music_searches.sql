-- The music search's daily count (#522; D182): one row per provider per the service's own
-- quota day, with how much of the platform's ration that day has spent. Not a venue's and not
-- a guest's: one key serves the whole platform, so the row is system-scope, like
-- `provider_notices` (its grants and row-level security come from table-access.ts, as every
-- system table's do).
--
-- `quota_date` is the SERVICE's day, not ours: "Daily quotas reset at midnight Pacific Time
-- (PT)" (developers.google.com/youtube/v3/determine_quota_cost, read 2026-11-30), so the
-- caller keys it in America/Los_Angeles -- never the venue's time zone, never the service day,
-- never UTC. `spent` only ever goes up within a day: a unit is counted before the call,
-- because "all API requests, including invalid requests, incur a quota cost of at least one
-- point" (same page), and is never given back -- a rollback would let a broken night spend the
-- day twice over. The service's ceiling is deliberately NOT stored here: it is the service's
-- number to change, and it lives in code with its source cited (apps/web/src/music/budget.ts).
--
-- Old rows are erased by the purge job alone, through restro_purge (D83; Martin's yes, 11-30).
CREATE TABLE "restro"."music_searches" (
	"provider_kind" text NOT NULL,
	"quota_date" date NOT NULL,
	"spent" integer DEFAULT 0 NOT NULL,
	"first_spent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_spent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	CONSTRAINT "music_searches_pkey" PRIMARY KEY("provider_kind","quota_date"),
	CONSTRAINT "music_searches_provider_kind" CHECK ("restro"."music_searches"."provider_kind" ~ '^[a-z][a-z0-9-]{0,31}$'),
	CONSTRAINT "music_searches_spent" CHECK ("restro"."music_searches"."spent" >= 0),
	CONSTRAINT "music_searches_source" CHECK ("restro"."music_searches"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "music_searches_actor" CHECK ("restro"."music_searches"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "music_searches_job_id" CHECK ("restro"."music_searches"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);
