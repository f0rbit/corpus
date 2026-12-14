# corpus

a functional snapshotting library for typescript. store versioned data with lineage tracking, content deduplication, and multiple backend support (memory, file, cloudflare d1/r2).

## install

```bash
bun add @f0rbit/corpus
```

## usage

```typescript
import { z } from "zod";
import { create_corpus, create_memory_backend, define_store, json_codec } from "@f0rbit/corpus";

const TimelineSchema = z.object({
	items: z.array(z.object({ id: z.string(), text: z.string() })),
});

const corpus = create_corpus()
	.with_backend(create_memory_backend())
	.with_store(define_store("timelines", json_codec(TimelineSchema)))
	.build();

// typed store access - version is auto-generated
const result = await corpus.stores.timelines.put({
	items: [{ id: "1", text: "hello" }],
});

if (result.ok) {
	console.log("saved:", result.value.content_hash);
}
```

## upgrading to 0.11.0

- **`CorpusError` gains two variants** — `bundle_rejected` (with a `reason` from `BUNDLE_REJECT_REASONS`) and `bundle_not_found`. Exhaustive `switch`es over `CorpusError["kind"]`, `error_path_exhaustive` provoke tables typed over `CorpusError`, and downstream `register()` failure tables stop compiling until they add arms.
- **`Store<T>` requires `get_by_meta` / `get_handle_by_meta`** (#67) — affects hand-written `Store` implementations only; `create_store` is the only factory in-repo.
- **`copy()`'s batched path** (used whenever `dest.apply_batch` exists): built-in backends emit no per-op events from `apply_batch`, so a destination's `meta_put` events disappear on the batched path; within a store, `version_skipped` events are emitted **before** `version_copied`. Layered destinations commit through the bottom write layer only (cache layers stay cold) — pass `batch: false` to restore the per-version `metadata.put` fan-out.
- **File backend corruption is now an error, never silent.** A corrupt or unreadable `_meta.json` / `_observations.json` returns `storage_error` (and `list`/`list_stores`/`observations.query` emit one `error` event and end) instead of reading as empty, and a put never rewrites a corrupt file. `observations.query` no longer throws on an undecodable row. Snapshot metadata with an unparsable `created_at`/`invoked_at` in a file-backend `_meta.json` is rejected the same way. No D1 migration is needed for 0.11.0.
- **Bundle verification classifies corruption.** `open_bundle` maps corrupt bundled content (malformed store `_meta.json`, corrupt `_observations.json`, undecodable observation row) to `bundle_rejected` (`digest_mismatch` / `observation_digest_mismatch` / `observation_invalid`) so `drain` acks it rejected; genuine filesystem errors stay `storage_error` and are retried.

## bundles

A **bundle** is a verified, portable directory of snapshots (and optionally observations) plus a signed manifest — for disconnected, one-way replication where the producer is less trusted than the consumer. `build_bundle` stages + digests + optionally signs; `open_bundle` verifies every byte before anything is applied; `apply_bundle` copies a verified bundle into a live backend.

```typescript
import { z } from "zod";
import { copy } from "@f0rbit/corpus";
import { create_file_backend } from "@f0rbit/corpus/file";
import { build_bundle, open_bundle } from "@f0rbit/corpus/bundle";

// Produce: incremental export into the staging backend.
const built = await build_bundle({
	root: "./out/bundle",
	meta_schema: z.object({ label: z.string() }),
	meta: { label: "nightly" },
	fill: (staging) =>
		copy(create_file_backend({ base_path: "./data" }), staging, {
			stores: ["docs"],
			after: new Date("2026-01-01T00:00:00.000Z"), // previous bundle's max created_at
		}),
});

// Consume: verify every byte (optionally a signature), then apply.
const opened = await open_bundle("./inbox/bundle", {
	meta_schema: z.object({ label: z.string() }),
});
```

Transports (`create_local_spool_transport` Maildir-style spool, `create_memory_transport`) and the `drain` importer loop — verify, apply, project, ack, and re-delivery-safe by construction — round out the entry point. See the [bundles guide](https://f0rbit.github.io/corpus/guides/bundles/) and the [bundle](https://f0rbit.github.io/corpus/api/bundle/) / [copy](https://f0rbit.github.io/corpus/api/copy/) API references.

## copy filters & retention

Producers that re-ship on every poll grow a store without bound. Two mechanisms (0.12.0) solve the two halves:

- **`filter` on `copy()` / `apply_bundle` / `drain`** — an optional per-candidate predicate that skips a source version before any blob transfer, with the destination's latest version for the candidate's entity as the second argument. `skip_unchanged` ships as a built-in "same content ⇒ skip" filter.
- **`gc(backend, opts)`** — keeps the newest N versions per entity, protects observation-referenced, hook-protected and parent-linked versions, deletes metadata before blobs, and frees blobs only when a rescan proves them unreferenced. Requires a `with_error_tracking()` tracker so a failed listing can never under-count references.

```typescript
import { copy, gc, skip_unchanged, with_error_tracking } from "@f0rbit/corpus";
import { create_file_backend } from "@f0rbit/corpus/file";

// stop redundant re-ships at ingest
await copy(source, dest, { filter: skip_unchanged });

// reclaim the history already written
const { on_event, tracker } = with_error_tracking();
const backend = create_file_backend({ base_path: "./data", on_event });
const summary = await gc(backend, { stores: ["docs"], tracker, keep_latest: 3 });
```

See the [copy](https://f0rbit.github.io/corpus/api/copy/) and [gc](https://f0rbit.github.io/corpus/api/gc/) API references.

## zod compatibility

corpus supports **zod 3.25 or newer** (tested on 3.25.76 and 4.x). Two details make this work:

- Consumer-supplied schemas (`json_codec`, `pipeline_template_store`, `define_observation_type`, `testing.arb`, `testing.arbitrary`) are typed via the structural `SchemaLike` interface — no zod generation is imported into corpus's public types, and both zod 3 and zod 4 schemas (or plain `{ parse }` parsers) satisfy it.
- corpus's own internal schemas always import the `zod/v4` export subpath, which ships with every zod version in the supported range, so their behaviour is identical whichever generation your project installs.

## upgrading to 0.9.0

0.9.0 adds `entity_key` to snapshots and observations, which adds a nullable column to both D1 tables. D1 consumers must generate and apply the migration **before** deploying: see [Upgrading to 0.9.0](https://f0rbit.github.io/corpus/guides/cloudflare/) and the [entities guide](https://f0rbit.github.io/corpus/guides/entities/). File and memory backends need no migration.

## cli

A read-only command-line tool for querying and cloning corpus snapshots across backends.

### install & usage

```bash
bunx @f0rbit/corpus stores          # list all stores
bunx @f0rbit/corpus versions <store>  # list versions
bunx @f0rbit/corpus show <store> <version>  # metadata
bunx @f0rbit/corpus cat <store> <version>   # snapshot data
bunx @f0rbit/corpus lineage <store> <version>  # parent graph
bunx @f0rbit/corpus clone <src> <dest>  # copy snapshots
```

`bunx corpus` (unscoped) resolves a **different** npm package — always use the scoped `@f0rbit/corpus` specifier, or `bun add -d @f0rbit/corpus` and invoke the installed `corpus` bin directly.

### commands

| Command    | Purpose                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------- |
| `stores`   | List all stores in the backend, optionally with version counts (`--counts`)                        |
| `versions` | List versions in a store, with filtering (`--limit`, `--before`, `--after`, `--tag`)               |
| `show`     | Show metadata for a snapshot (version, content hash, size, parents, tags, observations)            |
| `cat`      | Output snapshot data—decoded via config codecs or raw bytes (`--raw`), with JSON export (`--json`) |
| `lineage`  | Show the ancestor graph for a snapshot, rendering as tree or JSON                                  |
| `clone`    | Copy snapshots from source to destination backend, with dry-run support and progress tracking      |

### clone example

```bash
export CLOUDFLARE_ACCOUNT_ID="<account-id>"
export CLOUDFLARE_API_TOKEN="<token>"
export CORPUS_D1_DATABASE_ID="<db-id>"
export CORPUS_R2_BUCKET="<bucket>"
export CORPUS_R2_ACCESS_KEY_ID="<r2-token-id>"
export CORPUS_R2_SECRET_ACCESS_KEY="<sha256-of-r2-token-secret>"

bunx @f0rbit/corpus clone remote ~/corpus-backup
```

The remote backend works with Cloudflare D1 and R2 via HTTP APIs (no Worker required on read-only paths). See the [CLI documentation](https://f0rbit.github.io/corpus/cli/overview) for full config discovery, backend resolution, codec setup, and schema-validated content retrieval.

**Mutating commands** (put, delete, tag editing) are deferred—v1 is read-only with safe token postures (read-scoped credentials).

## for package authors

If you're building a package with types you want to test via property-based testing, add a testing registrar to vend arbitraries and failure cases. See [`docs/templates/testing/register.ts`](docs/templates/testing/register.ts) for a copy-paste template with full comments, and the [testing documentation](docs/src/content/docs/testing/) for the full substrate reference.

## todo

- [ ] orphan blob sweep (DataClient listing + grace period) — recovers gc crash leaks, aborted-tx R2 orphans, interrupted copies
- [ ] graduation: `f0rbit/no-ambient-effects` warns (32, @f0rbit/lint 0.3.0) — `generate_version`/`generate_observation_id`'s clock/rng reads and `corpus.ts`/`observations/storage.ts`'s inline `new Date()` timestamps sit in general-purpose modules, not dedicated provider files, so `ambient_effect_files` would over-suppress; revisit as a real clock/rng-injection refactor if it becomes a testing pain point (see the backend-equivalence suite's existing Date-precision special-casing; context in AGENTS.md's linting section)
- [ ] graduation: `f0rbit/prefer-pipe` warns (7, @f0rbit/lint 0.3.0) — all inside `corpus.transaction(async (tx) => ...)` test bodies that thread 2-3 prior Result values into a later step; `pipe()`'s single-threaded chain doesn't compose cleanly for that shape without nesting. Revisit if result.ts grows a multi-value combinator (context in AGENTS.md's linting section)
