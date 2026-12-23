-- The organisation's roles and who has them (D212). Two new tables, and three that exist change:
-- the sessions, the shared tablets and the Log get columns or lose a NOT NULL, without a rewrite.
-- Every pending migration runs in one transaction, so a lock is held from its statement to the end:
-- the tables written all the time come last, in the order the app mostly writes them, the Log last
-- of all. Each takes its strongest lock first, so none is upgraded halfway (a deadlock).
-- Whatever asks for a table after this does waits behind it, so it waits for a lock 2 seconds at
-- most, as long as a service write waits before it answers "busy". Then the whole transaction
-- fails with nothing changed, and it can be run again.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
CREATE TABLE "restro"."roles" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"permissions" text[] NOT NULL,
	"kind" text,
	"edited_at" timestamp with time zone,
	"catalogue_seen" integer NOT NULL,
	"made_from" text,
	"version" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"holder" text GENERATED ALWAYS AS (case kind when 'owner' then 'owner' when 'admin' then 'admin' when 'shared_tablet' then 'tablet' else 'any' end) STORED NOT NULL,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roles_tenant_id_id_holder_unique" UNIQUE("tenant_id","id","holder"),
	CONSTRAINT "roles_id_format" CHECK ("restro"."roles"."id" ~ '^rl_[0-9A-Za-z]+$'),
	CONSTRAINT "roles_name_length" CHECK (char_length("restro"."roles"."name") between 1 and 120 and "restro"."roles"."name" = btrim("restro"."roles"."name")),
	CONSTRAINT "roles_kind" CHECK ("restro"."roles"."kind" is null or "restro"."roles"."kind" in ('owner', 'admin', 'venue_owner', 'manager', 'staff', 'shared_tablet')),
	CONSTRAINT "roles_made_from" CHECK ("restro"."roles"."made_from" is null or "restro"."roles"."made_from" in ('owner', 'admin', 'venue_owner', 'manager', 'staff', 'shared_tablet')),
	CONSTRAINT "roles_permissions" CHECK (array_position("restro"."roles"."permissions", null) is null and (cardinality("restro"."roles"."permissions") = 0 or array_to_string("restro"."roles"."permissions", ',') ~ '^[a-z_]+[.][a-z_]+(,[a-z_]+[.][a-z_]+)*$') and array_to_string("restro"."roles"."permissions", ',') !~ '(^|,)restro[.]'),
	CONSTRAINT "roles_owner_fixed" CHECK ("restro"."roles"."kind" is distinct from 'owner' or ("restro"."roles"."edited_at" is null and "restro"."roles"."archived_at" is null)),
	CONSTRAINT "roles_versions" CHECK ("restro"."roles"."catalogue_seen" > 0 and "restro"."roles"."version" > 0),
	CONSTRAINT "roles_source" CHECK ("restro"."roles"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "roles_actor" CHECK ("restro"."roles"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "roles_job_id" CHECK ("restro"."roles"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);--> statement-breakpoint
CREATE TABLE "restro"."role_assignments" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"staff_member_id" text NOT NULL,
	"role_id" text NOT NULL,
	"role_holder" text NOT NULL,
	"venue_id" text,
	"ended_at" timestamp with time zone,
	"source" text NOT NULL,
	"actor" text NOT NULL,
	"job_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_assignments_id_format" CHECK ("restro"."role_assignments"."id" ~ '^ra_[0-9A-Za-z]+$'),
	CONSTRAINT "role_assignments_holder" CHECK ("restro"."role_assignments"."role_holder" in ('owner', 'admin', 'any')),
	CONSTRAINT "role_assignments_owner_everywhere" CHECK ("restro"."role_assignments"."role_holder" <> 'owner' or "restro"."role_assignments"."venue_id" is null),
	CONSTRAINT "role_assignments_source" CHECK ("restro"."role_assignments"."source" in ('guest', 'staff', 'worker', 'provider', 'restro', 'pos')),
	CONSTRAINT "role_assignments_actor" CHECK ("restro"."role_assignments"."actor" ~ '^(system|guest|(user|staff|integration|operator):[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$'),
	CONSTRAINT "role_assignments_job_id" CHECK ("restro"."role_assignments"."job_id" ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$')
);--> statement-breakpoint
ALTER TABLE "restro"."roles" ADD CONSTRAINT "roles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" ADD CONSTRAINT "role_assignments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "restro"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" ADD CONSTRAINT "role_assignments_venue_fk" FOREIGN KEY ("tenant_id","venue_id") REFERENCES "restro"."venues"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" ADD CONSTRAINT "role_assignments_staff_member_fk" FOREIGN KEY ("tenant_id","staff_member_id") REFERENCES "restro"."staff_members"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "restro"."role_assignments" ADD CONSTRAINT "role_assignments_role_fk" FOREIGN KEY ("tenant_id","role_id","role_holder") REFERENCES "restro"."roles"("tenant_id","id","holder") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "roles_shipped_unique" ON "restro"."roles" USING btree ("tenant_id","kind") WHERE "restro"."roles"."kind" in ('owner', 'admin', 'shared_tablet') and "restro"."roles"."archived_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignments_live_venue_unique" ON "restro"."role_assignments" USING btree ("tenant_id","staff_member_id","role_id","venue_id") WHERE "restro"."role_assignments"."venue_id" is not null and "restro"."role_assignments"."ended_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "role_assignments_live_organization_unique" ON "restro"."role_assignments" USING btree ("tenant_id","staff_member_id","role_id") WHERE "restro"."role_assignments"."venue_id" is null and "restro"."role_assignments"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "role_assignments_role_id_idx" ON "restro"."role_assignments" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "role_assignments_venue_id_idx" ON "restro"."role_assignments" USING btree ("venue_id");--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.roles');--> statement-breakpoint
SELECT restro.enable_tenant_rls('restro.role_assignments');--> statement-breakpoint
-- One pass over each table: its columns and checks in one statement.
ALTER TABLE "restro"."auth_session"
	ADD COLUMN "made_by" text,
	ADD CONSTRAINT "auth_session_made_by" CHECK ("restro"."auth_session"."made_by" is null or "restro"."auth_session"."made_by" in ('password', 'passkey', 'tablet'));--> statement-breakpoint
ALTER TABLE "restro"."shared_devices"
	ADD COLUMN "role_id" text,
	ADD COLUMN "role_holder" text,
	ADD CONSTRAINT "shared_devices_role_fk" FOREIGN KEY ("tenant_id","role_id","role_holder") REFERENCES "restro"."roles"("tenant_id","id","holder") ON DELETE no action ON UPDATE no action,
	ADD CONSTRAINT "shared_devices_role" CHECK (("restro"."shared_devices"."role_id" is null) = ("restro"."shared_devices"."role_holder" is null) and ("restro"."shared_devices"."role_holder" is null or "restro"."shared_devices"."role_holder" in ('tablet', 'any')));--> statement-breakpoint
ALTER TABLE "restro"."log_entries"
	ALTER COLUMN "venue_id" DROP NOT NULL,
	ALTER COLUMN "service_date" DROP NOT NULL,
	ADD CONSTRAINT "log_entries_organization" CHECK (("restro"."log_entries"."venue_id" is null) = ("restro"."log_entries"."service_date" is null) and ("restro"."log_entries"."venue_id" is not null or "restro"."log_entries"."retention" = 'record'));--> statement-breakpoint
CREATE INDEX "log_entries_organization_at_idx" ON "restro"."log_entries" USING btree ("tenant_id","at" DESC NULLS LAST) WHERE "restro"."log_entries"."venue_id" is null;--> statement-breakpoint
-- For this migration only: the next one in the same transaction waits as it did before.
SET LOCAL lock_timeout TO DEFAULT;
