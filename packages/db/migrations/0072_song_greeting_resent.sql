-- A refused tied greeting may be sent again once (#734, D185 part 3). The state cannot tell the
-- first refusal from the second (a re-send puts it back to waiting), so one boolean says the
-- re-send was taken. Rows already written default to false: no backfill.
ALTER TABLE "restro"."song_requests" ADD COLUMN "greeting_resent" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."song_requests" ADD CONSTRAINT "song_requests_greeting_resent" CHECK (not "restro"."song_requests"."greeting_resent" or "restro"."song_requests"."greeting_text" is not null);
