// How the worker connects to Postgres. Two pools share one DATABASE_URL (the app role
// `restro_app`): the @restro/db pool for our own tables, and pg-boss's pool for the queue. The
// two together, with the one connection pg-boss keeps to listen for new jobs, stay at five
// connections: staging's own Postgres (D216) would allow more, but a hosted database behind a
// session pooler, production's plan (D43), has a small limit per project.
//
// Session timeouts are not set here. `pnpm db:roles` gives the role `restro_app` a 30 s
// `statement_timeout` and a 60 s `idle_in_transaction_session_timeout` (ALTER ROLE ... SET), so
// every connection of both pools, and of the web app, starts with them. They are not repeated as
// startup parameters in the URL: a session pooler such as Supabase's ignores those, and where a server
// honours them they would override the role's values, leaving two places that must agree.

/** Connections in the @restro/db pool (heartbeat and, later, job work on our tables). */
export const APP_POOL_MAX = 2

/**
 * Connections in pg-boss's own pool (fetching, sending, scheduling, maintenance). Each is held for
 * one short statement, never for a job's run. It was three while every queue was polled every second
 * or two; the third is now the listening connection.
 */
export const QUEUE_POOL_MAX = 2

/** pg-boss's own connection for listening, outside its pool (`useListenNotify`, #1202). */
export const QUEUE_LISTEN_CONNECTIONS = 1

/**
 * The backstop poll, in seconds, of a queue whose late jobs someone waits for (#1202). While the
 * worker listens, a sent job wakes it at once and polling is only the backstop: every 30 seconds
 * (pg-boss's default). But a job that starts later or is retried wakes no one when it falls due, so
 * the queues where a guest, a waiter or money waits for such a job are polled this often. Each
 * fetcher at 5 seconds costs about 4 MB of database traffic a day; no queue polls faster.
 */
export const WAITED_FOR_BACKSTOP_SECONDS = 5

/** The Postgres schema pg-boss keeps its tables in. The migration owner creates it. */
export const QUEUE_SCHEMA = 'pgboss'

/**
 * Runs at once per queue of the route (Sends, payment prepares, payment checks). The runs wait on
 * the POS and the provider and hold a database connection only for short transactions, never
 * across a call, so twice the pool is fine; four leaves three going with one hung. It does not
 * raise the load on a POS login: its calls go one at a time whatever this number is
 * (`InstanceBudgets`). The queues' `groupConcurrency: 1` keeps one key to one run.
 */
export const ROUTE_RUNS_AT_ONCE = 4
