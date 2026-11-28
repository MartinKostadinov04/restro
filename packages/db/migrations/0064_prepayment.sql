ALTER TABLE "restro"."payments" DROP CONSTRAINT "payments_kind";--> statement-breakpoint
ALTER TABLE "restro"."payments" ALTER COLUMN "table_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."payments" ALTER COLUMN "sitting_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD COLUMN "reservation_id" text;--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_reservation_fk" FOREIGN KEY ("tenant_id","reservation_id") REFERENCES "restro"."reservations"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payments_reservation_id_idx" ON "restro"."payments" USING btree ("reservation_id") WHERE "restro"."payments"."reservation_id" is not null;--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_table_or_reservation" CHECK (case when "restro"."payments"."kind" = 'prepayment' then "restro"."payments"."reservation_id" is not null and "restro"."payments"."table_id" is null and "restro"."payments"."sitting_id" is null else "restro"."payments"."reservation_id" is null and "restro"."payments"."table_id" is not null and "restro"."payments"."sitting_id" is not null end);--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_reservation_id_format" CHECK ("restro"."payments"."reservation_id" is null or "restro"."payments"."reservation_id" ~ '^rv_[0-9A-Za-z]+$');--> statement-breakpoint
ALTER TABLE "restro"."payments" ADD CONSTRAINT "payments_kind" CHECK ("restro"."payments"."kind" in ('on_bill', 'pay_first', 'prepayment'));