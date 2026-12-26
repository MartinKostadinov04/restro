-- A card's whole refund of an ended shared bill (`share_ended`, D202) can be recorded as confirmed
-- (#1290), as a refund of a line is: until now the check allowed `confirmed_at` on `line` rows only,
-- so such a refund stayed on its way for good. It only widens the check: every stored row is valid
-- under it, and none is changed here. A refund sent before this ends by the worker's ordinary
-- read-back. A refund the venue made itself still has no `confirmed_at`: it is read by definition.
ALTER TABLE "restro"."payment_refunds" DROP CONSTRAINT "payment_refunds_line";--> statement-breakpoint
ALTER TABLE "restro"."payment_refunds" ADD CONSTRAINT "payment_refunds_line" CHECK (("restro"."payment_refunds"."origin" = 'line') = ("restro"."payment_refunds"."line_position" is not null) and ("restro"."payment_refunds"."line_position" is null or "restro"."payment_refunds"."line_position" >= 1) and ("restro"."payment_refunds"."confirmed_at" is null or "restro"."payment_refunds"."origin" in ('line', 'share_ended')));
