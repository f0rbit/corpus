/**
 * @module Gc
 * @description Metadata-driven version garbage collection: keep the newest N
 * versions per entity group, protect referenced versions, and free data blobs
 * only when a full rescan proves them unreferenced.
 *
 * `gc(backend, opts)` deletes version metadata (and, with
 * `observations: "cascade"`, the observation rows that point at those
 * versions) for the explicitly selected `opts.stores`, then deletes each
 * deleted version's data blob — but only after a SECOND full scan proves no
 * surviving snapshot anywhere on the backend still references it.
 *
 * Safety model — the four mechanisms, in order:
 *
 * 1. **Required `tracker`.** Listing surfaces end SILENTLY on failure (the
 *    signature has no error channel). A truncated scan under-counts
 *    references, and under-counting means deleting live blobs. Every listing
 *    goes through `collect_listing(opts.tracker, …)`; any tracked error
 *    aborts before the next destructive step. The tracker MUST be the one
 *    from `with_error_tracking()` wired into the backend's `on_event` —
 *    that pairing cannot be verified at runtime, so it is typed as required
 *    and documented loudly here.
 * 2. **Explicit, non-empty `stores`.** There is no implicit all-store gc:
 *    retention only ever selects stores you named (so `version-set` and
 *    `pipeline-template` stores are protected by omission), while the
 *    reference scan still spans EVERY store.
 * 3. **Metadata before blobs.** Version metadata (plus cascaded observation
 *    deletes) is committed first. Each observation goes with the FIRST
 *    version removed that it names through `source` or `derived_from`: in the
 *    SAME `apply_batch` chunk as that version's `meta_delete`, or BEFORE it on
 *    the sequential path. A crash therefore leaks unreferenced blobs — never
 *    dangling metadata or an observation pointing at removed data, which is
 *    the safe direction. Recovering leaked blobs is the deferred orphan sweep.
 * 4. **Rescan before blob delete.** After the metadata commits, ALL stores
 *    are re-listed (through the same tracker) and only blob keys the rescan
 *    proves unreferenced are deleted under `concurrency` via
 *    `parallel_map`. This closes the "reference added during gc" window
 *    for every writer whose metadata landed before the rescan.
 *
 * Residual race (documented, self-healing): a deduplicating `put` whose
 * `find_by_hash` found a version gc is deleting, and whose `metadata.put`
 * lands after gc's rescan but before the blob delete, ends up pointing at a
 * deleted blob. The window is one metadata round trip per deduplicating
 * put. `corpus.put`'s dedup self-heal (`data.exists` on the dedup hit,
 * re-uploading missing bytes) makes the next put of the same content repair
 * it — pause writers to the selected stores, or accept the window.
 *
 * Retention (`AD-11`): per selected store, versions are grouped by entity
 * (`entity-group.ts` — one `entity_key`, or the store's single unkeyed
 * group; keyed and unkeyed never mix). The first `keep_latest` versions per
 * group in the backend's NEWEST-FIRST listing order survive, as does every
 * version with `created_at >= keep_newer_than`; keep rules union. On top of
 * retention, a version survives when: it lives in a store NOT named in
 * `opts.stores`; an observation references it (`protect` policy: `source`
 * AND `derived_from` pointers; `cascade` policy: `derived_from` only —
 * provenance is never silently cut); `opts.protect(meta)` returns `true`
 * (the hook is consulted only for deletion candidates; a throw or rejection
 * aborts with `storage_error`, `operation: "gc.protect"`, nothing deleted);
 * or it is named in `parents` of ANY surviving version on the backend,
 * transitively to a fixpoint.
 *
 * Under `cascade`, deleting an observation releases its `derived_from`
 * protection, so the plan repeats until nothing more is released: one run
 * reaches the state repeated runs would. Observations that name each other in
 * a cycle are kept, as are observations whose `source` was not scanned.
 *
 * Batching: `batch` defaults to `true` when the backend has `apply_batch`;
 * metadata deletes then commit in chunks of `batch_size` (default 1000 —
 * `meta_delete` binds two parameters, far under D1 limits, and the file
 * backend rewrites `_meta.json` once per chunk). On a LAYERED backend,
 * batched deletes reach only the bottom write layer (cache layers are never
 * updated by any delete path); pass `batch: false` to fan `metadata.delete`
 * out per version. Without `apply_batch` (the remote backend) deletes are
 * sequential and the run is re-runnable.
 *
 * `dry_run` stops after planning: no metadata, observation, or blob call is
 * made, and neither `store_committed` nor `blobs_deleted` events fire.
 * Version counts are exact; blob counts are plan-time — an upper bound on
 * what a real run frees, because the real run rechecks references after the
 * metadata deletes and keeps a blob a survivor still references.
 *
 * Workers: large gc runs hit subrequest limits — run gc from a laptop via
 * `@f0rbit/corpus/remote`, or chunk `opts.stores` across scheduled jobs.
 *
 * Workers-safe: this module imports only `./types.js`, `./result.js`,
 * `./concurrency.js`, `./listing.js`, `./entity-group.js`, and
 * `./backend/errors.js` (plus type-only imports that erase at runtime) — no
 * Node built-ins, no backend implementations.
 *
 * @example
 * ```ts
 * const { on_event, tracker } = with_error_tracking()
 * const backend = create_cloudflare_backend({ d1, r2, on_event })
 *
 * const result = await gc(backend, {
 *   stores: ["hansard"],
 *   tracker,
 *   keep_latest: 3,
 *   keep_newer_than: new Date(Date.now() - 7 * 24 * 3600 * 1000),
 *   on_progress: (e) => {
 *     if (e.type === "store_committed") console.log(`committed ${e.store_id}`)
 *   },
 * })
 *
 * if (result.ok) {
 *   console.log(`freed ${result.value.bytes_freed} bytes`)
 * }
 * ```
 */

import type { Backend, BatchOp, CorpusError, Result, SnapshotMeta } from "./types.js";
import { err, ok } from "./types.js";
import { parallel_map } from "./concurrency.js";
import { try_catch_async } from "./result.js";
import { collect_listing, type ErrorTracker } from "./listing.js";
import { entity_group } from "./entity-group.js";
import { storage_error } from "./backend/errors.js";
import type { Observation } from "./observations/types.js";

/**
 * Observation handling for gc. `"protect"` (default) keeps any version an
 * observation's `source` OR `derived_from` points at. `"cascade"` also
 * deletes observation rows whose `source` is a deleted version and adds
 * `observations_deleted` to the summary. The `derived_from` pointers of
 * surviving observations still protect the named versions; those of deleted
 * observations do not.
 * @category Types
 * @group Gc Types
 */
export type GcObservationPolicy = "protect" | "cascade";

/**
 * Per-store gc statistics. `blobs_deleted` / `bytes_freed` attribute each
 * deleted blob to the FIRST store in `GcOpts.stores` order whose deleted
 * version referenced its `data_key` (a shared key is counted once, there).
 * @category Types
 * @group Gc Types
 */
export type GcStoreStats = {
	versions_deleted: number;
	versions_kept: number;
	blobs_deleted: number;
	bytes_freed: number;
};

/**
 * Result of a `gc()` run. `observations_deleted` is present ONLY when
 * `GcOpts.observations` is `"cascade"`; absent (not `undefined`) otherwise.
 * @category Types
 * @group Gc Types
 */
export type GcSummary = GcStoreStats & {
	stores: string[];
	dry_run: boolean;
	per_store: Record<string, GcStoreStats>;
	/** Observation rows deleted (or, in `dry_run`, planned for deletion). Present ONLY with `observations: "cascade"`. */
	observations_deleted?: number;
};

/**
 * Progress events emitted during `gc()` via `GcOpts.on_progress`. This is
 * the ONLY channel for observing progress — library code carries a full
 * no-console ban. `store_committed` and `blobs_deleted` never fire in
 * `dry_run`.
 * @category Types
 * @group Gc Types
 */
export type GcProgressEvent =
	| { type: "store_planned"; store_id: string; versions_deleted: number; versions_kept: number }
	| { type: "store_committed"; store_id: string; versions_deleted: number }
	| { type: "blobs_deleted"; blobs_deleted: number; bytes_freed: number };

/**
 * Options for `gc()`.
 *
 * @category Types
 * @group Gc Types
 */
export type GcOpts = {
	/** Store ids whose version metadata may be deleted. Non-empty; duplicates are collapsed keeping order. */
	stores: readonly [string, ...string[]];
	/**
	 * Error tracker from `with_error_tracking()` wired into the backend's
	 * `on_event` (see the module doc). REQUIRED: a silently-truncated listing
	 * under-counts references, and under-counting deletes live blobs.
	 */
	tracker: ErrorTracker;
	/** Newest versions to keep per entity group. Integer >= 1. Default 1. */
	keep_latest?: number;
	/** Additionally keep every version with `created_at >= keep_newer_than`. */
	keep_newer_than?: Date;
	/** Extra keep hook, consulted only for deletion candidates. `true` keeps the version. */
	protect?: (meta: SnapshotMeta) => boolean | Promise<boolean>;
	/** Observation policy. Default `"protect"`. */
	observations?: GcObservationPolicy;
	/** Plan only — no metadata, observation, or data call is made. Default false. */
	dry_run?: boolean;
	/** Use `apply_batch` when the backend has it. Default true. */
	batch?: boolean;
	/** Versions per `apply_batch` chunk. Integer >= 1. Default 1000. */
	batch_size?: number;
	/** Concurrent blob deletes. Integer >= 1. Default 4. */
	concurrency?: number;
	on_progress?: (e: GcProgressEvent) => void;
};

type VersionKey = string;

const version_id = (store_id: string, version: string): VersionKey => JSON.stringify([store_id, version]);

const invalid_config = (message: string): CorpusError => ({ kind: "invalid_config", message });

const noop_progress = (_event: GcProgressEvent): void => {};

/** Everything `scan` collects: every store's newest-first listing, plus every observation row. */
type Scan = {
	/** Every store id the backend enumerates (not just the selected ones). */
	store_ids: string[];
	/** Newest-first listing per store, exactly as `metadata.list` yields it. */
	metas_by_store: Map<string, SnapshotMeta[]>;
	/** Every scanned snapshot by `${store_id}/${version}` identity. */
	by_id: Map<VersionKey, SnapshotMeta>;
	/** Every observation row on the backend; empty when it has no observations client. */
	observations: Observation[];
};

/**
 * The deletion plan: what gets deleted per selected store, which
 * observation rows cascade away, and which data keys become delete
 * candidates (with first-store attribution for `per_store` stats).
 */
type Plan = {
	deleted_by_store: Map<string, SnapshotMeta[]>;
	kept_by_store: Map<string, number>;
	obs_delete_ids: string[];
	obs_delete_by_version: Map<VersionKey, string[]>;
	/** data_key → { bytes: summed size of the FIRST deleted version seen, store: attributed store }. */
	blob_plan: Map<string, { bytes: number; store: string }>;
};

type ValidatedOpts = {
	stores: string[];
	keep_latest: number;
	keep_newer_than?: Date;
	protect?: (meta: SnapshotMeta) => boolean | Promise<boolean>;
	observations: GcObservationPolicy;
	dry_run: boolean;
	batch: boolean;
	batch_size: number;
	concurrency: number;
};

/**
 * Validates numeric/boolean opts and collapses duplicate store ids (order
 * kept). Runs before any I/O: a bad option can never reach a listing.
 */
function validate_opts(opts: GcOpts): Result<ValidatedOpts, CorpusError> {
	const stores = [...new Set(opts.stores)];
	if (stores.length === 0) {
		return err(invalid_config("gc(): stores must be a non-empty list of store ids"));
	}
	const keep_latest = opts.keep_latest ?? 1;
	if (!Number.isInteger(keep_latest) || keep_latest < 1) {
		return err(invalid_config(`gc(): keep_latest must be an integer >= 1 (got ${String(keep_latest)})`));
	}
	const batch_size = opts.batch_size ?? 1000;
	if (!Number.isInteger(batch_size) || batch_size < 1) {
		return err(invalid_config(`gc(): batch_size must be an integer >= 1 (got ${String(batch_size)})`));
	}
	const concurrency = opts.concurrency ?? 4;
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		return err(invalid_config(`gc(): concurrency must be an integer >= 1 (got ${String(concurrency)})`));
	}
	return ok({
		stores,
		keep_latest,
		...(opts.keep_newer_than !== undefined && { keep_newer_than: opts.keep_newer_than }),
		...(opts.protect !== undefined && { protect: opts.protect }),
		observations: opts.observations ?? "protect",
		dry_run: opts.dry_run ?? false,
		batch: opts.batch ?? true,
		batch_size,
		concurrency,
	});
}

/**
 * Lists every store's newest-first snapshots through the tracker (a tracked
 * error — including a missing `list_stores`, which makes the global
 * reference scan impossible — aborts before anything is deleted). Used by
 * both the initial scan and the post-commit rescan.
 */
async function list_all_metas(
	backend: Backend,
	tracker: ErrorTracker,
): Promise<Result<Map<string, SnapshotMeta[]>, CorpusError>> {
	const list_stores = backend.metadata.list_stores;
	if (list_stores === undefined) {
		return err(
			invalid_config(
				"gc(): backend has no metadata.list_stores() — a global reference scan is impossible without store enumeration",
			),
		);
	}
	const store_ids = await collect_listing(tracker, list_stores());
	if (!store_ids.ok) return err(store_ids.error);

	const metas_by_store = new Map<string, SnapshotMeta[]>();
	for (const store_id of store_ids.value) {
		const metas = await collect_listing(tracker, backend.metadata.list(store_id));
		if (!metas.ok) return err(metas.error);
		metas_by_store.set(store_id, metas.value);
	}
	return ok(metas_by_store);
}

/** `scan` — full reference state: every store's listing plus every observation row. */
async function scan(backend: Backend, tracker: ErrorTracker): Promise<Result<Scan, CorpusError>> {
	const metas_by_store = await list_all_metas(backend, tracker);
	if (!metas_by_store.ok) return err(metas_by_store.error);

	const by_id = new Map<VersionKey, SnapshotMeta>();
	for (const metas of metas_by_store.value.values()) {
		for (const meta of metas) by_id.set(version_id(meta.store_id, meta.version), meta);
	}

	let observations: Observation[] = [];
	const observations_client = backend.observations;
	if (observations_client !== undefined) {
		const rows = await collect_listing(tracker, observations_client.query());
		if (!rows.ok) return err(rows.error);
		observations = rows.value;
	}

	return ok({
		store_ids: [...metas_by_store.value.keys()],
		metas_by_store: metas_by_store.value,
		by_id,
		observations,
	});
}

const pointer_id = (pointer: { store_id: string; version: string }): VersionKey =>
	version_id(pointer.store_id, pointer.version);

/** The scanned versions in `roots`, closed transitively over `parents` (a parent named by any survivor survives). */
function close_over_parents(scan_state: Scan, roots: readonly VersionKey[]): Set<VersionKey> {
	const survivors = new Set(roots.filter((id) => scan_state.by_id.has(id)));
	const queue = [...survivors];
	while (queue.length > 0) {
		const id = queue.pop();
		if (id === undefined) break;
		const meta = scan_state.by_id.get(id);
		if (meta === undefined) continue;
		for (const parent of meta.parents) {
			const pid = version_id(parent.store_id, parent.version);
			if (scan_state.by_id.has(pid) && !survivors.has(pid)) {
				survivors.add(pid);
				queue.push(pid);
			}
		}
	}
	return survivors;
}

/**
 * The observations found deletable by reference counting, in one linear pass:
 * a version with no root, `parents` or `derived_from` reference is removed,
 * which releases its parents and the `derived_from` of the observations
 * sourced from it. Cycles keep their counts. This is a lower bound (an
 * unrooted `parents` cycle is left to `resolve_survivors`) that stops a long
 * chain costing one full pass per link.
 */
function release_unreferenced(scan_state: Scan, roots: readonly VersionKey[]): Observation[] {
	const references = new Map<VersionKey, number>();
	const count = (id: VersionKey): void => {
		references.set(id, (references.get(id) ?? 0) + 1);
	};
	roots.forEach(count);
	for (const meta of scan_state.by_id.values()) meta.parents.map(pointer_id).forEach(count);

	const by_source = new Map<VersionKey, Observation[]>();
	for (const obs of scan_state.observations) {
		(obs.derived_from ?? []).map(pointer_id).forEach(count);
		const sid = pointer_id(obs.source);
		const sourced = by_source.get(sid) ?? [];
		sourced.push(obs);
		by_source.set(sid, sourced);
	}

	const released: Observation[] = [];
	const queue = [...scan_state.by_id.keys()].filter((id) => !references.has(id));
	// The queue grows while it is iterated.
	for (const id of queue) {
		const sourced = by_source.get(id) ?? [];
		const pointers = [...(scan_state.by_id.get(id)?.parents ?? []), ...sourced.flatMap((o) => o.derived_from ?? [])];
		for (const obs of sourced) released.push(obs);
		for (const target of pointers.map(pointer_id)) {
			const left = (references.get(target) ?? 0) - 1;
			references.set(target, left);
			if (left === 0 && scan_state.by_id.has(target)) queue.push(target);
		}
	}
	return released;
}

/**
 * Survivors, plus the observations a `"cascade"` run deletes. Deleting an
 * observation releases its `derived_from` protection, which can doom further
 * sources, so recompute until no new observation is doomed. This must only
 * ever remove protection that is proven dead: building survivors up from the
 * retained versions instead would delete `derived_from` cycles between
 * observations, which repeated runs keep.
 */
function resolve_survivors(
	scan_state: Scan,
	selected: ReadonlySet<string>,
	roots: readonly VersionKey[],
	policy: GcObservationPolicy,
): { survivors: Set<VersionKey>; cascaded: Observation[] } {
	const is_doomed = (survivors: ReadonlySet<VersionKey>, obs: Observation): boolean => {
		const sid = pointer_id(obs.source);
		const source = scan_state.by_id.get(sid);
		return source !== undefined && selected.has(source.store_id) && !survivors.has(sid);
	};

	let cascaded = policy === "cascade" ? release_unreferenced(scan_state, roots) : [];
	for (;;) {
		const dropped = new Set(cascaded);
		const protecting = scan_state.observations
			.filter((obs) => !dropped.has(obs))
			.flatMap((obs) => (policy === "protect" ? [obs.source, ...(obs.derived_from ?? [])] : (obs.derived_from ?? [])));
		const survivors = close_over_parents(scan_state, [...roots, ...protecting.map(pointer_id)]);
		const doomed = policy === "cascade" ? scan_state.observations.filter((obs) => is_doomed(survivors, obs)) : [];
		if (doomed.length === dropped.size) return { survivors, cascaded: doomed };
		cascaded = doomed;
	}
}

/**
 * Keys each cascaded observation by the FIRST version, in commit order, that
 * it points at through `source` or `derived_from`, so it is gone before (or
 * atomically with) anything it names.
 */
function group_by_first_removal(
	cascaded: readonly Observation[],
	removals: readonly SnapshotMeta[],
): Map<VersionKey, string[]> {
	const order = removals.map((meta) => version_id(meta.store_id, meta.version));
	const position = new Map(order.map((id, index) => [id, index]));
	const grouped = new Map<VersionKey, string[]>();
	for (const obs of cascaded) {
		const first = [obs.source, ...(obs.derived_from ?? [])].reduce(
			(min, pointer) => Math.min(min, position.get(pointer_id(pointer)) ?? min),
			order.length,
		);
		const key = order[first];
		if (key === undefined) continue;
		const ids = grouped.get(key) ?? [];
		ids.push(obs.id);
		grouped.set(key, ids);
	}
	return grouped;
}

/**
 * `plan` — pure over the scan (the only async input is the `protect` hook,
 * consulted per deletion candidate). Retention → hook → observation
 * protection → non-selected stores → parents fixpoint, repeated while
 * cascading releases more; whatever remains in a selected store is deleted,
 * and its `data_key`s become blob candidates.
 */
async function plan_gc(
	scan_state: Scan,
	opts: {
		stores: string[];
		keep_latest: number;
		keep_newer_than?: Date;
		protect?: (meta: SnapshotMeta) => boolean | Promise<boolean>;
		observations: GcObservationPolicy;
	},
): Promise<Result<Plan, CorpusError>> {
	const selected = new Set(opts.stores);

	// Retention: first keep_latest per entity group in newest-first listing
	// order (position counts every group member), plus keep_newer_than.
	const retention_kept = new Set<VersionKey>();
	for (const store_id of opts.stores) {
		const seen = new Map<string, number>();
		for (const meta of scan_state.metas_by_store.get(store_id) ?? []) {
			const group = entity_group(meta);
			const position = seen.get(group) ?? 0;
			seen.set(group, position + 1);
			const newer = opts.keep_newer_than !== undefined && meta.created_at >= opts.keep_newer_than;
			if (position < opts.keep_latest || newer) retention_kept.add(version_id(store_id, meta.version));
		}
	}

	// The protect hook: consulted only for deletion candidates (retention-kept
	// versions never reach it). A throw or rejection aborts everything.
	const hook_kept = new Set<VersionKey>();
	const protect = opts.protect;
	if (protect !== undefined) {
		for (const store_id of opts.stores) {
			for (const meta of scan_state.metas_by_store.get(store_id) ?? []) {
				const id = version_id(store_id, meta.version);
				if (retention_kept.has(id) || hook_kept.has(id)) continue;
				const verdict = await try_catch_async(() => Promise.resolve(protect(meta)), storage_error("gc.protect"));
				if (!verdict.ok) return err(verdict.error);
				if (verdict.value) hook_kept.add(id);
			}
		}
	}

	// Roots: retention and hook keeps, plus EVERY version of every non-selected
	// store. Observation pointers and `parents` extend them.
	const roots = [...retention_kept, ...hook_kept];
	for (const [id, meta] of scan_state.by_id) {
		if (!selected.has(meta.store_id)) roots.push(id);
	}
	const { survivors, cascaded } = resolve_survivors(scan_state, selected, roots, opts.observations);

	const deleted_by_store = new Map<string, SnapshotMeta[]>();
	const kept_by_store = new Map<string, number>();
	for (const store_id of opts.stores) {
		const metas = scan_state.metas_by_store.get(store_id) ?? [];
		const deleted = metas.filter((meta) => !survivors.has(version_id(store_id, meta.version)));
		deleted_by_store.set(store_id, deleted);
		kept_by_store.set(store_id, metas.length - deleted.length);
	}

	const obs_delete_ids = cascaded.map((obs) => obs.id);
	const obs_delete_by_version = group_by_first_removal(
		cascaded,
		opts.stores.flatMap((store_id) => deleted_by_store.get(store_id) ?? []),
	);

	// Blob candidates: data keys of deleted versions, attributed to the FIRST
	// selected store (in opts.stores order) whose deleted version referenced
	// the key; bytes are counted once per distinct key.
	const blob_plan = new Map<string, { bytes: number; store: string }>();
	for (const store_id of opts.stores) {
		for (const meta of deleted_by_store.get(store_id) ?? []) {
			if (!blob_plan.has(meta.data_key)) {
				blob_plan.set(meta.data_key, { bytes: meta.size_bytes, store: store_id });
			}
		}
	}

	return ok({ deleted_by_store, kept_by_store, obs_delete_ids, obs_delete_by_version, blob_plan });
}

/**
 * Deletes one version's metadata, with `observations: "cascade"` semantics:
 * the observation rows grouped under it go FIRST (a crash between the two then
 * leaves an observation pointing at a still-live version — safe — never the
 * reverse).
 */
async function remove_version(
	backend: Backend,
	store_id: string,
	version: string,
	observation_ids: string[] | undefined,
): Promise<Result<void, CorpusError>> {
	const observations_client = backend.observations;
	if (observation_ids !== undefined && observations_client !== undefined) {
		for (const id of observation_ids) {
			const removed_obs = await observations_client.delete(id);
			if (!removed_obs.ok) return err(removed_obs.error);
		}
	}
	return backend.metadata.delete(store_id, version);
}

/**
 * The `BatchOp` list for one metadata chunk: each version's `meta_delete`
 * followed by the `observation_delete` ops grouped under it, so they commit
 * in the same `apply_batch` chunk.
 */
function chunk_ops(plan: Plan, store_id: string, chunk: readonly SnapshotMeta[]): BatchOp[] {
	const ops: BatchOp[] = [];
	for (const meta of chunk) {
		ops.push({ type: "meta_delete", store_id, version: meta.version });
		const obs_ids = plan.obs_delete_by_version.get(version_id(store_id, meta.version));
		if (obs_ids !== undefined) {
			for (const id of obs_ids) ops.push({ type: "observation_delete", id });
		}
	}
	return ops;
}

/**
 * `commit_metadata` — the destructive step for version metadata. Batched
 * (backend has `apply_batch` and `batch` is not false): chunks of
 * `batch_size` per store, each chunk carrying a version's `meta_delete` AND
 * the `observation_delete` ops grouped under it (atomic where the backend's
 * `apply_batch` is; the file backend renames observations first).
 * Sequential otherwise, with the observation deleted before its version's
 * metadata. A failure stops BEFORE the rescan — blobs are never touched
 * after a failed metadata commit.
 */
async function commit_metadata(
	backend: Backend,
	plan: Plan,
	opts: ValidatedOpts,
	emit: (event: GcProgressEvent) => void,
): Promise<Result<void, CorpusError>> {
	const apply_batch = opts.batch ? backend.apply_batch : undefined;

	for (const store_id of opts.stores) {
		const deleted = plan.deleted_by_store.get(store_id) ?? [];

		if (apply_batch !== undefined) {
			for (let offset = 0; offset < deleted.length; offset += opts.batch_size) {
				const chunk = deleted.slice(offset, offset + opts.batch_size);
				const commit = await apply_batch(chunk_ops(plan, store_id, chunk));
				if (!commit.ok) return err(commit.error);
			}
		} else {
			for (const meta of deleted) {
				const removed = await remove_version(
					backend,
					store_id,
					meta.version,
					plan.obs_delete_by_version.get(version_id(store_id, meta.version)),
				);
				if (!removed.ok) return err(removed.error);
			}
		}

		emit({ type: "store_committed", store_id, versions_deleted: deleted.length });
	}
	return ok(undefined);
}

/**
 * `rescan_refcounts` — the second full metadata scan (through the tracker):
 * the set of `data_key`s any surviving snapshot anywhere on the backend
 * references. A tracked error aborts here, before the first blob delete.
 */
async function rescan_refcounts(backend: Backend, tracker: ErrorTracker): Promise<Result<Set<string>, CorpusError>> {
	const metas_by_store = await list_all_metas(backend, tracker);
	if (!metas_by_store.ok) return err(metas_by_store.error);

	const referenced = new Set<string>();
	for (const metas of metas_by_store.value.values()) {
		for (const meta of metas) referenced.add(meta.data_key);
	}
	return ok(referenced);
}

/**
 * `delete_blobs` — deletes only the plan's blob keys the rescan proves
 * unreferenced, bounded by `concurrency`. A `not_found` error is an
 * already-deleted blob (every built-in data delete is idempotent anyway:
 * memory just removes the Map entry, file checks `exists` first, remote-r2
 * ignores 404s explicitly, and R2/S3 deletes of missing objects succeed).
 * Any other failure is returned AFTER the metadata is already gone — a
 * leaked blob, never dangling metadata.
 */
async function delete_blobs(
	backend: Backend,
	plan: Plan,
	referenced: ReadonlySet<string>,
	concurrency: number,
): Promise<Result<Set<string>, CorpusError>> {
	const candidates = [...plan.blob_plan.keys()].filter((key) => !referenced.has(key));

	const deleted_keys = new Set<string>();
	let aborted: CorpusError | undefined;
	await parallel_map(
		candidates,
		async (data_key) => {
			if (aborted !== undefined) return;
			const result = await backend.data.delete(data_key);
			if (result.ok) {
				deleted_keys.add(data_key);
				return;
			}
			if (result.error.kind !== "not_found") aborted = result.error;
		},
		concurrency,
	);
	if (aborted !== undefined) return err(aborted);
	return ok(deleted_keys);
}

/** Builds the `GcSummary`. `deleted_keys` is plan-complete for `dry_run`, rescan-verified otherwise. */
function build_summary(
	plan: Plan,
	stores: string[],
	dry_run: boolean,
	deleted_keys: ReadonlySet<string>,
	observations: GcObservationPolicy,
): GcSummary {
	const per_store_stats = new Map<string, GcStoreStats>();
	for (const store_id of stores) {
		per_store_stats.set(store_id, {
			versions_deleted: plan.deleted_by_store.get(store_id)?.length ?? 0,
			versions_kept: plan.kept_by_store.get(store_id) ?? 0,
			blobs_deleted: 0,
			bytes_freed: 0,
		});
	}

	let blobs_deleted = 0;
	let bytes_freed = 0;
	for (const key of deleted_keys) {
		const info = plan.blob_plan.get(key);
		if (info === undefined) continue;
		blobs_deleted++;
		bytes_freed += info.bytes;
		const stats = per_store_stats.get(info.store);
		if (stats !== undefined) {
			per_store_stats.set(info.store, {
				...stats,
				blobs_deleted: stats.blobs_deleted + 1,
				bytes_freed: stats.bytes_freed + info.bytes,
			});
		}
	}

	const per_store: Record<string, GcStoreStats> = Object.fromEntries(per_store_stats);
	const totals = [...per_store_stats.values()].reduce(
		(acc, stats) => ({
			versions_deleted: acc.versions_deleted + stats.versions_deleted,
			versions_kept: acc.versions_kept + stats.versions_kept,
		}),
		{ versions_deleted: 0, versions_kept: 0 },
	);

	return {
		stores: [...stores],
		versions_deleted: totals.versions_deleted,
		versions_kept: totals.versions_kept,
		blobs_deleted,
		bytes_freed,
		dry_run,
		per_store,
		...(observations === "cascade" && { observations_deleted: plan.obs_delete_ids.length }),
	};
}

/**
 * Garbage-collect version metadata and data blobs on one backend.
 * @category Core
 * @group Gc
 *
 * Deletes the versions of `opts.stores` that retention, protection, and
 * parent linkage do not keep (see the module doc for the full semantics and
 * the crash/race model), then frees each deleted version's blob — but only
 * after a second full scan proves no surviving snapshot references it.
 * Metadata always goes before blobs: a crash leaks unreferenced blobs and
 * never leaves dangling metadata.
 *
 * The backend MUST be built with `with_error_tracking()`'s `on_event` and
 * that same `tracker` passed in `opts.tracker` — every listing gc performs
 * goes through it, and a tracked error (a failed `list_stores`, `list`, or
 * `observations.query`) aborts the run before the next destructive step,
 * because a silently-truncated listing under-counts references.
 *
 * The run is idempotent: re-running `gc()` with the same options deletes
 * nothing further (metadata presence already resolved the first run).
 *
 * @param backend - Backend to collect. Its `list_stores` is required (a global reference scan is impossible without it).
 * @param opts - Explicit `stores`, the required `tracker`, retention (`keep_latest`, `keep_newer_than`), `protect`, observation policy, `dry_run`, batching, concurrency, progress callback
 * @returns A `GcSummary` on success, or the first `CorpusError` encountered — with blob deletes only ever failing AFTER metadata commits (a leak, not a dangle)
 *
 * @example
 * ```ts
 * const { on_event, tracker } = with_error_tracking()
 * const backend = create_file_backend({ base_path: "./data", on_event })
 *
 * const result = await gc(backend, {
 *   stores: ["items"],
 *   tracker,
 *   keep_latest: 2,
 *   dry_run: true,
 * })
 * if (result.ok) console.log(`would free ${result.value.bytes_freed} bytes`)
 * ```
 */
export async function gc(backend: Backend, opts: GcOpts): Promise<Result<GcSummary, CorpusError>> {
	const validated = validate_opts(opts);
	if (!validated.ok) return validated;
	const emit_progress = opts.on_progress ?? noop_progress;

	const scan_state = await scan(backend, opts.tracker);
	if (!scan_state.ok) return err(scan_state.error);

	const planned = await plan_gc(scan_state.value, {
		stores: validated.value.stores,
		keep_latest: validated.value.keep_latest,
		...(validated.value.keep_newer_than !== undefined && { keep_newer_than: validated.value.keep_newer_than }),
		...(validated.value.protect !== undefined && { protect: validated.value.protect }),
		observations: validated.value.observations,
	});
	if (!planned.ok) return err(planned.error);

	for (const store_id of validated.value.stores) {
		emit_progress({
			type: "store_planned",
			store_id,
			versions_deleted: planned.value.deleted_by_store.get(store_id)?.length ?? 0,
			versions_kept: planned.value.kept_by_store.get(store_id) ?? 0,
		});
	}

	if (validated.value.dry_run) {
		return ok(
			build_summary(
				planned.value,
				validated.value.stores,
				true,
				new Set(planned.value.blob_plan.keys()),
				validated.value.observations,
			),
		);
	}

	const committed = await commit_metadata(backend, planned.value, validated.value, emit_progress);
	if (!committed.ok) return err(committed.error);

	const referenced = await rescan_refcounts(backend, opts.tracker);
	if (!referenced.ok) return err(referenced.error);

	const deleted_keys = await delete_blobs(backend, planned.value, referenced.value, validated.value.concurrency);
	if (!deleted_keys.ok) return err(deleted_keys.error);

	let bytes_freed = 0;
	for (const key of deleted_keys.value) {
		bytes_freed += planned.value.blob_plan.get(key)?.bytes ?? 0;
	}
	emit_progress({ type: "blobs_deleted", blobs_deleted: deleted_keys.value.size, bytes_freed });

	return ok(
		build_summary(planned.value, validated.value.stores, false, deleted_keys.value, validated.value.observations),
	);
}
