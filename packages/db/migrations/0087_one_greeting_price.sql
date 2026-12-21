-- One greeting price and one give-away switch (D204, #1089). D169 priced two kinds of greeting and
-- gave the venue a switch for each; D203 left one kind, and the owner has answered the question it
-- left open: one price, and one switch that gives greetings away (D204, "Yes, one price"). So the
-- two prices become one and each pair of switches becomes one switch.
--
-- **Each group is renamed and merged, never dropped and added.** A drop-and-add would hand every
-- venue a null where its price was; a rename keeps the value, and the merge then carries the other
-- column's. Which name survives:
--   `greeting_minor`      was `tied_greeting_minor`, the price a guest attaching a greeting to a
--     song is quoted today, which is the value D204 keeps. `coalesce` takes the other column's
--     amount only where this one is null, so a venue that set both keeps the tied amount and a
--     venue that set only the stand-alone price keeps that -- the case a plain rename would lose.
--     It runs over every row, the ended ones included: `song_prices` is a history, and #999 offers
--     a venue the greeting price of its last ended row.
--   `greetings_on`        was `tied_greetings_on`; the surviving switch is on where the venue had
--     either kind of greeting on, which is how every reader has read the pair since #1116.
--   `free_greetings_on`   was `free_tied_greetings_on`, the no-charge switch for a greeting with a
--     song. Its `free_` already means "at no charge", as `free_requests_on`'s does; the two columns
--     whose "free" meant free-standing (a greeting with no song) are the ones that leave here, so
--     the prefix stops being ambiguous in this table. On where the venue gave either kind away.
--
-- **A venue's price is live data, so a walk's data may be lost if this runs twice or out of turn.**
-- The merge is written to be safe to run once; each column it reads is dropped in the same
-- migration, so a second run is a failure and not a quiet overwrite.
--
-- The check over the price columns names both of them, and `DROP COLUMN` would take it away without
-- saying so, which is why step 1 drops it by name and step 5 puts the single-column one back.
--
-- Written by hand in drizzle-kit's style, because drizzle-kit cannot tell a rename from a drop and
-- an add on its own. Privileges are unchanged (src/table-access.ts).

-- 1. The check that names both price columns.
ALTER TABLE "restro"."song_prices" DROP CONSTRAINT "song_prices_greeting_minor";--> statement-breakpoint

-- 2. The names that survive.
ALTER TABLE "restro"."song_prices" RENAME COLUMN "tied_greeting_minor" TO "greeting_minor";--> statement-breakpoint
ALTER TABLE "restro"."song_settings" RENAME COLUMN "tied_greetings_on" TO "greetings_on";--> statement-breakpoint
ALTER TABLE "restro"."song_settings" RENAME COLUMN "free_tied_greetings_on" TO "free_greetings_on";--> statement-breakpoint

-- 3. The values of the columns that go. Owner access for both backfills, as `packages/db/CLAUDE.md`
-- asks: a host whose owner lacks BYPASSRLS would otherwise match no row and carry nothing over,
-- silently, and every venue's greeting price would be the null this migration exists to avoid.
ALTER TABLE "restro"."song_prices" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "restro"."song_prices" SET "greeting_minor" = coalesce("greeting_minor", "free_greeting_minor");--> statement-breakpoint
ALTER TABLE "restro"."song_prices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "restro"."song_settings" NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
UPDATE "restro"."song_settings" SET "greetings_on" = "greetings_on" or "free_standing_greetings_on", "free_greetings_on" = "free_greetings_on" or "free_standalone_greetings_on";--> statement-breakpoint
ALTER TABLE "restro"."song_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- 4. The columns themselves, once their values have been carried over.
ALTER TABLE "restro"."song_prices" DROP COLUMN "free_greeting_minor";--> statement-breakpoint
ALTER TABLE "restro"."song_settings" DROP COLUMN "free_standing_greetings_on";--> statement-breakpoint
ALTER TABLE "restro"."song_settings" DROP COLUMN "free_standalone_greetings_on";--> statement-breakpoint

-- 5. The same rule over the one price that is left: null, or above zero (rule 8). A venue that
-- takes no greeting price has a null here; a price of nothing stays impossible.
ALTER TABLE "restro"."song_prices" ADD CONSTRAINT "song_prices_greeting_minor" CHECK ("restro"."song_prices"."greeting_minor" is null or "restro"."song_prices"."greeting_minor" > 0);
