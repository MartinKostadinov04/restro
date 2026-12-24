#!/bin/sh
# Runs once, when the database's volume is empty (the postgres image runs everything in
# /docker-entrypoint-initdb.d then, as the superuser): makes the migration owner and its database.
# The owner is no superuser, the same kind of role CI's `migrations-hosted-owner` job replays every
# migration as. BYPASSRLS is needed to create restro_backup, which has it (D143): Postgres lets a
# role hand out only what it holds. The other roles are made by `pnpm db:roles`.
set -eu

: "${DATABASE_OWNER_PASSWORD:?}"

# A failing statement is not written to the log, because this one holds the password.
PGOPTIONS='-c log_min_error_statement=panic' psql -v ON_ERROR_STOP=1 --quiet --no-psqlrc \
  --username "$POSTGRES_USER" --dbname postgres --set=password="$DATABASE_OWNER_PASSWORD" <<'SQL'
create role restro_owner login nosuperuser bypassrls createrole createdb noreplication
  password :'password';
create database restro owner restro_owner;
SQL
