-- The email a guest may leave when he pays for a song request, so that the payment provider
-- sends him its own confirmation of the payment (#883, D189 points 1, 2 and 8a). Nullable and
-- never required, no backfill: null is the ordinary case. It is on the supporter's own row and
-- not on `payments`, so no other kind of payment can carry one (D125 3.7 stays whole for them).
-- Cleared at the hold's end, on the capture or the release, and by the night's sweep with the
-- card hash (D189 point 8b); erased with the venue's service data (D83).
ALTER TABLE "restro"."song_supports" ADD COLUMN "receipt_email" text;--> statement-breakpoint
ALTER TABLE "restro"."song_supports" ADD CONSTRAINT "song_supports_receipt_email" CHECK ("restro"."song_supports"."receipt_email" is null or (length("restro"."song_supports"."receipt_email") between 3 and 254 and "restro"."song_supports"."receipt_email" ~ '^[^[:space:]@]+@[^[:space:]@]+$'));