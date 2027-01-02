/**
 * @module Backends
 * @description File-system storage backend for local persistence.
 */

import type {
	Backend,
	BatchOp,
	CorpusError,
	DataClient,
	LatestOpts,
	MetadataClient,
	Result,
	SnapshotMeta,
	EventHandler,
} from "../types.js";
import type { ObservationRow } from "../observations/index.js";
import { observation_id_collision, observation_id_collision_cause } from "../observations/id.js";
import { create_observations_client, create_observations_storage } from "../observations/index.js";
import { create_emitter, parse_snapshot_meta, raw_snapshot_meta_schema } from "../utils.js";
import { ok, err } from "../types.js";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { create_metadata_client, create_data_client } from "./base.js";
import { storage_error } from "./errors.js";
import { try_catch_async } from "../result.js";
import type { MetadataStorage, DataStorage } from "./base.js";
import { z } from "zod/v4";

/** Prefix used for transaction staging directories (`<base>/.tx-<id>/`). */
const TX_DIR_PREFIX = ".tx-";

function to_error(cause: unknown): Error {
	return cause instanceof Error ? cause : new Error(String(cause));
}

/** Collects store ids from a listing generator (`list_all_stores` already degrades I/O failures to an empty walk). */
async function collect_stores(source: AsyncIterable<string>): Promise<string[]> {
	const ids: string[] = [];
	for await (const id of source) ids.push(id);
	return ids;
}

/**
 * `create_metadata_client` has no error channel for `get`/`put`/`delete`
 * (its storage contract is throw-based), so the file backend surfaces a
 * rejected storage op as a `storage_error` Result naming the operation.
 */
function unwrap_storage_failure<T>(
	call: Promise<Result<T, CorpusError>>,
	operation: string,
): Promise<Result<T, CorpusError>> {
	return call.catch((cause: unknown) => err(storage_error(operation)(cause)));
}

export type FileBackendConfig = {
	base_path: string;
	on_event?: EventHandler;
};

/** Maps a data key to its on-disk file name; `/` → `_` (lossy: distinct keys can alias). */
function sanitise_data_key(data_key: string): string {
	return `${data_key.replace(/\//g, "_")}.bin`;
}

function collision_error(key: string, other: string): Error {
	return new Error(`data keys "${other}" and "${key}" collide on the file backend's "/" -> "_" mapping`);
}

/** Returns the already-claimed DIFFERENT key sharing `key`'s sanitised file name, if any. */
function find_collision(key: string, claimed: ReadonlyMap<string, string>): string | undefined {
	const owner = claimed.get(sanitise_data_key(key));
	return owner !== undefined && owner !== key ? owner : undefined;
}

type Release = () => void;

const meta_lock = (store_id: string): string => `meta:${store_id}`;

/** `stat` fingerprint of a `_meta.json` file used to validate cache entries. */
type MetaStamp = { mtime_ms: number; size: number; ino: number };

type MetaCacheEntry = { stamp: MetaStamp; versions: Map<string, SnapshotMeta> };

function same_stamp(a: MetaStamp, b: MetaStamp): boolean {
	return a.mtime_ms === b.mtime_ms && a.size === b.size && a.ino === b.ino;
}

async function stamp_of(path: string): Promise<MetaStamp | null> {
	const st = await try_catch_async(
		() => stat(path),
		() => null,
	);
	return st.ok ? { mtime_ms: st.value.mtimeMs, size: st.value.size, ino: st.value.ino } : null;
}

/**
 * Defensive SnapshotMeta copy — fresh `parents`/`tags` arrays and `Date`s so
 * the cache and its callers can never observe each other's mutations.
 * Entries stored in the meta cache are frozen (`frozen: true`); values handed
 * to callers are not, matching the previous fresh-parse-per-call behavior.
 */
function copy_meta(meta: SnapshotMeta, frozen: boolean): SnapshotMeta {
	const copy: SnapshotMeta = {
		...meta,
		parents: meta.parents.map((p) => ({ ...p })),
		created_at: new Date(meta.created_at.getTime()),
	};
	if (meta.invoked_at) copy.invoked_at = new Date(meta.invoked_at.getTime());
	if (meta.tags) copy.tags = [...meta.tags];
	return frozen ? Object.freeze(copy) : copy;
}

/**
 * FIFO async mutex keyed by string. `acquire` takes every key in sorted order
 * (deadlock-free for multi-key holders) and returns one release function.
 */
function create_keyed_lock(): (keys: string[]) => Promise<Release> {
	const tails = new Map<string, Promise<void>>();

	async function acquire_one(key: string): Promise<Release> {
		const prev = tails.get(key) ?? Promise.resolve();
		const { promise: held, resolve: open } = Promise.withResolvers<undefined>();
		const tail = prev.then(() => held).then(() => {});
		tails.set(key, tail);
		await prev;
		return () => {
			if (tails.get(key) === tail) tails.delete(key);
			open(undefined);
		};
	}

	return async (keys) => {
		const releases: Release[] = [];
		for (const key of [...new Set(keys)].toSorted()) releases.push(await acquire_one(key));
		return () => {
			for (const release of releases) release();
		};
	};
}

/**
 * Creates a file-system storage backend for local persistence.
 * @category Backends
 * @group Storage Backends
 *
 * Uses Bun's file APIs for efficient I/O. Metadata is stored as JSON files
 * per store, and data is stored as binary files in a shared `_data` directory.
 *
 * Directory structure:
 * ```
 * base_path/
 *   <store_id>/_meta.json     # Metadata for each store
 *   _data/<store_id>_<hash>.bin  # Binary data files
 * ```
 *
 * Concurrency: metadata and observation read-modify-write cycles, and
 * `apply_batch` commits, are serialised by in-process per-store (and
 * observations) locks, so concurrent calls on one backend instance never lose
 * entries. Locking is in-process only — there is NO cross-process file
 * locking; two processes (or two backend instances) on one directory can
 * still race.
 *
 * Per-store metadata (`_meta.json`) is cached in memory, validated on every
 * read against a `stat` stamp (mtimeMs + size + ino). All writes replace the
 * file by rename, so cross-instance/cross-process writes are detected via the
 * changed inode and the entry is re-read. Metadata reads return fresh copies,
 * so mutating a result never corrupts the cache. `_observations.json` is NOT
 * cached (its read-modify-write adapter mutates the arrays it reads).
 *
 * Data keys map to files via `/` → `_`, so distinct keys (`a/b`, `a_b`) can
 * alias. This backend refuses, with a `storage_error`, a `data.put` (or
 * `apply_batch` `data_put`) whose file name was already claimed by a different
 * key. The guard is in-process only: it does not detect collisions with files
 * written by a previous process.
 *
 * @param config - Configuration with `base_path` (root directory) and optional `on_event` handler
 * @returns A Backend instance using file-system storage
 *
 * @example
 * ```ts
 * const backend = create_file_backend({
 *   base_path: './data/corpus',
 *   on_event: (e) => console.log(e.type)
 * })
 *
 * const corpus = create_corpus()
 *   .with_backend(backend)
 *   .with_store(define_store('documents', json_codec(DocSchema)))
 *   .build()
 * ```
 */
export function create_file_backend(config: FileBackendConfig): Backend {
	const { base_path, on_event } = config;
	const emit = create_emitter(on_event);

	/**
	 * Per-store parsed `_meta.json` cache (issue #67: every metadata op used
	 * to re-read + Zod-parse the whole file, making loops over N versions
	 * O(N²)). Each read validates the entry against a fresh `stat` stamp
	 * (mtimeMs + size + ino) of `_meta.json`. All writers — this instance's
	 * `write_store_meta`, `apply_batch`'s commit renames, and other
	 * processes/instances — replace the file via rename, so every write
	 * changes the inode and a matching stamp means the bytes are unchanged.
	 * Residual gap: a same-size IN-PLACE write (only possible from a writer
	 * predating this cache) landing within the same mtime tick, or an inode
	 * number reused for a same-size file within the same mtime tick, would be
	 * mistaken for an unchanged file.
	 *
	 * Cached maps are private to this closure: read paths thaw entries into
	 * fresh copies (mirroring the old fresh-parse-per-call behavior, so
	 * callers can mutate results freely), and write paths copy the map before
	 * mutating. Entries are frozen so accidental aliasing cannot corrupt the
	 * cache. The cache is per-instance; cross-instance/cross-process
	 * visibility comes entirely from the stat validation.
	 */
	const meta_cache = new Map<string, MetaCacheEntry>();

	function meta_path(store_id: string): string {
		return join(base_path, store_id, "_meta.json");
	}

	const acquire = create_keyed_lock();
	const OBS_LOCK = "obs";

	async function locked<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
		const release = await acquire(keys);
		return fn().finally(release);
	}

	const claimed_names = new Map<string, string>();

	function data_path(data_key: string): string {
		return join(base_path, "_data", sanitise_data_key(data_key));
	}

	/**
	 * Returns the store's parsed metadata map, or an error when the on-disk
	 * `_meta.json` is unreadable or fails its schema parse. A MISSING file
	 * (ENOENT) is an empty store, as always; ANY other read/parse failure is
	 * an error — never silently empty, so callers cannot mistake corruption
	 * for "no versions" and rewrite the file from scratch.
	 *
	 * On a stamp hit this is the CACHED map — treat it as read-only and copy
	 * (`new Map(...)`) before mutating; readers must thaw individual entries
	 * with `copy_meta`. A failed read is never cached, so a repaired file is
	 * picked up on the next call.
	 */
	async function read_store_meta(store_id: string): Promise<Result<Map<string, SnapshotMeta>, Error>> {
		const path = meta_path(store_id);
		const stamp = await stamp_of(path);
		const cached = meta_cache.get(store_id);
		if (cached && stamp && same_stamp(stamp, cached.stamp)) return ok(cached.versions);

		const file = Bun.file(path);
		const parsed = await try_catch_async(
			async () => {
				if (!(await file.exists())) return new Map<string, SnapshotMeta>();
				const content = await file.text();
				const entries = z.array(z.tuple([z.string(), raw_snapshot_meta_schema])).parse(JSON.parse(content));
				return new Map(entries.map(([key, raw]) => [key, Object.freeze(parse_snapshot_meta(raw))]));
			},
			(cause) => unreadable_file_error("store metadata", path, cause),
		);
		// A failed read is never cached; a missing file just drops any stale entry.
		if (!parsed.ok || !stamp) {
			meta_cache.delete(store_id);
			return parsed.ok ? ok(parsed.value) : parsed;
		}
		meta_cache.set(store_id, { stamp, versions: parsed.value });
		return ok(parsed.value);
	}

	/** Unwraps `read_store_meta` for the throw-channel `MetadataStorage` ops. */
	async function read_store_meta_or_throw(store_id: string): Promise<Map<string, SnapshotMeta>> {
		const store_meta = await read_store_meta(store_id);
		if (!store_meta.ok) return Promise.reject(store_meta.error);
		return store_meta.value;
	}

	function unreadable_file_error(what: string, path: string, cause: unknown): Error {
		return new Error(`cannot read ${what}: ${path}: ${to_error(cause).message}`, { cause: to_error(cause) });
	}

	async function write_store_meta(store_id: string, meta_map: Map<string, SnapshotMeta>): Promise<void> {
		const path = meta_path(store_id);
		await mkdir(dirname(path), { recursive: true });
		const tmp = `${path}.${crypto.randomUUID()}.tmp`;
		await Bun.write(tmp, JSON.stringify(Array.from(meta_map.entries())));
		// Stamp the staged file BEFORE the rename so the stamp describes the
		// exact inode about to live at `path`; a rename by another writer
		// afterwards changes the inode and the cache re-reads on mismatch.
		const stamp = await stamp_of(tmp);
		await rename(tmp, path);
		if (stamp) meta_cache.set(store_id, { stamp, versions: meta_map });
		else meta_cache.delete(store_id);
	}

	async function* list_all_stores(): AsyncIterable<string> {
		const entries = await try_catch_async(
			() => readdir(base_path, { withFileTypes: true }),
			() => null,
		);
		if (!entries.ok) return;
		for (const entry of entries.value) {
			// Skip `_*` (internal: `_data`, `_observations.json`) and `.*`
			// (transaction staging dirs `.tx-<id>/`).
			if (entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith(".")) {
				yield entry.name;
			}
		}
	}

	const metadata_storage: MetadataStorage = {
		async get(store_id, version) {
			const store_meta = await read_store_meta_or_throw(store_id);
			const meta = store_meta.get(version);
			return meta ? copy_meta(meta, false) : null;
		},

		put: (meta) =>
			locked([meta_lock(meta.store_id)], async () => {
				const store_meta = new Map(await read_store_meta_or_throw(meta.store_id));
				store_meta.set(meta.version, copy_meta(meta, true));
				await write_store_meta(meta.store_id, store_meta);
			}),

		delete: (store_id, version) =>
			locked([meta_lock(store_id)], async () => {
				const store_meta = new Map(await read_store_meta_or_throw(store_id));
				store_meta.delete(version);
				await write_store_meta(store_id, store_meta);
			}),

		async *list(store_id) {
			const ids = store_id ? [store_id] : await collect_stores(list_all_stores());
			for (const sid of ids) {
				const store_meta = await read_store_meta(sid);
				// Same contract as the drizzle layer: a listing failure is an
				// `error` event and the iterable ends — the signature has no
				// error channel.
				if (!store_meta.ok) {
					emit({ type: "error", error: storage_error("metadata.list")(store_meta.error) });
					return;
				}
				for (const meta of store_meta.value.values()) {
					yield copy_meta(meta, false);
				}
			}
		},

		async find_by_hash(store_id, content_hash) {
			const store_meta = await read_store_meta(store_id);
			// No Result channel on this signature — surface the failure as an
			// error event and report no match (callers that write anyway hit
			// the honest `metadata.put` error; nothing is silently deleted).
			if (!store_meta.ok) {
				emit({ type: "error", error: storage_error("metadata.find_by_hash")(store_meta.error) });
				return null;
			}
			for (const meta of store_meta.value.values()) {
				if (meta.content_hash === content_hash) {
					return copy_meta(meta, false);
				}
			}
			return null;
		},
	};

	const data_storage: DataStorage = {
		async get(data_key) {
			const path = data_path(data_key);
			const file = Bun.file(path);
			if (!(await file.exists())) return null;
			return {
				bytes: async () => new Uint8Array(await file.arrayBuffer()),
				stream: () => file.stream(),
			};
		},

		async put(data_key, data) {
			const path = data_path(data_key);
			await mkdir(dirname(path), { recursive: true });
			await Bun.write(path, data);
		},

		async delete(data_key) {
			const path = data_path(data_key);
			const file = Bun.file(path);
			if (await file.exists()) {
				await file.delete();
			}
		},

		async exists(data_key) {
			const path = data_path(data_key);
			const file = Bun.file(path);
			return file.exists();
		},
	};

	/**
	 * `get_latest` reads the store map directly (instead of iterating
	 * `metadata_storage.list`, whose corrupt-store contract is error-event +
	 * end, which would degrade to a misleading `not_found`) and mirrors the
	 * base implementation's entity filter and `>=` insertion-order tie-break.
	 */
	const base_metadata = create_metadata_client(metadata_storage, emit);

	async function get_latest_from_store(
		store_id: string,
		opts?: LatestOpts,
	): Promise<Result<SnapshotMeta, CorpusError>> {
		const store_meta = await read_store_meta_or_throw(store_id);
		let latest: SnapshotMeta | null = null;
		for (const meta of store_meta.values()) {
			if (opts?.entity_key !== undefined && meta.entity_key !== opts.entity_key) continue;
			// >= : on equal created_at the later-inserted snapshot wins (Map preserves insertion order)
			if (!latest || meta.created_at >= latest.created_at) {
				latest = meta;
			}
		}
		if (!latest) {
			return err({ kind: "not_found", store_id, version: "latest" });
		}
		return ok(copy_meta(latest, false));
	}

	const metadata: MetadataClient = {
		...create_metadata_client(metadata_storage, emit),
		get: (store_id, version) => unwrap_storage_failure(base_metadata.get(store_id, version), "metadata.get"),
		put: (meta) => unwrap_storage_failure(base_metadata.put(meta), "metadata.put"),
		delete: (store_id, version) => unwrap_storage_failure(base_metadata.delete(store_id, version), "metadata.delete"),
		get_latest: (store_id, opts) =>
			unwrap_storage_failure(get_latest_from_store(store_id, opts), "metadata.get_latest"),
		async *list_stores() {
			const ids: string[] = [];
			for await (const store_id of list_all_stores()) {
				const store_meta = await read_store_meta(store_id);
				// Same contract as the drizzle layer: emit an `error` event and end.
				if (!store_meta.ok) {
					emit({ type: "error", error: storage_error("metadata.list_stores")(store_meta.error) });
					return;
				}
				if (store_meta.value.size > 0) ids.push(store_id);
			}
			for (const id of ids.toSorted()) {
				yield id;
			}
		},
	};
	const base_data = create_data_client(data_storage, emit);
	const data: DataClient = {
		...base_data,
		async put(data_key, input) {
			const owner = find_collision(data_key, claimed_names);
			if (owner !== undefined) {
				return err({ kind: "storage_error", cause: collision_error(data_key, owner), operation: "data.put" });
			}
			// Claim before the write so concurrent aliasing puts can't both pass the check;
			// release on failure so a failed write doesn't poison the name.
			const name = sanitise_data_key(data_key);
			const newly_claimed = !claimed_names.has(name);
			claimed_names.set(name, data_key);
			const result = await base_data.put(data_key, input);
			if (!result.ok && newly_claimed) claimed_names.delete(name);
			return result;
		},
	};

	const file_path = join(base_path, "_observations.json");

	/**
	 * A MISSING `_observations.json` is an empty row set, as always; ANY other
	 * read/parse failure is an error — the observation adapter surface has no
	 * Result channel, so the failure propagates and is mapped by the
	 * observations client (`storage_error`, never silently empty). This keeps
	 * `add_one`/`remove_one`/`apply_batch` from overwriting a corrupt file
	 * from an empty row set.
	 */
	async function read_observations(): Promise<ObservationRow[]> {
		const parsed = await try_catch_async(
			async () => {
				const file = Bun.file(file_path);
				if (!(await file.exists())) return null;
				return (await file.json()) as ObservationRow[];
			},
			(cause) => unreadable_file_error("observations", file_path, cause),
		);
		if (!parsed.ok) return Promise.reject(parsed.error);
		return parsed.value ?? [];
	}

	async function write_observations(rows: ObservationRow[]): Promise<void> {
		await Bun.write(file_path, JSON.stringify(rows, null, 2));
	}

	const storage = create_observations_storage({
		get_all: read_observations,
		set_all: (rows) => locked([OBS_LOCK], () => write_observations(rows)),
		get_one: async (id) => {
			const rows = await read_observations();
			return rows.find((r) => r.id === id) ?? null;
		},
		add_one: (row) =>
			locked([OBS_LOCK], async () => {
				const rows = await read_observations();
				if (rows.some((r) => r.id === row.id)) return err(observation_id_collision(row.id));
				rows.push(row);
				await write_observations(rows);
				return ok(undefined);
			}),
		remove_one: (id) =>
			locked([OBS_LOCK], async () => {
				const rows = await read_observations();
				const idx = rows.findIndex((r) => r.id === id);
				if (idx === -1) return ok(false);
				rows.splice(idx, 1);
				await write_observations(rows);
				return ok(true);
			}),
	});
	const observations = create_observations_client(storage, metadata, emit);

	/**
	 * Atomically apply a batch of ops via stage-and-rename.
	 *
	 * Staging phase: builds the post-commit state for every affected store's
	 * meta map, every staged data file, and (if any observation op exists) the
	 * post-commit observations array, all under `<base>/.tx-<id>/`. If any
	 * staging step fails, the whole staging dir is removed and the live tree
	 * is untouched — readers see no partial state.
	 *
	 * Commit phase: renames staged files over the live targets. Order is
	 * data → meta → observations so any committed metadata always has its
	 * blob present (matches the existing non-transactional ordering in
	 * `create_store`). Renames are atomic per-file on POSIX/NTFS but the
	 * batch of renames is NOT atomic across files — a crash mid-commit can
	 * leave some renames applied. The staging dir is left in place if a
	 * rename fails so `recover()` can clean it up; `partial_commit` is
	 * returned with the staging path in the cause.
	 *
	 * Best-effort durability — Bun's fs API does not expose `fsync`, so we
	 * rely on kernel-level guarantees only.
	 *
	 * The per-store (and observations) locks for every affected target are
	 * held for the whole call, so a concurrent non-transactional put on an
	 * affected store cannot be clobbered by the commit renames. A `data_put`
	 * whose file name collides with a different, already-claimed data key
	 * aborts the batch before any rename (`transaction_aborted`, staging dir
	 * removed); names are claimed only once staging has succeeded.
	 */
	function apply_batch(ops: BatchOp[]): Promise<Result<void, CorpusError>> {
		const keys = ops.flatMap((op) => {
			switch (op.type) {
				case "meta_put":
					return [meta_lock(op.meta.store_id)];
				case "meta_delete":
					return [meta_lock(op.store_id)];
				case "observation_put":
				case "observation_delete":
					return [OBS_LOCK];
				case "data_put":
					return [];
			}
		});
		const meta_store_ids = [
			...new Set(
				ops.flatMap((op) =>
					op.type === "meta_put" ? [op.meta.store_id] : op.type === "meta_delete" ? [op.store_id] : [],
				),
			),
		];
		return locked(keys, () => apply_batch_locked(ops, meta_store_ids));
	}

	async function apply_batch_locked(ops: BatchOp[], meta_store_ids: string[]): Promise<Result<void, CorpusError>> {
		const tx_id = crypto.randomUUID();
		const tx_dir = join(base_path, `${TX_DIR_PREFIX}${tx_id}`);
		const staged_meta_dir = join(tx_dir, "meta");
		const staged_data_dir = join(tx_dir, "data");
		const staged_obs_path = join(tx_dir, "_observations.json");

		try {
			await mkdir(tx_dir, { recursive: true });

			// Bucket meta ops per store so we read/merge each store's _meta.json
			// only once (one staged write per affected store, not per op).
			const meta_changes = new Map<string, { puts: SnapshotMeta[]; deletes: string[] }>();
			const data_writes: { staged: string; live: string }[] = [];
			const pending_claims = new Map<string, string>();
			let touches_observations = false;
			const obs_puts: ObservationRow[] = [];
			const obs_deletes: string[] = [];

			function meta_bucket(store_id: string): { puts: SnapshotMeta[]; deletes: string[] } {
				let bucket = meta_changes.get(store_id);
				if (!bucket) {
					bucket = { puts: [], deletes: [] };
					meta_changes.set(store_id, bucket);
				}
				return bucket;
			}

			// Pass 1: stage data + collect meta/obs ops.
			for (const op of ops) {
				switch (op.type) {
					case "meta_put":
						meta_bucket(op.meta.store_id).puts.push(op.meta);
						break;
					case "meta_delete":
						meta_bucket(op.store_id).deletes.push(op.version);
						break;
					case "data_put": {
						const owner = find_collision(op.data_key, claimed_names) ?? find_collision(op.data_key, pending_claims);
						if (owner !== undefined) {
							await rm(tx_dir, { recursive: true, force: true });
							return err({
								kind: "transaction_aborted",
								reason: "apply_batch_failed",
								cause: collision_error(op.data_key, owner),
							});
						}
						pending_claims.set(sanitise_data_key(op.data_key), op.data_key);
						const live = data_path(op.data_key);
						const staged = join(staged_data_dir, sanitise_data_key(op.data_key));
						await mkdir(dirname(staged), { recursive: true });
						await Bun.write(staged, op.bytes);
						data_writes.push({ staged, live });
						break;
					}
					case "observation_put":
						touches_observations = true;
						obs_puts.push(op.row);
						break;
					case "observation_delete":
						touches_observations = true;
						obs_deletes.push(op.id);
						break;
				}
			}

			// Pass 2: build merged meta maps per affected store and stage them.
			const meta_writes: { staged: string; live: string }[] = [];
			const merged_by_store = new Map<string, Map<string, SnapshotMeta>>();
			const staged_stamps = new Map<string, MetaStamp | null>();
			for (const [store_id, bucket] of meta_changes) {
				const live = meta_path(store_id);
				const staged = join(staged_meta_dir, `${store_id}.json`);
				const merged = new Map(await read_store_meta_or_throw(store_id));
				for (const meta of bucket.puts) merged.set(meta.version, copy_meta(meta, true));
				for (const version of bucket.deletes) merged.delete(version);
				await mkdir(dirname(staged), { recursive: true });
				await Bun.write(staged, JSON.stringify(Array.from(merged.entries())));
				// Stamp the staged file's inode now (see write_store_meta) so the
				// cache can adopt the merged map once this rename lands.
				staged_stamps.set(store_id, await stamp_of(staged));
				meta_writes.push({ staged, live });
				merged_by_store.set(store_id, merged);
			}

			// Pass 3: build merged observations array if touched, stage it.
			let obs_write: { staged: string; live: string } | null = null;
			if (touches_observations) {
				const merged = await read_observations();
				const delete_set = new Set(obs_deletes);
				const filtered = merged.filter((r) => !delete_set.has(r.id));
				const seen = new Set(filtered.map((r) => r.id));
				const duplicate = obs_puts.find((row) => {
					const dup = seen.has(row.id);
					seen.add(row.id);
					return dup;
				});
				if (duplicate) {
					await rm(tx_dir, { recursive: true, force: true });
					return err({
						kind: "transaction_aborted",
						reason: "apply_batch_failed",
						cause: observation_id_collision_cause(duplicate.id),
					});
				}
				const final = filtered.concat(obs_puts);
				await Bun.write(staged_obs_path, JSON.stringify(final, null, 2));
				obs_write = { staged: staged_obs_path, live: file_path };
			}

			// Commit phase. Data first (idempotent — content-addressed), then
			// meta (the source of truth for visibility), then observations.
			// A batch made ONLY of deletes renames observations before meta, so a
			// partial commit never leaves one pointing at removed meta.
			// Mid-flight failure leaves the staging dir for `recover()`.
			const observation_writes = obs_write ? [obs_write] : [];
			const removals_only = ops.every((op) => op.type === "meta_delete" || op.type === "observation_delete");
			const renames: { staged: string; live: string }[] = removals_only
				? [...observation_writes, ...meta_writes]
				: [...data_writes, ...meta_writes, ...observation_writes];

			pending_claims.forEach((key, name) => claimed_names.set(name, key));

			let committed = 0;
			for (const { staged, live } of renames) {
				try {
					await mkdir(dirname(live), { recursive: true });
					await rename(staged, live);
					committed++;
				} catch (cause) {
					// Don't guess which stores landed — drop their cache entries;
					// the next read re-parses whatever is on disk.
					for (const store_id of meta_store_ids) meta_cache.delete(store_id);
					return err({
						kind: "partial_commit",
						ops_completed: committed,
						ops_failed: renames.length - committed,
						cause:
							cause instanceof Error
								? new Error(`${cause.message} (staging dir: ${tx_dir})`, { cause })
								: new Error(`apply_batch rename failed (staging dir: ${tx_dir})`),
					});
				}
			}

			// All renames succeeded — refresh the affected stores' cache entries
			// with the maps just committed, stamped from their staged inodes.
			for (const [store_id, merged] of merged_by_store) {
				const stamp = staged_stamps.get(store_id);
				if (stamp) meta_cache.set(store_id, { stamp, versions: merged });
				else meta_cache.delete(store_id);
			}

			// Clean up the now-empty staging tree.
			await rm(tx_dir, { recursive: true, force: true });
			return ok(undefined);
		} catch (cause) {
			// Staging-phase failure: nothing was visible to readers, so this
			// is a clean abort. Nuke the staging dir. If the cleanup itself
			// fails, surface it as an error event but return the ORIGINAL
			// transaction error — the cleanup failure must not mask it. The
			// cache is invalidated for the affected stores (a failure after
			// the rename loop, e.g. staging-dir cleanup, must not leave
			// entries that predate the committed renames).
			for (const store_id of meta_store_ids) meta_cache.delete(store_id);
			await rm(tx_dir, { recursive: true, force: true }).catch((cleanup_cause: unknown) => {
				emit({ type: "error", error: storage_error("apply_batch.cleanup")(cleanup_cause) });
			});
			return err({
				kind: "transaction_aborted",
				reason: "apply_batch_failed",
				cause: cause instanceof Error ? cause : new Error(String(cause)),
			});
		}
	}

	return { metadata, data, observations, on_event, apply_batch };
}

/**
 * Clean up stale transaction staging directories left behind by a previous
 * crash mid-commit.
 * @category Backends
 * @group Storage Backends
 *
 * Stage-and-rename `apply_batch` writes everything to `<root>/.tx-<id>/`
 * before issuing renames. If the process dies between renames, the staging
 * dir is left on disk. This helper scans `<root>` for `.tx-*` directories
 * and removes them. We do not attempt to roll forward — leftover staging
 * dirs represent aborted transactions.
 *
 * Call once at startup before the first `create_file_backend()` against a
 * directory that may have been left in a half-state. **Do not** invoke
 * concurrently with another process that's actively writing the same
 * directory — there's no locking, and you may race a live transaction.
 *
 * @param root_dir - The same `base_path` passed to `create_file_backend`
 * @returns `{ recovered, aborted }` — `aborted` is the number of staging
 *          dirs found, `recovered` is the number successfully removed.
 *
 * @example
 * ```ts
 * await recover('./data/corpus')
 * const backend = create_file_backend({ base_path: './data/corpus' })
 * ```
 */
export async function recover(root_dir: string): Promise<Result<{ recovered: number; aborted: number }, CorpusError>> {
	const entries = await try_catch_async(
		() => readdir(root_dir, { withFileTypes: true }),
		(cause): CorpusError => ({ kind: "storage_error", cause: to_error(cause), operation: "recover" }),
	);
	if (!entries.ok) return entries;

	const stale = entries.value.filter((e) => e.isDirectory() && e.name.startsWith(TX_DIR_PREFIX));
	let recovered = 0;
	const failures: Error[] = [];
	for (const entry of stale) {
		const removed = await try_catch_async(
			() => rm(join(root_dir, entry.name), { recursive: true, force: true }),
			to_error,
		);
		if (removed.ok) recovered++;
		else failures.push(removed.error);
	}

	const [first_failure] = failures;
	if (first_failure) {
		return err({
			kind: "storage_error",
			cause: first_failure,
			operation: "recover",
		});
	}

	return ok({ recovered, aborted: stale.length });
}
