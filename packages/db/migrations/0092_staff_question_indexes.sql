-- In the order the app mostly writes these tables, the Log last: each index holds its table against
-- writes until the end of the transaction, and the generated order (by name) invited a deadlock.
CREATE INDEX "sittings_venue_id_updated_at_idx" ON "restro"."sittings" USING btree ("venue_id","updated_at");--> statement-breakpoint
CREATE INDEX "sent_orders_awaiting_approval_idx" ON "restro"."sent_orders" USING btree ("venue_id") WHERE "restro"."sent_orders"."state" = 'awaiting_approval';--> statement-breakpoint
CREATE INDEX "sent_orders_venue_id_updated_at_idx" ON "restro"."sent_orders" USING btree ("venue_id","updated_at");--> statement-breakpoint
CREATE INDEX "payments_venue_id_service_date_idx" ON "restro"."payments" USING btree ("venue_id","service_date");--> statement-breakpoint
CREATE INDEX "payments_venue_id_updated_at_idx" ON "restro"."payments" USING btree ("venue_id","updated_at");--> statement-breakpoint
CREATE INDEX "payment_lines_venue_id_updated_at_idx" ON "restro"."payment_lines" USING btree ("venue_id","updated_at");--> statement-breakpoint
CREATE INDEX "log_entries_payment_id_idx" ON "restro"."log_entries" USING btree ("payment_id","seq") WHERE "restro"."log_entries"."payment_id" is not null;