# PROPOSAL — W4 storage for queue, board, runs and transcripts

> **Status: PROPOSAL. Nothing here has been created.** No Neon database, Vercel project, Blob store or any other resource exists for this yet. Every setup step below waits for iker's explicit yes.

Today the control UI (`apps/ui`) reads a fixture-backed `FactoryDataSource` (`apps/ui/src/lib/data-source.ts`). This doc proposes the real backing store so that source can be swapped without touching the UI.

## Choice

| Data | Store | Why |
| --- | --- | --- |
| Factory queue (requests, alert items, revert items) | Neon Postgres | transactional claim of the next item (`FOR UPDATE SKIP LOCKED`), dedupe by fingerprint |
| Board event log (W1 `BoardEvent`) | Neon Postgres | append-only, ordered per run by `seq`, small rows, queried by run + `seq > after` |
| Runs + metrics rollups | Neon Postgres | one row per run, joined with events for the UI and metrics |
| Agent transcripts (W2 `StreamChunk` streams) | Object storage (Vercel Blob proposed; Cloudflare R2 as alternative) | large, write-once after a node finishes; Postgres keeps only a pointer |

Live streams while a node runs: chunks go to a `stream_chunks` table (short-lived); when the node's `done` chunk lands, the chunks are written as one NDJSON object to storage, the row in `transcripts` points at it, and the live rows are deleted by the runtime's own retention job (not by hand).

## Schema sketch (Postgres)

```sql
create table runs (
  id            text primary key,
  request_id    text not null,
  repo          text not null,
  title         text not null,
  status        text not null check (status in ('queued','running','passed','failed','killed')),
  dag           jsonb,                       -- W1 DagSpec once submitted
  pr_url        text,
  cost_usd      numeric(10,4) not null default 0,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz
);

create table board_events (
  run_id   text not null references runs(id),
  seq      integer not null,
  ts       timestamptz not null,
  kind     text not null,                    -- BoardEvent['kind']
  node_id  text,
  payload  jsonb not null,                   -- full BoardEvent
  primary key (run_id, seq)
);

create table queue_items (
  id            text primary key,
  source        text not null check (source in ('request','alert','revert')),
  repo          text not null,
  title         text not null,
  body          text not null,
  hop           integer not null default 0,
  parent_id     text references queue_items(id),
  fingerprint   text not null,
  est_cost_usd  numeric(10,4) not null,
  status        text not null default 'queued' check (status in ('queued','claimed','done','rejected')),
  created_at    timestamptz not null default now()
);
create index queue_items_fingerprint_recent on queue_items (fingerprint, created_at desc);

create table stream_chunks (               -- live only; moved to object storage on 'done'
  run_id   text not null,
  node_id  text not null,
  seq      integer not null,
  ts       timestamptz not null,
  payload  jsonb not null,                  -- full StreamChunk
  primary key (run_id, node_id, seq)
);

create table transcripts (
  run_id      text not null references runs(id),
  node_id     text not null,
  object_key  text not null,                -- e.g. transcripts/<runId>/<nodeId>.ndjson
  bytes       integer not null,
  primary key (run_id, node_id)
);

create table factory_controls (            -- loop guards' persistent state
  id                    boolean primary key default true check (id),
  kill_switch           boolean not null default false,
  max_hops              integer not null default 3,
  monthly_budget_usd    numeric(10,2) not null default 100,
  dedupe_window_ms      integer not null default 86400000
);
```

The guard logic itself stays in `@factory/observability` (`admitAlert`); Postgres only stores its inputs (`queue_items`, spend, `factory_controls`).

## Cost

- Neon: Free plan, $0/month — fits early volume; would revisit if storage passes the free allowance.
- Vercel Blob on the existing free Hobby plan: $0/month within its free allowance.
- Counts against the shared $100/month compute cap only if either is upgraded; any upgrade goes to iker first.

## Draft setup steps (each needs iker's yes — none done)

1. Create a Neon project `factory` (Free plan, region near Vercel functions, e.g. us-east). — *creates a resource*
2. Apply the schema above as migration `0001_init.sql` (would be added to the repo in a follow-up PR). — *changes that DB*
3. Create a Vercel project for `apps/ui` from iker592/factory, root directory `apps/ui`, no production domain yet. — *creates a Vercel project*
4. Create a Vercel Blob store `factory-transcripts` and connect it to that project. — *creates a resource*
5. Add env vars in Vercel only (never in the repo): `DATABASE_URL` (Neon pooled connection string), `BLOB_READ_WRITE_TOKEN`. — *handles secrets*
6. Follow-up PR: `PostgresDataSource` implementing `FactoryDataSource`, selected in `apps/ui/src/lib/source.ts` when `DATABASE_URL` is set; fixture source stays the default for dev/tests.

## Open questions

- Should the UI be private (Vercel Deployment Protection) — proposed yes, since it shows repo code and transcripts.
- Transcript retention: keep forever (they feed W3's golden dataset) or prune failed runs after N days?
- Does W1 want to write `board_events` directly, or emit to a W4-owned ingest endpoint?
