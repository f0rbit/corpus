/**
 * Integration safety suite for `gc()` — fault-injection and recording-wrapper
 * tests for the documented crash/race model (plan filter-and-gc phase 2,
 * AD-7..AD-13; supersedes the throwaway tests/integration/gc-sanity.test.ts):
 *
 * 1. a tracked listing failure — even for a NON-selected store — aborts gc
 *    with zero mutations: a silently-truncated listing must never reach a
 *    delete;
 * 2. a reference added AFTER the metadata commit but before the rescan keeps
 *    its blob: the "reference added during gc" window is closed (injected on
 *    both the batched `apply_batch` path and the sequential `metadata.delete`
 *    path);
 * 3. the residual dedup race (a reference landing between the rescan and the
 *    blob delete) dangles the injected version — the documented one-put
 *    window — and `corpus.put`'s dedup self-heal repairs it on the next put
 *    of the same content;
 * 4. a crash in the blob phase returns the error, leaves metadata intact
 *    (never dangling), and the leaked blob persists across a re-run — the
 *    leak is the safe direction and waits for the deferred orphan sweep;
 * 5. `dry_run` performs zero mutating calls (recording wrapper) and its
 *    summary equals the later real run's;
 * 6. on a layered backend with `batch: false`, deleted versions leave every
 *    write layer; the default batched path only reaches the bottom layer
 *    (documented contrast: the merged rescan then still sees the stale cache
 *    versions and frees no blob).
 *
 * All injections are delegating backend wrappers — no mocks, no spies.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { gc } from "../../gc.js";
import { with_error_tracking } from "../../listing.js";
import { create_memory_backend } from "../../backend/memory.js";
import { create_layered_backend } from "../../backend/layered.js";
import { create_corpus, define_store, json_codec } from "../../index.js";
import { storage_error } from "../../backend/errors.js";
import { define_observation_type } from "../../observations/index.js";
import { err, type Backend, type CorpusEvent, type SnapshotMeta } from "../../types.js";

const item_schema = z.object({ id: z.string(), value: z.number() });
type Item = z.infer<typeof item_schema>;
const A: Item = { id: "x", value: 1 };
const B: Item = { id: "x", value: 2 };

const make_meta = (
	overrides: Partial<SnapshotMeta> & Pick<SnapshotMeta, "store_id" | "version" | "data_key">,
): SnapshotMeta => ({
	parents: [],
	created_at: new Date("2024-06-01T00:00:00.000Z"),
	content_hash: `hash-${overrides.version}`,
	content_type: "application/octet-stream",
	size_bytes: 10,
	...overrides,
});

const seed = async (backend: Backend, meta: SnapshotMeta, bytes: Uint8Array = new Uint8Array(4)): Promise<void> => {
	const data_put = await backend.data.put(meta.data_key, bytes);
	if (!data_put.ok) throw new Error(`seed data.put: ${data_put.error.kind}`);
	const meta_put = await backend.metadata.put(meta);
	if (!meta_put.ok) throw new Error(`seed metadata.put: ${meta_put.error.kind}`);
};

const list_versions = async (backend: Backend, store_id: string): Promise<string[]> => {
	const versions: string[] = [];
	for await (const meta of backend.metadata.list(store_id)) versions.push(meta.version);
	return versions;
};

const collect_metas = async (backend: Backend, store_id: string): Promise<SnapshotMeta[]> => {
	const metas: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) metas.push(meta);
	return metas;
};

const at = (hour: number): Date => new Date(Date.UTC(2024, 0, 1, hour));

/** An empty listing that reports a storage failure through the tracker's error channel, like a truncated backend listing. */
const ends_with_error = (on_event: (event: CorpusEvent) => void, operation: string): AsyncIterable<never> => ({
	[Symbol.asyncIterator]: () => ({
		next: () => {
			on_event({ type: "error", error: storage_error(operation)(new Error("truncated listing")) });
			return Promise.resolve({ done: true, value: undefined });
		},
	}),
});

type Recorder = { calls: string[] };

/** Delegating wrapper recording every mutating call gc() could make. */
const recording = (backend: Backend, rec: Recorder): Backend => {
	const observations = backend.observations;
	return {
		...backend,
		metadata: {
			...backend.metadata,
			put: async (meta) => {
				rec.calls.push(`metadata.put ${meta.store_id} ${meta.version}`);
				return backend.metadata.put(meta);
			},
			delete: async (store_id, version) => {
				rec.calls.push(`metadata.delete ${store_id} ${version}`);
				return backend.metadata.delete(store_id, version);
			},
		},
		data: {
			...backend.data,
			put: async (data_key, payload) => {
				rec.calls.push(`data.put ${data_key}`);
				return backend.data.put(data_key, payload);
			},
			delete: async (data_key) => {
				rec.calls.push(`data.delete ${data_key}`);
				return backend.data.delete(data_key);
			},
		},
		...(observations !== undefined && {
			observations: {
				...observations,
				put: async (type, opts) => {
					rec.calls.push(`observations.put ${opts.id ?? "<generated>"}`);
					return observations.put(type, opts);
				},
				delete: async (id) => {
					rec.calls.push(`observations.delete ${id}`);
					return observations.delete(id);
				},
			},
		}),
		...(backend.apply_batch !== undefined && {
			apply_batch: async (ops) => {
				rec.calls.push(`apply_batch ${ops.map((op) => op.type).join("+")}`);
				const apply_batch = backend.apply_batch;
				if (apply_batch === undefined) {
					return err(storage_error("test")(new Error("apply_batch vanished")));
				}
				return apply_batch(ops);
			},
		}),
	};
};

/**
 * Delegating wrapper that injects a new version (via the BASE backend's
 * metadata.put, so recording wrappers don't count it) right after the first
 * successful metadata commit — triggered on whichever commit path gc uses
 * (batched apply_batch or sequential metadata.delete).
 */
const injection_backend = (base: Backend, injected: SnapshotMeta): Backend => {
	let commits = 0;
	const inject_once = async () => {
		const put = await base.metadata.put(injected);
		if (!put.ok) throw new Error(`inject failed: ${put.error.kind}`);
	};
	return {
		...base,
		metadata: {
			...base.metadata,
			delete: async (store_id, version) => {
				const result = await base.metadata.delete(store_id, version);
				if (result.ok && commits++ === 0) await inject_once();
				return result;
			},
		},
		...(base.apply_batch !== undefined && {
			apply_batch: async (ops) => {
				const apply_batch = base.apply_batch;
				if (apply_batch === undefined) {
					return err(storage_error("test")(new Error("apply_batch vanished")));
				}
				const result = await apply_batch(ops);
				if (result.ok && commits++ === 0) await inject_once();
				return result;
			},
		}),
	};
};

describe("gc safety (fault injection)", () => {
	it("a tracked listing failure on a NON-selected store aborts with zero mutations", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await seed(base, make_meta({ store_id: "other", version: "o1", data_key: "other/o1" }));
		await seed(base, make_meta({ store_id: "other", version: "o2", data_key: "other/o2", created_at: at(1) }));

		// Truncated listing on the non-selected store: yield one version, then
		// report the failure through the tracker's error channel and end.
		const broken: Backend = {
			...base,
			metadata: {
				...base.metadata,
				list: (store_id, opts) =>
					store_id === "other"
						? (async function* () {
								yield make_meta({ store_id: "other", version: "o1", data_key: "other/o1" });
								on_event({ type: "error", error: storage_error("metadata.list")(new Error("truncated listing")) });
							})()
						: base.metadata.list(store_id, opts),
			},
		};

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(broken, rec), { stores: ["s"], tracker, keep_latest: 1 });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("storage_error");
		expect(rec.calls).toEqual([]);
		expect(await list_versions(base, "s")).toEqual(["v2", "v1"]);
		expect(await base.data.exists("s/k1")).toBe(true);
		expect(await base.data.exists("s/k2")).toBe(true);
	});

	it("a reference added after the metadata commit keeps its blob (rescan closes the window)", async () => {
		// The wrapper injects a new version (reusing a deletion candidate's
		// data_key) right after the first successful metadata commit — on the
		// batched apply_batch path AND the sequential metadata.delete path.
		for (const batch of [true, false] as const) {
			const { on_event, tracker } = with_error_tracking();
			const base = create_memory_backend({ on_event });
			await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
			await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
			await seed(base, make_meta({ store_id: "s", version: "v3", data_key: "s/k3", created_at: at(2) }));

			const injected = make_meta({ store_id: "other", version: "inj", data_key: "s/k1", created_at: at(5) });
			const result = await gc(injection_backend(base, injected), { stores: ["s"], tracker, keep_latest: 1, batch });
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(result.value.versions_deleted).toBe(2);
			expect(result.value.blobs_deleted).toBe(1);
			expect(await base.data.exists("s/k1")).toBe(true);
			expect(await base.data.exists("s/k2")).toBe(false);
			const inj = await base.metadata.get("other", "inj");
			expect(inj.ok).toBe(true);
		}
	});

	it("the residual dedup race dangles the injected version; the next put heals it", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		const race_meta: { meta?: SnapshotMeta } = {};
		let injected = false;
		const backend: Backend = {
			...base,
			data: {
				...base.data,
				delete: async (data_key) => {
					// The racing writer's metadata.put lands AFTER gc's rescan but
					// BEFORE the blob delete — the documented one-put window.
					if (!injected && race_meta.meta !== undefined) {
						injected = true;
						const put = await base.metadata.put(race_meta.meta);
						if (!put.ok) throw new Error(`race inject failed: ${put.error.kind}`);
					}
					return base.data.delete(data_key);
				},
			},
		};

		const corpus = create_corpus()
			.with_backend(backend)
			.with_store(define_store("items", json_codec(item_schema)))
			.build();
		const first = await corpus.stores.items.put(A);
		if (!first.ok) throw new Error(`seed put failed: ${first.error.kind}`);
		const doomed_key = first.value.data_key;
		race_meta.meta = {
			store_id: "items",
			version: "injected",
			parents: [],
			created_at: new Date(),
			content_hash: first.value.content_hash,
			content_type: first.value.content_type,
			size_bytes: first.value.size_bytes,
			data_key: doomed_key,
		};
		await corpus.stores.items.put(A);
		// B becomes the newest (surviving) version on a DIFFERENT key, so the
		// A-blob is a deletion candidate the rescan proves unreferenced.
		await corpus.stores.items.put(B);

		const result = await gc(backend, { stores: ["items"], tracker, keep_latest: 1 });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.versions_deleted).toBe(2);
		expect(result.value.blobs_deleted).toBe(1);

		// The injected version dangles: metadata present, blob gone.
		const dangling = await backend.metadata.get("items", "injected");
		expect(dangling.ok).toBe(true);
		expect(await backend.data.exists(doomed_key)).toBe(false);

		// The next put of the same content dedups onto the dangling key and
		// self-heals by re-uploading the in-hand bytes.
		const healed = await corpus.stores.items.put(A);
		expect(healed.ok).toBe(true);
		if (!healed.ok) return;
		expect(healed.value.deduplicated).toBe(true);
		expect(healed.value.data_key).toBe(doomed_key);
		expect(await backend.data.exists(doomed_key)).toBe(true);
		const reread_injected = await corpus.stores.items.get("injected");
		const reread_healed = await corpus.stores.items.get(healed.value.version);
		expect(reread_injected.ok && reread_injected.value.data).toEqual(A);
		expect(reread_healed.ok && reread_healed.value.data).toEqual(A);
	});

	it("a crash in the blob phase leaks blobs but never dangles metadata; the re-run frees nothing", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await seed(base, make_meta({ store_id: "s", version: "v3", data_key: "s/k3", created_at: at(2) }));

		const backend: Backend = {
			...base,
			data: {
				...base.data,
				delete: async () => err(storage_error("data.delete")(new Error("disk full"))),
			},
		};

		const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1, concurrency: 1 });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("storage_error");
		if (result.error.kind !== "storage_error") return;
		expect(result.error.operation).toBe("data.delete");

		// Metadata was committed before blobs: v1 and v2 are gone, v3 survives.
		expect(await list_versions(base, "s")).toEqual(["v3"]);
		// No surviving meta points at a missing blob.
		for (const meta of await collect_metas(base, "s")) {
			expect(await base.data.exists(meta.data_key)).toBe(true);
		}
		// The failed blob deletes leaked the candidates.
		expect(await base.data.exists("s/k1")).toBe(true);
		expect(await base.data.exists("s/k2")).toBe(true);

		// The re-run deletes nothing further and the leak persists (deferred
		// orphan sweep territory: gc never deletes a blob without a deleted
		// version's metadata to justify it).
		const second = await gc(backend, { stores: ["s"], tracker, keep_latest: 1, concurrency: 1 });
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value.versions_deleted).toBe(0);
		expect(second.value.blobs_deleted).toBe(0);
		expect(await base.data.exists("s/k1")).toBe(true);
		expect(await base.data.exists("s/k2")).toBe(true);
	});

	it("a tracked listing failure during the rescan aborts before the first blob delete", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));

		// The first full scan lists fine; the second (rescan) listing truncates and reports through the tracker.
		let stores_listings = 0;
		let truncate = false;
		const base_list_stores = base.metadata.list_stores;
		if (base_list_stores === undefined) throw new Error("memory backend has list_stores");
		const broken: Backend = {
			...base,
			metadata: {
				...base.metadata,
				list_stores: () => {
					truncate = ++stores_listings > 1;
					return base_list_stores();
				},
				list: (store_id, opts) =>
					truncate ? ends_with_error(on_event, "metadata.list") : base.metadata.list(store_id, opts),
			},
		};

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(broken, rec), { stores: ["s"], tracker, keep_latest: 1, batch: false });
		expect(result.ok).toBe(false);
		expect(rec.calls.filter((call) => call.startsWith("data.delete"))).toEqual([]);
		expect(await base.data.exists("s/k1")).toBe(true);
	});

	it("a failed observation listing aborts with zero mutations", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		const observations = base.observations;
		if (observations === undefined) throw new Error("memory backend has observations");

		const broken: Backend = {
			...base,
			observations: {
				...observations,
				query: () => ends_with_error(on_event, "observations.query_rows"),
			},
		};

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(broken, rec), { stores: ["s"], tracker, keep_latest: 1 });
		expect(result.ok).toBe(false);
		expect(rec.calls).toEqual([]);
		expect(await list_versions(base, "s")).toEqual(["v2", "v1"]);
	});

	it("cascade commits a version's meta_delete and its observation_delete in one apply_batch", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		const observations = base.observations;
		if (observations === undefined) throw new Error("memory backend has observations");
		const put = await observations.put(define_observation_type("gcnote", z.object({ n: z.string() })), {
			id: "obs_c0",
			source: { store_id: "s", version: "v1" },
			content: { n: "x" },
		});
		if (!put.ok) throw new Error(`seed observation: ${put.error.kind}`);

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(base, rec), { stores: ["s"], tracker, keep_latest: 1, observations: "cascade" });
		expect(result.ok).toBe(true);
		expect(rec.calls.filter((call) => call.startsWith("apply_batch"))).toEqual([
			"apply_batch meta_delete+observation_delete",
		]);
	});

	it("dry_run performs zero mutating calls (summary equals the real run's when no survivor shares a blob)", async () => {
		const { on_event, tracker } = with_error_tracking();
		const base = create_memory_backend({ on_event });
		await seed(base, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(base, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await seed(base, make_meta({ store_id: "s", version: "v3", data_key: "s/k3", created_at: at(2) }));
		await seed(base, make_meta({ store_id: "other", version: "o1", data_key: "other/o1" }));

		const dry_rec: Recorder = { calls: [] };
		const dry = await gc(recording(base, dry_rec), { stores: ["s"], tracker, keep_latest: 1, dry_run: true });
		expect(dry.ok).toBe(true);
		if (!dry.ok) return;
		expect(dry_rec.calls).toEqual([]);
		expect(await list_versions(base, "s")).toEqual(["v3", "v2", "v1"]);
		expect(await base.data.exists("s/k1")).toBe(true);

		const real_rec: Recorder = { calls: [] };
		const real = await gc(recording(base, real_rec), { stores: ["s"], tracker, keep_latest: 1 });
		expect(real.ok).toBe(true);
		if (!real.ok) return;
		expect(real_rec.calls.length).toBeGreaterThan(0);

		// Identical except for the dry_run flag itself (normalised here).
		expect({ ...dry.value, dry_run: false }).toEqual({ ...real.value, dry_run: false });
	});

	it("layered with batch:false removes deleted versions from every write layer", async () => {
		const { on_event, tracker } = with_error_tracking();
		const cache = create_memory_backend({ on_event });
		const disk = create_memory_backend({ on_event });
		const layered = create_layered_backend({ read: [cache, disk], write: [cache, disk] });
		await seed(layered, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(layered, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await seed(layered, make_meta({ store_id: "s", version: "v3", data_key: "s/k3", created_at: at(2) }));

		const result = await gc(layered, { stores: ["s"], tracker, keep_latest: 1, batch: false });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.versions_deleted).toBe(2);
		expect(result.value.blobs_deleted).toBe(2);
		for (const layer of [cache, disk]) {
			expect(await list_versions(layer, "s")).toEqual(["v3"]);
			expect(await layer.data.exists("s/k1")).toBe(false);
			expect(await layer.data.exists("s/k2")).toBe(false);
		}

		// Documented contrast: the default batched path reaches only the bottom
		// write layer, so the cache layer stays stale — and the merged rescan
		// still sees the "deleted" versions, freeing no blob.
		const { on_event: on_event2, tracker: tracker2 } = with_error_tracking();
		const cache2 = create_memory_backend({ on_event: on_event2 });
		const disk2 = create_memory_backend({ on_event: on_event2 });
		const layered2 = create_layered_backend({ read: [cache2, disk2], write: [cache2, disk2] });
		await seed(layered2, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(layered2, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await seed(layered2, make_meta({ store_id: "s", version: "v3", data_key: "s/k3", created_at: at(2) }));

		const batched = await gc(layered2, { stores: ["s"], tracker: tracker2, keep_latest: 1 });
		expect(batched.ok).toBe(true);
		if (!batched.ok) return;
		expect(batched.value.versions_deleted).toBe(2);
		expect(batched.value.blobs_deleted).toBe(0);
		expect(await list_versions(cache2, "s")).toEqual(["v3", "v2", "v1"]);
		expect(await list_versions(disk2, "s")).toEqual(["v3"]);
		expect(await cache2.data.exists("s/k1")).toBe(true);
	});
});
