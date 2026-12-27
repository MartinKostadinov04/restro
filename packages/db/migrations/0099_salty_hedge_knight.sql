-- The provider's own id of each call, beside its answer on the payment's step (#1290). Empty on the
-- stored rows, and none is changed: an old call's id is not known. The old code never names the
-- column, so it goes on writing while this is deployed.
ALTER TABLE "restro"."payment_steps" ADD COLUMN "request_id" text;--> statement-breakpoint
ALTER TABLE "restro"."payment_steps" ADD CONSTRAINT "payment_steps_request_id" CHECK ("restro"."payment_steps"."request_id" is null or ("restro"."payment_steps"."outcome" <> 'attempting' and "restro"."payment_steps"."request_id" ~ '^req_[A-Za-z0-9]{1,64}$'));