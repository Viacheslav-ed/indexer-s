# CLAUDE.md

indexer-s: an EVM blockchain indexer on NestJS, Redis and PostgreSQL. Its main requirement is speed: blocks processed per second and lag behind the chain head.

## State and target

- **Now:** `src/rpc/` is a pool over every provider of `rpcconfig.json`: a capability probe, an adaptive concurrency limit per provider, JSON-RPC batches, retries on provider failures only, routing of `eth_getBlockReceipts` to the providers that have it, and hedged calls; `/rpc/call` proxies the allowed methods. `ROLE` picks the modules a process runs (`src/config/roles.ts`: `api`, `live`, `backfill`, `enricher`, `writer`), and every process serves `/stats` and `/metrics`.
  - `live` (`src/live/`) follows the chain head and handles reorganisations. For each block it puts address records on the `{chain}:s:writes` stream and balance reads on the `{chain}:s:touched` stream. It waits once `{chain}:s:touched` holds `LIVE_MAX_QUEUE_ENTRIES` entries.
  - `backfill` (`src/backfill/`) finds the addresses of the blocks below live's first block. Once the head is 128 blocks past that block, it puts ranges of 1000 blocks on the `{chain}:backfill:ranges` stream once, the newest first. Its workers take the ranges in a consumer group and take over a range left pending for 10 minutes. From the headers and receipts of a range it puts address records on `{chain}:s:writes` and the new addresses on `{chain}:s:touched:backfill`. It waits while a range would take `{chain}:s:writes` past half of `LIVE_MAX_QUEUE_ENTRIES` entries or `{chain}:s:touched:backfill` past all of them.
  - `enricher` (`src/enricher/`) reads `{chain}:s:touched` in a consumer group, and `{chain}:s:touched:backfill` only while `{chain}:s:touched` has no entries for it. It reads native and token balances and the metadata of each new token through Multicall3, and the kind of each new address through an `eth_call` without `to` for up to 500 addresses of one block (`src/enricher/kinds.ts`). It puts the records on `{chain}:s:writes`, and deletes the entries it has read.
  - `writer` (`src/writer/`) upserts the records of `{chain}:s:writes` into PostgreSQL (`src/database/`).
  - `src/measure.ts` is a one-shot script: after `pnpm build`, `node dist/measure.js --mode live|backfill --from <block> --to <block>`. It reads a range of blocks the way live or the backfill does, writes their address records straight to PostgreSQL, and prints blocks per second with the time split into RPC wait, CPU and writes ([stage 6](docs/implementation-plan.md#етап-6-виміри)). It calls the providers and writes to the database, so it runs only on the user's word.
  - Redis holds the streams, the live checkpoint, the hashes of the last 128 blocks, the block the backfill ends below, and the Bloom filters of seen addresses and of tokens with read metadata (`src/redis/`).
- **Plan:** [docs/implementation-plan.md](docs/implementation-plan.md) holds the requirements, the decisions and the stages.
- **Target:** separate processes joined by Redis Streams:
  - an RPC pool that spreads load across every healthy provider, with batching and a concurrency limit per provider;
  - a live tracker of new heads that handles reorganisations;
  - a backfill over block ranges that resumes after a restart;
  - an extractor of addresses from blocks and receipts;
  - an enricher that reads native and token balances through Multicall3;
  - one writer of bulk upserts to PostgreSQL.
- **Storage:** PostgreSQL is the source of truth, with addresses as `bytea` and balances as `numeric(78,0)`. Redis holds queues, checkpoints and a compact set of seen addresses, never a key per address.
- **Metrics:** Prometheus metrics for throughput, RPC latency per provider, errors by class, queue depth, lag and backfill progress.

When the target and this file disagree with the code, the code is what is; update this file in the same change.

## Checks

Run these after a change and report each result. None of them rewrites files:

- `pnpm exec tsc --noEmit -p tsconfig.json`
- `pnpm exec eslint "{src,test}/**/*.ts"` — never `pnpm lint`, which carries `--fix`
- `pnpm build`
- `pnpm exec jest --passWithNoTests`

`pnpm test:e2e` calls live RPC providers, and its storage tests need the [local stand](#local-stand) up; it runs only on the user's word.

## Local stand

[compose.yaml](compose.yaml) runs Redis 8.6 (with the Bloom module) and PostgreSQL 17 on 127.0.0.1, ports `REDIS_PORT` and `POSTGRES_PORT` of `.env`. The fixed project name `indexer-s` makes every worktree share one stand. Its passwords come from `.env`, which is never printed.

- Start: `docker compose up -d --wait`. Only on the user's word, after the `container-preflight` skill.
- Stop: `docker compose stop`. `docker compose down -v` also drops the data, so it runs only when the user asks for exactly that.

## In a worktree

In a worktree under `.claude/worktrees/`:

- before the first `pnpm` command, when `node_modules/` is missing: `pnpm install --frozen-lockfile`;
- before the stand or the app runs, when `.env` is missing: ask the user for it, since its passwords must match the stand's data.

## Rules

- The rules for agents are in `.claude/rules/`.
- Git stays read-only for the agent, and nothing is started (dev server, watch mode, container) without the user's explicit word, as the user's `~/.claude/CLAUDE.md` says. The hooks in `.claude/hooks/` back the git rule up; see their [README](.claude/hooks/README.md).
- Review a change with the `review` skill; get it ready for a pull request with `pre-pr`.
- Load the skill `container-preflight` before anything starts in Docker or Podman.
