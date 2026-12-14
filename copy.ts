/**
 * @module Copy
 * @description Restic-style incremental cross-backend snapshot copy.
 *
 * `copy(source, dest, opts)` clones the snapshots (metadata + data) of one
 * or more stores from a source `Backend` to a destination `Backend`,
 * transferring only what's missing at the destination:
 *
 * - A version is skipped the moment its metadata already exists at `dest`
 *   (a corpus snapshot is immutable, so metadata presence IS "already
 *   copied" — no content comparison needed).
 * - A data blob is skipped when its `data_key` already exists at `dest`,
 *   whether from a prior `copy()` run or because a different version in
 *   this same run already transferred the same content-addressed blob.
 *
 * `SnapshotMeta` is copied verbatim — version, timestamps, content_hash,
 * data_key, parents, and tags are untouched. A clone is a replica, not a
 * re-ingest.
 *
 * When the destination has `apply_batch` (all built-in backends except
 * `remote`), the per-store metadata commit is batched: the destination's
 * version listing is read ONCE per store (instead of one `metadata.get` per
 * version), missing versions' data blobs stream over exactly as in the
 * per-version path (singleflight, `exists` skip, `concurrency` bound), and
 * the metadata rows commit through `dest.apply_batch` in chunks of
 * `batch_size` (default 100). Every blob is transferred before the first
 * chunk commits, so the data-before-metadata invariant holds and an
 * interrupted copy still leaves no dangling metadata. Built-in backends
 * surface no per-op events from `apply_batch`, so the destination's own
 * `meta_put`/`data_put` event stream is thinner in batch mode; the
 * `on_progress` stream is unchanged apart from ordering (within a store,
 * `version_skipped` events are emitted before `version_copied`). On a
 * layered destination, batched commits reach only the bottom write layer
 * (same as `corpus.transaction()` commits) — cache layers stay cold and fill
 * lazily on later reads; pass `batch: false` to keep the per-version path,
 * whose `metadata.put` fan-out populates every write layer immediately.
 *
 * Like a failed SOURCE listing, a failed destination `metadata.list` ends the
 * iterator silently (the listing signature has no error channel). The batched
 * path probes one version through the error-channelled `metadata.get` when
 * the destination looks empty while the source has versions, and aborts the
 * store if the listing provably lied; a partially-truncated listing is
 * undetectable and degrades to idempotent re-copies of what it hid. The same
 * silent-end limitation applies to `observations.query` iterators on both
 * sides — a source-side silent failure hides observations exactly like a
 * hidden snapshot (detectable via `with_error_tracking`); a destination-side
 * silent failure cannot lose data, because every queued `observation_put`
 * collides with the hidden row's existing id inside `apply_batch` and fails
 * loudly instead of silently duplicating.
 *
 * With `opts.observations: true`, each store's observation rows are copied
 * after that store's snapshot metadata commits, on both the batched and the
 * per-version path, and always through `dest.apply_batch` in `batch_size`
 * chunks of `observation_put` ops — the only write path that preserves the
 * row verbatim (id and `created_at`; `observations.put` would re-stamp
 * `created_at`). Rows already present at the destination with identical
 * canonical content are skipped; an id present with DIFFERENT content aborts
 * the store with `validation_error` (an id conflict between producers must
 * not be silently dropped). `dry_run` counts without writing. This requires
 * `source.observations`, `dest.observations` and `dest.apply_batch` — checked
 * before any store is touched — so the remote backend (no `apply_batch`) is
 * unsupported as an observation destination. When `opts.observations` is not
 * set, the summary and `store_done` events carry no `observations` field at
 * all and existing callers' output is byte-identical to previous versions.
 *
 * `opts.after` / `opts.before` are `created_at` watermarks threaded into both
 * `source.metadata.list` (snapshot versions) and the observation query
 * (`created_after` / `created_before`), so snapshots and their observations
 * select against the same clock. As with snapshots, `copy()` cannot see a
 * failed source `observations.query`; build the source backend with
 * `with_error_tracking()` and check `tracker.errors` after `copy()` to
 * detect them.
 *
 * `opts.filter` is an optional {@link CopyFilter} consulted for every
 * candidate — a source version NOT already present at `dest` — before any
 * blob transfer. Candidates are visited oldest-first (the reverse of the
 * newest-first listing), sequentially, per store. The filter receives
 * `existing`: the destination's latest snapshot in the candidate's entity
 * group (one `entity_key`, or the store's single unkeyed group — keyed and
 * unkeyed never share a group), taken first-seen from the destination's own
 * newest-first listing and advanced by every accepted candidate whose
 * `created_at` is at or after the current one — so in-run duplicates are
 * filtered too and `existing` always tracks what `get_latest` would return
 * after the store's commits. A rejected candidate transfers nothing and
 * emits `version_skipped` with `reason: "filtered"`, counted in
 * `versions_filtered` (never `versions_skipped`, which keeps meaning
 * "already present"); the count keys (`versions_filtered` on the summary
 * and `store_done`, `filtered` on `observations`) are present ONLY when
 * `opts.filter` is set — without a filter, all output is byte-identical to
 * previous versions. The filter runs in `dry_run` too (filters are
 * read-only by contract). A filter that throws or rejects aborts the store
 * with `storage_error` (`operation: "copy.filter"`, cause = the thrown
 * value) — nothing is transferred or committed for that store; via
 * `apply_bundle`/`drain` this is transient, so the bundle stays pending
 * and is retried. Observations whose `source.version` was filtered are
 * skipped and counted in `observations.filtered` (without the drop they
 * would dangle at the destination); parent links to filtered versions are
 * not enforced, same as the existing `tags` filter.
 *
 * One consequence: a custom `data_key_fn` layout lands at the
 * destination with the SOURCE's keys, which is where the file backend's
 * `/` → `_` file-name mapping (see `backend/file.ts`) can alias two distinct
 * source keys onto one destination file; the file backend rejects the second
 * put with a `storage_error` rather than overwriting. The default
 * `${store_id}/${content_hash}` layout never collides.
 *
 * Workers-safe: this module imports only `./types.js`, `./result.js`,
 * `./concurrency.js`, `./canonical-json.js`, `./entity-group.js`,
 * `./backend/errors.js`, and `./observations/storage.js`
 * (plus type-only imports that erase at runtime) — no Node built-ins, no
 * backend implementations — so it's reachable from the main barrel without
 * pulling in anything Workers-unsafe.
 *
 * @example
 * ```ts
 * const summary = await copy(remote_backend, file_backend, {
 *   tags: ["published"],
 *   concurrency: 8,
 *   on_progress: (e) => {
 *     if (e.type === "store_done") console.log(`${e.store_id}: +${e.versions_copied}`)
 *   },
 * })
 *
 * if (summary.ok) {
 *   console.log(`copied ${summary.value.bytes_copied} bytes across ${summary.value.stores.length} stores`)
 * }
 * ```
 */

import type { Backend, BatchOp, CorpusError, Result, SnapshotMeta } from "./types.js";
import type { ObservationsClient } from "./types.js";
import { ok, err } from "./types.js";
import { parallel_map } from "./concurrency.js";
import { pipe, try_catch_async } from "./result.js";
import { canonical_json } from "./canonical-json.js";
import { storage_error } from "./backend/errors.js";
import { entity_group, latest_by_group } from "./entity-group.js";
import { observation_to_row } from "./observations/storage.js";
import type { Observation, ObservationQueryOpts } from "./observations/types.js";
import type { ObservationRow } from "./observations/schema.js";

/**
 * Progress events emitted during `copy()` via `CopyOpts.on_progress`. This is
 * the ONLY channel for observing progress — library code carries a full
 * no-console ban.
 *
 * `data_copied` / `data_skipped` fire at most once per distinct `data_key`
 * per `copy()` call, regardless of how many versions reference that key
 * (content-hash dedup — see the module doc).
 *
 * @category Types
 * @group Copy Types
 */
export type CopyProgressEvent =
	| { type: "store_start"; store_id: string }
	| { type: "version_copied"; store_id: string; version: string }
	| {
			type: "version_skipped";
			store_id: string;
			version: string;
			/**
			 * Why the version was skipped. Present ONLY with `reason: "filtered"`
			 * — a `CopyOpts.filter` rejection; a plain skip (already present at
			 * the destination) carries no `reason`.
			 */
			reason?: "filtered";
	  }
	| { type: "data_copied"; data_key: string; bytes: number }
	| { type: "data_skipped"; data_key: string }
	| {
			type: "store_done";
			store_id: string;
			versions_copied: number;
			versions_skipped: number;
			/**
			 * Versions rejected by `CopyOpts.filter`. Present ONLY when a filter
			 * is set; absent (not `undefined`) otherwise.
			 */
			versions_filtered?: number;
			/**
			 * Observation counts for this store. Present ONLY when
			 * `CopyOpts.observations` is `true`; absent (not `undefined`) otherwise.
			 */
			observations?: { copied: number; skipped: number; filtered?: number };
	  };

/**
 * Backends a `CopyFilter` may consult. The same object is passed to every
 * filter call of one `copy()` run; the filter must not mutate either backend.
 * @category Types
 * @group Copy Types
 */
export type CopyFilterContext = { source: Backend; dest: Backend };

/**
 * Per-candidate copy predicate (AD-3). Called for every candidate — a source
 * version NOT already present at `dest` — oldest-first, sequentially, before
 * any blob transfer. `existing` is the destination's latest snapshot in the
 * candidate's entity group (one `entity_key`, or the store's single unkeyed
 * group), or `undefined` when the destination has nothing in that group yet;
 * after an accepted candidate `c`, `existing` advances to `c` when
 * `c.created_at >= existing.created_at`, so in-run duplicates are filtered
 * too. Return `true` to copy the candidate, `false` to skip it (reported as
 * `version_skipped` with `reason: "filtered"`, no transfer). Read-only by
 * contract: the filter runs in `dry_run` too and must not write. A throw or
 * rejection aborts the store with `storage_error` (`operation:
 * "copy.filter"`).
 * @category Types
 * @group Copy Types
 */
export type CopyFilter = (
	candidate: SnapshotMeta,
	existing: SnapshotMeta | undefined,
	ctx: CopyFilterContext,
) => boolean | Promise<boolean>;

/**
 * The default `CopyFilter`: copy a candidate only when the destination's
 * latest snapshot in its entity group has different content — or when the
 * group is empty. Within one run this collapses in-run duplicates to their
 * oldest representative per group.
 * @category Copy
 * @group Copy
 *
 * @example
 * ```ts
 * const result = await copy(source, dest, { filter: skip_unchanged })
 * ```
 */
export const skip_unchanged: CopyFilter = (candidate, existing) =>
	existing === undefined || existing.content_hash !== candidate.content_hash;

/**
 * Options for `copy()`.
 *
 * @category Types
 * @group Copy Types
 */
export type CopyOpts = {
	/** Explicit store ids to copy. If omitted, resolved via `source.metadata.list_stores()`. */
	stores?: string[];
	/** Only copy versions carrying ALL of these tags (same semantics as `ListOpts.tags`). */
	tags?: string[];
	/**
	 * Only copy versions (and, with `observations: true`, observations) whose
	 * `created_at` is at or after this instant. Passed through to
	 * `source.metadata.list`'s `after` — same semantics as `ListOpts.after`.
	 */
	after?: Date;
	/**
	 * Only copy versions (and, with `observations: true`, observations) whose
	 * `created_at` is before this instant. Passed through to
	 * `source.metadata.list`'s `before` — same semantics as `ListOpts.before`.
	 */
	before?: Date;
	/**
	 * Optional per-candidate predicate (see {@link CopyFilter}). When set,
	 * every candidate — a source version not already present at `dest` — is
	 * visited oldest-first, sequentially, before any blob transfer; rejected
	 * candidates transfer nothing and count in `versions_filtered` (the
	 * `versions_filtered` / `filtered` count keys are present ONLY when a
	 * filter is set). The filter runs in `dry_run` too, and observations of
	 * filtered versions are dropped (counted in `observations.filtered`).
	 */
	filter?: CopyFilter;
	/**
	 * Also copy each store's observation rows, after that store's snapshot
	 * metadata commits. Rows go through `dest.apply_batch` as `observation_put`
	 * ops, which preserves them verbatim (id and `created_at`); rows already
	 * present with identical canonical content are skipped and an id with
	 * different content aborts the store with `validation_error`. Requires
	 * `source.observations`, `dest.observations` and `dest.apply_batch`
	 * (checked before any store is touched — the remote backend, which has no
	 * `apply_batch`, is unsupported as an observation destination). Default
	 * false; when unset, the summary and `store_done` events carry no
	 * `observations` field and output is unchanged.
	 */
	observations?: boolean;
	/**
	 * Preview mode. Destination presence is still checked (per-version
	 * `metadata.get` on the per-version path, a one-time destination listing
	 * on the batched path — so `versions_copied` / `versions_skipped` reflect
	 * what a real run would do), but no reads or writes touch `dest.data` and
	 * nothing is written to `dest` at all — `data_objects_copied`,
	 * `data_objects_skipped`, and `bytes_copied` stay 0.
	 */
	dry_run?: boolean;
	/** Max concurrent version-level transfers per store. Default 4. */
	concurrency?: number;
	/**
	 * Use the batched commit path when `dest.apply_batch` exists (default
	 * true). `false` forces the per-version path (one `metadata.put` per
	 * version) even when the destination supports batches — e.g. for a layered
	 * destination whose cache layers should be populated by the copy's
	 * `metadata.put` fan-out rather than left to fill lazily from the bottom
	 * write layer.
	 */
	batch?: boolean;
	/**
	 * Versions per `apply_batch` chunk on the batched path. Default 100.
	 * Ignored on the per-version path. Each chunk is one atomic apply, so the
	 * size also bounds the redo work after an interrupted copy; 100 keeps a
	 * chunk far below D1's per-statement parameter limits (each `meta_put`
	 * compiles to ~12 bound parameters → ~1.2k per chunk) while amortising the
	 * batch round-trip.
	 */
	batch_size?: number;
	on_progress?: (event: CopyProgressEvent) => void;
};

/**
 * Result of a `copy()` run.
 *
 * @category Types
 * @group Copy Types
 */
export type CopySummary = {
	stores: string[];
	versions_copied: number;
	versions_skipped: number;
	/**
	 * Versions rejected by `CopyOpts.filter`. Present ONLY when a filter is
	 * set; absent (not `undefined`) otherwise.
	 */
	versions_filtered?: number;
	data_objects_copied: number;
	data_objects_skipped: number;
	bytes_copied: number;
	dry_run: boolean;
	/**
	 * Observation copy counts across all stores. Present ONLY when
	 * `CopyOpts.observations` is `true`; absent (not `undefined`) otherwise,
	 * so consumers spreading the summary (e.g. the CLI's `clone --json`)
	 * see byte-identical output to previous versions. `filtered` is present
	 * only when a `CopyOpts.filter` is set as well.
	 */
	observations?: { copied: number; skipped: number; filtered?: number };
};

type VersionOutcome = { copied: boolean };

type StoreCounts = { copied: number; skipped: number; filtered_versions?: string[] };

/** Per-call singleflight transfer of one data blob, deduplicated by `data_key`. */
type DataTransferrer = (data_key: string, size_bytes: number) => Promise<Result<void, CorpusError>>;

const noop_progress = (_event: CopyProgressEvent): void => {};

/**
 * Partitions a store's newest-first source listing into already-present
 * versions (each emitting a plain `version_skipped` — metadata presence IS
 * "already copied", no `reason`) and the candidates the rest of the pipeline
 * considers, preserving listing order.
 */
function partition_by_presence(
	store_id: string,
	metas: SnapshotMeta[],
	dest_versions: Set<string>,
	emit: (event: CopyProgressEvent) => void,
): { candidates: SnapshotMeta[]; present: number } {
	const candidates: SnapshotMeta[] = [];
	let present = 0;
	for (const meta of metas) {
		if (dest_versions.has(meta.version)) {
			emit({ type: "version_skipped", store_id, version: meta.version });
			present++;
		} else {
			candidates.push(meta);
		}
	}
	return { candidates, present };
}

/**
 * Detects a destination listing that failed while LOOKING empty (the listing
 * signature has no error channel — see `listing.ts`): probes one version
 * through the error-channelled `metadata.get`. A `get` hit proves the
 * listing lied (abort, never re-copy everything); any error other than
 * `not_found` means the backend is broken. A partially-truncated
 * (non-empty) listing stays undetectable and degrades to idempotent
 * re-copies of the versions it hid.
 */
async function probe_dest_listing(
	dest: Backend,
	store_id: string,
	metas: SnapshotMeta[],
	dest_versions: Set<string>,
): Promise<Result<null, CorpusError>> {
	const first_meta = metas[0];
	if (dest_versions.size > 0 || first_meta === undefined) return ok(null);

	const probe = await dest.metadata.get(store_id, first_meta.version);
	if (probe.ok) {
		return err({
			kind: "storage_error",
			operation: "dest.metadata.list",
			cause: new Error(
				`copy(): destination listing for store '${store_id}' failed silently — version '${first_meta.version}' exists at dest but was absent from the listing`,
			),
		});
	}
	if (probe.error.kind !== "not_found") return err(probe.error);
	return ok(null);
}

/**
 * The filter stage (AD-3/AD-6) — runs when `CopyOpts.filter` is set, on both
 * the batched and the per-version path, BEFORE any blob transfer (nothing is
 * transferred or committed for the store until it returns).
 *
 * Candidates (source versions not already present at `dest`) are visited
 * oldest-first — the reverse of the newest-first listing — sequentially. For
 * each candidate the filter receives the destination's latest snapshot in
 * the candidate's entity group (`entity-group.ts`): first-seen from the
 * destination's own newest-first listing, then advanced by every accepted
 * candidate whose `created_at` is at or after the current one. A rejection
 * emits `version_skipped` with `reason: "filtered"` and transfers nothing; a
 * filter throw or rejection aborts the store with `storage_error`
 * (`operation: "copy.filter"`).
 *
 * Returns the accepted candidates in source-listing (newest-first) order and
 * the rejected versions (oldest-first visit order; membership, not order,
 * is what the observation pass consumes).
 */
async function select_candidates(
	store_id: string,
	candidates: SnapshotMeta[],
	dest_metas: SnapshotMeta[],
	filter: CopyFilter,
	ctx: CopyFilterContext,
	emit: (event: CopyProgressEvent) => void,
): Promise<Result<{ accepted: SnapshotMeta[]; filtered: string[] }, CorpusError>> {
	const existing_by_group = latest_by_group(dest_metas);
	const accepted: SnapshotMeta[] = [];
	const filtered: string[] = [];

	for (let i = candidates.length - 1; i >= 0; i--) {
		const meta = candidates[i];
		if (meta === undefined) continue;

		const group = entity_group(meta);
		const existing = existing_by_group.get(group);
		const verdict = await try_catch_async(
			async () => filter(meta, existing, ctx),
			(cause) => cause,
		);
		if (!verdict.ok) return err(storage_error("copy.filter")(verdict.error));

		if (verdict.value) {
			accepted.push(meta);
			const current = existing_by_group.get(group);
			if (current === undefined || meta.created_at >= current.created_at) existing_by_group.set(group, meta);
		} else {
			emit({ type: "version_skipped", store_id, version: meta.version, reason: "filtered" });
			filtered.push(meta.version);
		}
	}

	accepted.reverse();
	return ok({ accepted, filtered });
}

async function resolve_store_ids(source: Backend, opts: CopyOpts): Promise<Result<string[], CorpusError>> {
	if (opts.stores) return ok(opts.stores);

	if (!source.metadata.list_stores) {
		return err({
			kind: "invalid_config",
			message:
				"copy(): source backend has no metadata.list_stores() — pass opts.stores explicitly (e.g. `--store <id>` on the CLI) to select which stores to copy.",
		});
	}

	const ids: string[] = [];
	for await (const id of source.metadata.list_stores()) ids.push(id);
	return ok(ids);
}

/**
 * Builds a per-`copy()`-call data transferrer. Concurrent calls for the same
 * `data_key` share one in-flight promise (a JS `Map` cache keyed by
 * `data_key`, populated synchronously before the first `await`, so there's no
 * race window between two version tasks checking "is this key already being
 * transferred") — this is what makes the content-hash dedup deterministic
 * under `parallel_map` concurrency: two versions sharing a `data_key` always
 * produce exactly one `data_copied` (or `data_skipped`) event and one
 * physical transfer, never two.
 *
 * `dest.data.exists` is always checked first (this IS the idempotency check —
 * re-running `copy()` against an already-populated dest transfers zero
 * bytes). The stream is piped straight from `source.data.get` into
 * `dest.data.put`; nothing is buffered into memory here.
 */
function make_data_transferrer(
	source: Backend,
	dest: Backend,
	emit: (event: CopyProgressEvent) => void,
): DataTransferrer {
	const in_flight = new Map<string, Promise<Result<void, CorpusError>>>();

	return function transfer(data_key, size_bytes) {
		const cached = in_flight.get(data_key);
		if (cached) return cached;

		const promise = (async (): Promise<Result<void, CorpusError>> => {
			const exists = await dest.data.exists(data_key);
			if (exists) {
				emit({ type: "data_skipped", data_key });
				return ok(undefined);
			}

			return pipe(source.data.get(data_key))
				.flat_map((handle) => dest.data.put(data_key, handle.stream()))
				.tap(() => {
					emit({ type: "data_copied", data_key, bytes: size_bytes });
				})
				.result();
		})();

		in_flight.set(data_key, promise);
		return promise;
	};
}

/**
 * Per-version path (destinations without `apply_batch`, or `batch: false`).
 * Copy (or skip) one version. Data is always transferred BEFORE metadata is
 * written at `dest` — an interruption between the two calls leaves no
 * metadata pointing at missing data (the reverse order would).
 */
async function copy_version(
	meta: SnapshotMeta,
	dest: Backend,
	dry_run: boolean,
	on_progress: (event: CopyProgressEvent) => void,
	transfer_data: DataTransferrer,
): Promise<Result<VersionOutcome, CorpusError>> {
	const existing = await dest.metadata.get(meta.store_id, meta.version);
	if (existing.ok) {
		on_progress({ type: "version_skipped", store_id: meta.store_id, version: meta.version });
		return ok({ copied: false });
	}

	if (dry_run) {
		on_progress({ type: "version_copied", store_id: meta.store_id, version: meta.version });
		return ok({ copied: true });
	}

	return pipe(transfer_data(meta.data_key, meta.size_bytes))
		.flat_map(() => dest.metadata.put(meta))
		.tap(() => {
			on_progress({ type: "version_copied", store_id: meta.store_id, version: meta.version });
		})
		.map((): VersionOutcome => ({ copied: true }))
		.result();
}

/**
 * Per-version store driver: the existing `parallel_map` loop over
 * `copy_version`, extracted so `copy()` can dispatch between the two paths.
 *
 * With `filter` set, the destination is listed ONCE up front (presence set +
 * latest-per-entity-group map, with the same silent-listing probe the
 * batched path uses), already-present versions are skipped from that
 * listing, the filter stage runs over the remaining candidates, and only
 * accepted metas enter the `copy_version` loop — which still performs its
 * own `metadata.get` presence check as the final oracle.
 */
async function copy_store_per_version(
	dest: Backend,
	store_id: string,
	metas: SnapshotMeta[],
	dry_run: boolean,
	concurrency: number,
	on_progress: (event: CopyProgressEvent) => void,
	transfer_data: DataTransferrer,
	filter?: CopyFilter,
	ctx?: CopyFilterContext,
): Promise<Result<StoreCounts, CorpusError>> {
	let copied = 0;
	let skipped = 0;
	let aborted: CorpusError | undefined;

	let accepted: SnapshotMeta[] = metas;
	let filtered_versions: string[] | undefined;

	if (filter !== undefined && ctx !== undefined) {
		const dest_metas: SnapshotMeta[] = [];
		for await (const meta of dest.metadata.list(store_id)) dest_metas.push(meta);
		const dest_versions = new Set(dest_metas.map((meta) => meta.version));

		const probe = await probe_dest_listing(dest, store_id, metas, dest_versions);
		if (!probe.ok) return err(probe.error);

		const { candidates, present } = partition_by_presence(store_id, metas, dest_versions, on_progress);
		const selection = await select_candidates(store_id, candidates, dest_metas, filter, ctx, on_progress);
		if (!selection.ok) return err(selection.error);

		accepted = selection.value.accepted;
		filtered_versions = selection.value.filtered;
		skipped = present;
	}

	await parallel_map(
		accepted,
		async (meta) => {
			if (aborted) return;
			const result = await copy_version(meta, dest, dry_run, on_progress, transfer_data);
			if (!result.ok) {
				aborted = result.error;
				return;
			}
			if (result.value.copied) copied++;
			else skipped++;
		},
		concurrency,
	);

	if (aborted) return err(aborted);
	return ok({ copied, skipped, ...(filtered_versions !== undefined && { filtered_versions }) });
}

/**
 * Batched store driver (destination has `apply_batch`). Reads the
 * destination's version listing ONCE, then transfers only the missing
 * versions' blobs (same singleflight transferrer as the per-version path) and
 * commits their metadata through `apply_batch` in chunks of `batch_size`.
 *
 * Data-before-metadata holds at chunk granularity: every blob is transferred
 * before the first chunk's metadata commits, so an interrupted copy never
 * leaves metadata pointing at missing data. A failed data transfer aborts the
 * store before any chunk commits (nothing is half-committed); a failed
 * `apply_batch` leaves earlier chunks committed — metadata for versions whose
 * data IS present — and a re-run resumes via the destination listing.
 *
 * The destination's own event stream is thinner here: built-in backends emit
 * no per-op events from `apply_batch` (unlike `metadata.put`'s `meta_put`).
 * The `on_progress` stream is equivalent, with `version_skipped` events
 * emitted up front before any transfer. With `filter` set, the filter stage
 * runs after the destination listing and before any transfer, and rejected
 * candidates never reach the transfer or commit loops.
 */
async function copy_store_batched(
	dest: Backend,
	store_id: string,
	metas: SnapshotMeta[],
	dry_run: boolean,
	concurrency: number,
	batch_size: number,
	filter: CopyFilter | undefined,
	ctx: CopyFilterContext | undefined,
	on_progress: (event: CopyProgressEvent) => void,
	transfer_data: DataTransferrer,
): Promise<Result<StoreCounts, CorpusError>> {
	const apply_batch = dest.apply_batch;
	if (!apply_batch) {
		return err({
			kind: "invalid_config",
			message: "copy(): batched path requires a destination backend with apply_batch",
		});
	}

	// The dest listing is kept as metas (not just versions) so the filter's
	// latest-per-entity-group map comes from the same single listing.
	const dest_metas: SnapshotMeta[] = [];
	for await (const meta of dest.metadata.list(store_id)) dest_metas.push(meta);
	const dest_versions = new Set(dest_metas.map((meta) => meta.version));

	const probe = await probe_dest_listing(dest, store_id, metas, dest_versions);
	if (!probe.ok) return err(probe.error);

	const { candidates, present: skipped } = partition_by_presence(store_id, metas, dest_versions, on_progress);

	let accepted = candidates;
	let filtered_versions: string[] | undefined;
	if (filter !== undefined && ctx !== undefined) {
		const selection = await select_candidates(store_id, candidates, dest_metas, filter, ctx, on_progress);
		if (!selection.ok) return err(selection.error);
		accepted = selection.value.accepted;
		filtered_versions = selection.value.filtered;
	}

	if (dry_run) {
		for (const meta of accepted) {
			on_progress({ type: "version_copied", store_id, version: meta.version });
		}
		return ok({ copied: accepted.length, skipped, ...(filtered_versions !== undefined && { filtered_versions }) });
	}

	let aborted: CorpusError | undefined;
	const transferred: SnapshotMeta[] = [];

	await parallel_map(
		accepted,
		async (meta) => {
			if (aborted) return;
			const result = await transfer_data(meta.data_key, meta.size_bytes);
			if (!result.ok) {
				aborted = result.error;
				return;
			}
			transferred.push(meta);
		},
		concurrency,
	);

	if (aborted) return err(aborted);

	let copied = 0;
	for (let offset = 0; offset < transferred.length; offset += batch_size) {
		const chunk = transferred.slice(offset, offset + batch_size);
		const ops: BatchOp[] = chunk.map((meta) => ({ type: "meta_put", meta }));
		const commit = await apply_batch(ops);
		if (!commit.ok) return err(commit.error);
		for (const meta of chunk) {
			on_progress({ type: "version_copied", store_id, version: meta.version });
		}
		copied += chunk.length;
	}

	return ok({ copied, skipped, ...(filtered_versions !== undefined && { filtered_versions }) });
}

/**
 * The `Backend` members the observation pass drives, resolved once by
 * `check_observation_preconditions` so the per-store pass never re-narrows.
 */
type ObservationTargets = {
	source: ObservationsClient;
	dest: ObservationsClient;
	apply_batch: (ops: BatchOp[]) => Promise<Result<void, CorpusError>>;
};

type ObservationCounts = { copied: number; skipped: number; filtered?: number };

/**
 * `CopyOpts.observations: true` preconditions — checked once, before any
 * store is touched. Verbatim rows (id AND `created_at` preserved) can only
 * be committed through `BatchOp` `observation_put` ops via `apply_batch`;
 * `observations.put` would re-stamp `created_at`, so a destination without
 * `apply_batch` (the remote backend) is unsupported.
 */
function check_observation_preconditions(source: Backend, dest: Backend): Result<ObservationTargets, CorpusError> {
	if (!source.observations) {
		return err({
			kind: "invalid_config",
			message: "copy(): observations: true requires the source backend to have an observations client",
		});
	}
	if (!dest.observations) {
		return err({
			kind: "invalid_config",
			message: "copy(): observations: true requires the destination backend to have an observations client",
		});
	}
	if (!dest.apply_batch) {
		return err({
			kind: "invalid_config",
			message:
				"copy(): observations: true requires the destination backend to support apply_batch — verbatim observation rows (id and created_at preserved) can only be committed through a batch, and observations.put would re-stamp created_at",
		});
	}
	return ok({ source: source.observations, dest: dest.observations, apply_batch: dest.apply_batch });
}

/**
 * The destination's rows for one store, as a `Map` from observation id to the
 * row's canonical JSON — the idempotency/conflict oracle for the pass.
 *
 * Like every other listing surface, a failed `observations.query` ENDS the
 * iterator silently (it reports the failure as an `error` event on the
 * backend's emitter and yields nothing). A destination-side silent failure
 * cannot lose data: the queued `observation_put` ops collide with the hidden
 * rows' existing ids inside `apply_batch` and fail loudly. A source-side
 * silent failure hides rows exactly like a hidden snapshot — callers detect
 * it via `with_error_tracking()` on the source backend (see `copy()`'s doc).
 */
async function collect_observation_map(
	client: ObservationsClient,
	store_id: string,
): Promise<Result<Map<string, string>, CorpusError>> {
	const rows = new Map<string, string>();
	for await (const obs of client.query({ source_store: store_id })) {
		const canon = canonical_json(observation_to_row(obs));
		if (!canon.ok) return err(canon.error);
		rows.set(obs.id, canon.value);
	}
	return ok(rows);
}

/**
 * Per-store observation pass — runs on BOTH the batched and the per-version
 * snapshot paths, after that store's snapshot metadata commits and before
 * `store_done`. Selection mirrors the snapshot watermark: rows whose
 * `created_at` falls outside `after`/`before` are dropped, and with `tags`
 * set, only rows whose `source_version` is among the listed versions (an
 * SQL-side `version_filter`, so it applies before any storage-level limit).
 *
 * Commit is chunked `observation_put` ops through `apply_batch` (chunks of
 * `batch_size`, same chunking as snapshot metadata); `dry_run` counts the
 * queued rows without writing. An id present at the destination with
 * identical canonical content is skipped; an id present with DIFFERENT
 * content aborts the store with `validation_error` before anything is
 * written (an id conflict between producers must not be silently dropped).
 *
 * With `filtered_versions` set (i.e. a `CopyOpts.filter` ran for this
 * store), rows whose `source.version` was filtered are dropped BEFORE the
 * presence check and counted in `filtered` — at the destination they would
 * dangle, pointing at a snapshot that was never copied. `filtered` is
 * absent (not `undefined`) when no filter ran.
 */
async function copy_store_observations(
	targets: ObservationTargets,
	store_id: string,
	metas: SnapshotMeta[],
	opts: { tags?: string[]; after?: Date; before?: Date },
	dry_run: boolean,
	batch_size: number,
	filtered_versions?: ReadonlySet<string>,
): Promise<Result<ObservationCounts, CorpusError>> {
	const query: ObservationQueryOpts = {
		source_store: store_id,
		...(opts.after !== undefined && { created_after: opts.after }),
		...(opts.before !== undefined && { created_before: opts.before }),
		...(opts.tags !== undefined && opts.tags.length > 0 && { version_filter: metas.map((m) => m.version) }),
	};

	const source_rows: Observation[] = [];
	for await (const obs of targets.source.query(query)) source_rows.push(obs);

	const dest_rows = await collect_observation_map(targets.dest, store_id);
	if (!dest_rows.ok) return dest_rows;

	const queued: ObservationRow[] = [];
	let skipped = 0;
	let filtered = 0;
	for (const obs of source_rows) {
		if (filtered_versions !== undefined && filtered_versions.has(obs.source.version)) {
			filtered++;
			continue;
		}
		const row = observation_to_row(obs);
		const canon = canonical_json(row);
		if (!canon.ok) return err(canon.error);
		const existing = dest_rows.value.get(obs.id);
		if (existing === undefined) {
			queued.push(row);
		} else if (existing === canon.value) {
			skipped++;
		} else {
			return err({
				kind: "validation_error",
				message: `copy(): observation id "${obs.id}" already exists at destination with different content`,
				cause: new Error(
					`copy(): store '${store_id}' observation id '${obs.id}' exists at destination with different content (dest canonical: ${existing}; source canonical: ${canon.value})`,
				),
			});
		}
	}

	if (!dry_run) {
		for (let offset = 0; offset < queued.length; offset += batch_size) {
			const chunk = queued.slice(offset, offset + batch_size);
			const ops: BatchOp[] = chunk.map((row) => ({ type: "observation_put", row }));
			const commit = await targets.apply_batch(ops);
			if (!commit.ok) return err(commit.error);
		}
	}

	return ok({ copied: queued.length, skipped, ...(filtered_versions !== undefined && { filtered }) });
}

/**
 * Copy snapshots from `source` to `dest`, transferring only what's missing
 * at the destination.
 * @category Core
 * @group Copy
 *
 * See the module doc for the full skip/dedup semantics. Store enumeration
 * and per-store version listing are sequential; version-level data transfer
 * within a store is bounded by `opts.concurrency` (default 4) via
 * `parallel_map`. A version-level error short-circuits the REST of that
 * store (no further versions start, and on the batched path no metadata
 * chunk commits) and is returned as the overall `err()` — the
 * `on_progress` callback is the only channel that reports partial
 * progress made before the failure.
 *
 * When `dest.apply_batch` exists and `opts.batch` is not `false`, metadata
 * commits are batched in chunks of `opts.batch_size` (default 100); the
 * per-version path (one `metadata.put` per version) stays the default for
 * destinations without `apply_batch` (e.g. the remote backend).
 *
 * `copy()` cannot see source listing failures: a failed `list`/`list_stores`
 * just ends the iterator and yields a "successful" 0-version summary. Build
 * the source backend with `with_error_tracking()` and check
 * `tracker.errors` after `copy()` to detect them. On the batched path,
 * a destination listing that fails while looking empty is detected via a
 * `metadata.get` probe and aborts the store instead (see the module doc).
 *
 * @param source - Backend to read snapshots from
 * @param dest - Backend to write snapshots to
 * @param opts - Store/tag/created-at filters, per-candidate `filter`, dry-run, concurrency, batching, observations, progress callback
 * @returns A `CopySummary` on success, or the first `CorpusError` encountered
 *
 * @example
 * ```ts
 * const result = await copy(prod_backend, backup_backend, { concurrency: 8 })
 * if (!result.ok) {
 *   console.error(`clone failed: ${result.error.kind}`)
 * } else {
 *   console.log(`${result.value.versions_copied} versions, ${result.value.bytes_copied} bytes`)
 * }
 * ```
 */
export async function copy(
	source: Backend,
	dest: Backend,
	opts: CopyOpts = {},
): Promise<Result<CopySummary, CorpusError>> {
	const want_observations = opts.observations === true;
	let targets: ObservationTargets | undefined;
	if (want_observations) {
		const preconditions = check_observation_preconditions(source, dest);
		if (!preconditions.ok) return preconditions;
		targets = preconditions.value;
	}

	const store_ids_result = await resolve_store_ids(source, opts);
	if (!store_ids_result.ok) return store_ids_result;
	const store_ids = store_ids_result.value;

	const dry_run = opts.dry_run ?? false;
	const concurrency = opts.concurrency ?? 4;
	const batch_size = opts.batch_size ?? 100;
	const use_batch = (opts.batch ?? true) && dest.apply_batch !== undefined;
	const filter = opts.filter;
	const filter_ctx: CopyFilterContext | undefined = filter !== undefined ? { source, dest } : undefined;
	const on_progress = opts.on_progress ?? noop_progress;
	const list_opts = {
		...(opts.tags !== undefined && { tags: opts.tags }),
		...(opts.after !== undefined && { after: opts.after }),
		...(opts.before !== undefined && { before: opts.before }),
	};

	let data_objects_copied = 0;
	let data_objects_skipped = 0;
	let bytes_copied = 0;
	let observations_copied_total = 0;
	let observations_skipped_total = 0;

	const emit = (event: CopyProgressEvent): void => {
		if (event.type === "data_copied") {
			data_objects_copied++;
			bytes_copied += event.bytes;
		} else if (event.type === "data_skipped") {
			data_objects_skipped++;
		}
		on_progress(event);
	};

	const transfer_data = make_data_transferrer(source, dest, emit);

	let versions_copied = 0;
	let versions_skipped = 0;
	let versions_filtered_total = 0;
	let observations_filtered_total = 0;

	for (const store_id of store_ids) {
		emit({ type: "store_start", store_id });

		const metas: SnapshotMeta[] = [];
		for await (const meta of source.metadata.list(store_id, list_opts)) metas.push(meta);

		const store_result = use_batch
			? await copy_store_batched(
					dest,
					store_id,
					metas,
					dry_run,
					concurrency,
					batch_size,
					filter,
					filter_ctx,
					emit,
					transfer_data,
				)
			: await copy_store_per_version(
					dest,
					store_id,
					metas,
					dry_run,
					concurrency,
					emit,
					transfer_data,
					filter,
					filter_ctx,
				);

		if (!store_result.ok) return err(store_result.error);

		versions_copied += store_result.value.copied;
		versions_skipped += store_result.value.skipped;
		const filtered_versions = store_result.value.filtered_versions;
		if (filtered_versions !== undefined) versions_filtered_total += filtered_versions.length;

		let observation_counts: ObservationCounts | undefined;
		if (targets) {
			const observations_result = await copy_store_observations(
				targets,
				store_id,
				metas,
				opts,
				dry_run,
				batch_size,
				filter !== undefined ? new Set(filtered_versions ?? []) : undefined,
			);
			if (!observations_result.ok) return err(observations_result.error);
			observation_counts = observations_result.value;
			observations_copied_total += observation_counts.copied;
			observations_skipped_total += observation_counts.skipped;
			if (observation_counts.filtered !== undefined) observations_filtered_total += observation_counts.filtered;
		}

		emit({
			type: "store_done",
			store_id,
			versions_copied: store_result.value.copied,
			versions_skipped: store_result.value.skipped,
			...(filter !== undefined && { versions_filtered: filtered_versions?.length ?? 0 }),
			...(observation_counts && { observations: observation_counts }),
		});
	}

	return ok({
		stores: store_ids,
		versions_copied,
		versions_skipped,
		...(filter !== undefined && { versions_filtered: versions_filtered_total }),
		data_objects_copied,
		data_objects_skipped,
		bytes_copied,
		dry_run,
		...(want_observations && {
			observations: {
				copied: observations_copied_total,
				skipped: observations_skipped_total,
				...(filter !== undefined && { filtered: observations_filtered_total }),
			},
		}),
	});
}
