/**
 * THROWAWAY sanity suite for `gc()` (Brief A, plan filter-and-gc task 2.1).
 *
 * NOT the phase's contract coverage — task 2.3 owns tests/integration/gc.test.ts,
 * tests/property/gc-laws.test.ts and the mutation manifest. Delete this file when
 * those land. It exists only to prove the core safety invariants of gc.ts at
 * runtime before the phase's test brief runs:
 *
 * - `dry_run` makes zero mutating calls (recording wrapper, not just counts).
 * - Metadata deletes commit BEFORE any data.delete, and a blob referenced by a
 *   rescan-visible version (another store) is never deleted.
 * - A tracked listing error aborts with zero deletes.
 * - A `protect` throw → storage_error `gc.protect`, nothing deleted.
 * - Cascade: observation_delete rides the SAME apply_batch chunk as its
 *   version's meta_delete; sequential path deletes observations first.
 * - `observations_deleted` is present only under cascade.
 * - `keep_latest: 0` and a missing `list_stores` → invalid_config.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { gc } from "../../gc.js";
import { with_error_tracking } from "../../listing.js";
import { create_memory_backend } from "../../backend/memory.js";
import { define_observation_type } from "../../observations/index.js";
import { err, type Backend, type SnapshotMeta } from "../../types.js";

const empty_type = define_observation_type("sanity", z.object({}));

function make_meta(
	overrides: Partial<SnapshotMeta> & Pick<SnapshotMeta, "store_id" | "version" | "data_key">,
): SnapshotMeta {
	return {
		parents: [],
		created_at: new Date("2024-06-01T00:00:00.000Z"),
		content_hash: `hash-${overrides.version}`,
		content_type: "application/octet-stream",
		size_bytes: 10,
		...overrides,
	};
}

async function seed(backend: Backend, meta: SnapshotMeta, bytes: Uint8Array = new Uint8Array(4)): Promise<void> {
	const data_put = await backend.data.put(meta.data_key, bytes);
	if (!data_put.ok) throw new Error(`seed data.put: ${data_put.error.kind}`);
	const meta_put = await backend.metadata.put(meta);
	if (!meta_put.ok) throw new Error(`seed metadata.put: ${meta_put.error.kind}`);
}

async function list_versions(backend: Backend, store_id: string): Promise<string[]> {
	const versions: string[] = [];
	for await (const meta of backend.metadata.list(store_id)) versions.push(meta.version);
	return versions;
}

type Recorder = { calls: string[] };

/** Delegating wrapper that records every mutating call gc() could make. */
function recording(backend: Backend, rec: Recorder): Backend {
	const observations = backend.observations;
	return {
		...backend,
		metadata: {
			...backend.metadata,
			delete: async (store_id, version) => {
				rec.calls.push(`meta_delete ${store_id} ${version}`);
				return backend.metadata.delete(store_id, version);
			},
		},
		data: {
			...backend.data,
			delete: async (data_key) => {
				rec.calls.push(`data_delete ${data_key}`);
				return backend.data.delete(data_key);
			},
		},
		...(observations !== undefined && {
			observations: {
				...observations,
				delete: async (id) => {
					rec.calls.push(`obs_delete ${id}`);
					return observations.delete(id);
				},
			},
		}),
		...(backend.apply_batch !== undefined && {
			apply_batch: async (ops) => {
				rec.calls.push(`batch ${ops.map((op) => op.type).join("+")}`);
				const apply_batch = backend.apply_batch;
				if (apply_batch === undefined) {
					return err({ kind: "storage_error", cause: new Error("apply_batch vanished"), operation: "test" });
				}
				return apply_batch(ops);
			},
		}),
	};
}

const at = (hour: number): Date => new Date(Date.UTC(2024, 0, 1, hour));

describe("gc sanity (throwaway — delete when task 2.3 lands)", () => {
	it("dry_run makes zero mutating calls", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		const versions = ["v1", "v2", "v3"];
		for (let i = 0; i < versions.length; i++) {
			const version = versions[i] ?? "v0";
			await seed(backend, make_meta({ store_id: "s", version, data_key: `s/${version}`, created_at: at(i) }));
		}

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(backend, rec), { stores: ["s"], tracker, keep_latest: 1, dry_run: true });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.dry_run).toBe(true);
		expect(result.value.versions_deleted).toBe(2);
		expect(result.value.versions_kept).toBe(1);
		expect(result.value.blobs_deleted).toBe(2);
		expect(result.value.bytes_freed).toBe(20);
		expect(rec.calls).toEqual([]);
		// nothing was deleted for real either
		expect(await list_versions(backend, "s")).toEqual(["v3", "v2", "v1"]);
	});

	it("metadata deletes commit before data deletes; rescan-referenced blobs survive", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		// store "s": v3 (newest) shares its blob with a non-selected store; v1, v2 are deleted
		await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await seed(backend, make_meta({ store_id: "s", version: "v3", data_key: "shared", created_at: at(2) }));
		await seed(backend, make_meta({ store_id: "other", version: "o1", data_key: "shared", created_at: at(0) }));

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(backend, rec), { stores: ["s"], tracker, keep_latest: 1 });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.versions_deleted).toBe(2);

		const meta_deletes = rec.calls.filter((call) => call.startsWith("meta_delete") || call.startsWith("batch"));
		const data_deletes = rec.calls.filter((call) => call.startsWith("data_delete"));
		const last_meta = rec.calls.lastIndexOf(meta_deletes[meta_deletes.length - 1] ?? "");
		const first_data = rec.calls.indexOf(data_deletes[0] ?? "");
		expect(meta_deletes.length).toBe(1); // one batched commit chunk (memory has apply_batch)
		expect(first_data).toBeGreaterThan(last_meta);
		expect(data_deletes.toSorted()).toEqual(["data_delete s/k1", "data_delete s/k2"]);
		// the shared blob survives (the rescan sees store "other" referencing it)
		expect(await backend.data.exists("shared")).toBe(true);
		expect(await backend.data.exists("s/k1")).toBe(false);
	});

	it("a tracked listing error aborts with zero deletes", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1" }));
		await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));

		const broken: Backend = {
			...backend,
			metadata: {
				...backend.metadata,
				list: () =>
					(async function* () {
						yield make_meta({ store_id: "s", version: "bogus", data_key: "s/bogus" });
						on_event({
							type: "error",
							error: { kind: "storage_error", cause: new Error("boom"), operation: "metadata.list" },
						});
						return;
					})(),
			},
		};

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(broken, rec), { stores: ["s"], tracker });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("storage_error");
		expect(rec.calls).toEqual([]);
	});

	it("a protect throw aborts with storage_error gc.protect and deletes nothing", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1" }));
		await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(backend, rec), {
			stores: ["s"],
			tracker,
			protect: () => {
				throw new Error("hook exploded");
			},
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		if (result.error.kind !== "storage_error") throw new Error(`expected storage_error, got ${result.error.kind}`);
		expect(result.error.operation).toBe("gc.protect");
		expect(result.error.cause.message).toBe("hook exploded");
		expect(rec.calls).toEqual([]);
		// v1 (June, newest by created_at) was never deleted; listing is newest-first
		expect(await list_versions(backend, "s")).toEqual(["v1", "v2"]);
	});

	it("cascade: observation_delete rides the same chunk; observations_deleted only under cascade", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		const obs_put = await backend.observations?.put(empty_type, {
			source: { store_id: "s", version: "v1" },
			content: {},
			id: "obs_o0",
		});
		expect(obs_put?.ok).toBe(true);

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(backend, rec), {
			stores: ["s"],
			tracker,
			keep_latest: 1,
			observations: "cascade",
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.observations_deleted).toBe(1);
		expect(rec.calls).toEqual(["batch meta_delete+observation_delete", "data_delete s/k1"]);

		// protect policy keeps the row AND the version, and omits the count
		const { on_event: on_event2, tracker: tracker2 } = with_error_tracking();
		const backend2 = create_memory_backend({ on_event: on_event2 });
		await seed(backend2, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(backend2, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await backend2.observations?.put(empty_type, {
			source: { store_id: "s", version: "v1" },
			content: {},
			id: "obs_o0",
		});
		const result2 = await gc(backend2, { stores: ["s"], tracker: tracker2, keep_latest: 1 });
		expect(result2.ok).toBe(true);
		if (!result2.ok) return;
		expect("observations_deleted" in result2.value).toBe(false);
		expect(await list_versions(backend2, "s")).toEqual(["v2", "v1"]);
	});

	it("sequential path deletes observations before metadata; bad opts are invalid_config", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }));
		await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(1) }));
		await backend.observations?.put(empty_type, {
			source: { store_id: "s", version: "v1" },
			content: {},
			id: "obs_o0",
		});

		const rec: Recorder = { calls: [] };
		const result = await gc(recording(backend, rec), {
			stores: ["s"],
			tracker,
			keep_latest: 1,
			observations: "cascade",
			batch: false,
		});
		expect(result.ok).toBe(true);
		expect(rec.calls).toEqual(["obs_delete obs_o0", "meta_delete s v1", "data_delete s/k1"]);

		const bad_keep = await gc(backend, { stores: ["s"], tracker, keep_latest: 0 });
		expect(bad_keep.ok).toBe(false);
		if (!bad_keep.ok) expect(bad_keep.error.kind).toBe("invalid_config");

		const no_list_stores: Backend = { ...backend, metadata: { ...backend.metadata, list_stores: undefined } };
		const no_enum = await gc(no_list_stores, { stores: ["s"], tracker });
		expect(no_enum.ok).toBe(false);
		if (!no_enum.ok) expect(no_enum.error.kind).toBe("invalid_config");
	});

	it("unkeyed and keyed groups stay separate; parent links protect inside selected stores", async () => {
		const { on_event, tracker } = with_error_tracking();
		const backend = create_memory_backend({ on_event });
		await seed(
			backend,
			make_meta({ store_id: "s", version: "k0", data_key: "s/k0", created_at: at(0), entity_key: "a" }),
		);
		await seed(
			backend,
			make_meta({ store_id: "s", version: "k1", data_key: "s/k1", created_at: at(1), entity_key: "a" }),
		);
		await seed(backend, make_meta({ store_id: "s", version: "u0", data_key: "s/u0", created_at: at(0) }));
		await seed(backend, make_meta({ store_id: "s", version: "u1", data_key: "s/u1", created_at: at(1) }));
		await seed(backend, make_meta({ store_id: "s", version: "p1", data_key: "s/p1", created_at: at(0) }));
		// newest unkeyed version keeps its (older, retention-doomed) parent alive
		const child = make_meta({ store_id: "s", version: "u2", data_key: "s/u2", created_at: at(2) });
		await seed(backend, { ...child, parents: [{ store_id: "s", version: "p1" }] });
		// a non-selected store survives whole
		await seed(backend, make_meta({ store_id: "other", version: "o1", data_key: "other/o1" }));

		const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1 });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const surviving = await list_versions(backend, "s");
		expect(surviving.toSorted()).toEqual(["k1", "p1", "u2"].toSorted());
		expect(await list_versions(backend, "other")).toEqual(["o1"]);
	});
});
