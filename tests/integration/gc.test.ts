/**
 * Integration contract tests for `gc()` (plan filter-and-gc task 2.3, Brief C;
 * AD-7..AD-13).
 *
 * Every case runs over memory, file, cloudflare-fake and remote-fake backends,
 * each built through `with_error_tracking()` with its tracker passed to `gc` —
 * the AD-8 pairing (tracker wired into the backend's `on_event`). The remote
 * backend has no `apply_batch` by design, so every case on it exercises the
 * sequential metadata-delete path; it still wires the observations client
 * (shared drizzle layer), so the observation cases run there too.
 *
 * Helpers are local copies (never imported from other test files); mutation
 * observation uses a delegating wrapper backend, never `mock`/`spyOn`.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { gc } from "../../gc.js";
import { with_error_tracking, type ErrorTracker } from "../../listing.js";
import { create_cloudflare_backend } from "../../backend/cloudflare.js";
import { create_file_backend } from "../../backend/file.js";
import { create_memory_backend } from "../../backend/memory.js";
import { create_remote_backend } from "../../backend/remote.js";
import { corpus_snapshots } from "../../schema.js";
import { corpus_observations } from "../../observations/schema.js";
import { create_fake_d1, create_fake_r2 } from "../fakes/cloudflare.js";
import { create_fake_d1_http, type FakeD1HttpServer } from "../fakes/d1-http.js";
import { create_fake_s3, type FakeS3Server } from "../fakes/s3.js";
import { create_store, define_store, json_codec, version_set_store } from "../../index.js";
import { define_observation_type } from "../../observations/index.js";
import { err, type Backend, type SnapshotMeta, type VersionSetManifest } from "../../types.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const at = (hour: number): Date => new Date(Date.UTC(2024, 0, 1, hour));

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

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

/** Seeds one version: bytes default to the version id (so sizes are deterministic). */
async function seed(backend: Backend, meta: SnapshotMeta, bytes?: Uint8Array): Promise<void> {
	const payload = bytes ?? enc(meta.version);
	const data_put = await backend.data.put(meta.data_key, payload);
	if (!data_put.ok) throw new Error(`seed: data.put failed (${data_put.error.kind})`);
	const meta_put = await backend.metadata.put({ ...meta, size_bytes: payload.byteLength });
	if (!meta_put.ok) throw new Error(`seed: metadata.put failed (${meta_put.error.kind})`);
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

const obs_type = define_observation_type("gcnote", z.object({ n: z.string() }));

async function put_observation(
	backend: Backend,
	id: string,
	source: { store_id: string; version: string },
	derived_from?: { store_id: string; version: string }[],
): Promise<void> {
	if (!backend.observations) throw new Error("seed: backend has no observations client");
	const put = await backend.observations.put(obs_type, {
		id,
		source,
		content: { n: id },
		...(derived_from !== undefined && { derived_from }),
	});
	if (!put.ok) throw new Error(`seed: observations.put failed (${put.error.kind})`);
}

async function observation_ids(backend: Backend): Promise<string[]> {
	if (!backend.observations) throw new Error("expected an observations client");
	const ids: string[] = [];
	for await (const obs of backend.observations.query()) ids.push(obs.id);
	return ids.toSorted();
}

type GcCtx = { backend: Backend; tracker: ErrorTracker };
type BackendSpec = { name: string; make: () => Promise<GcCtx> };

let tmp_dirs: string[] = [];

const memory_spec: BackendSpec = {
	name: "memory",
	make: async () => {
		const { on_event, tracker } = with_error_tracking();
		return { backend: create_memory_backend({ on_event }), tracker };
	},
};

const file_spec: BackendSpec = {
	name: "file",
	make: async () => {
		const { on_event, tracker } = with_error_tracking();
		const dir = await make_tmp_dir("gc-test");
		tmp_dirs.push(dir);
		return { backend: create_file_backend({ base_path: dir, on_event }), tracker };
	},
};

const cloudflare_spec: BackendSpec = {
	name: "cloudflare-fake",
	make: async () => {
		const { on_event, tracker } = with_error_tracking();
		return {
			backend: create_cloudflare_backend({
				d1: create_fake_d1([corpus_snapshots, corpus_observations]),
				r2: create_fake_r2(),
				on_event,
			}),
			tracker,
		};
	},
};

let d1: FakeD1HttpServer;
let s3: FakeS3Server;

const remote_spec: BackendSpec = {
	name: "remote-fake",
	make: async () => {
		const { on_event, tracker } = with_error_tracking();
		return {
			backend: create_remote_backend({
				account_id: "test-account",
				database_id: "test-database",
				api_token: "test-token",
				d1_base_url: d1.url,
				r2: {
					bucket: "test-bucket",
					access_key_id: "test-access-key-id",
					secret_access_key: "test-secret-access-key",
					endpoint: s3.url,
				},
				on_event,
			}),
			tracker,
		};
	},
};

const all_specs = [memory_spec, file_spec, cloudflare_spec, remote_spec];

function for_each_backend(name: string, body: (ctx: GcCtx) => Promise<void>, specs: BackendSpec[] = all_specs): void {
	for (const spec of specs) {
		it(`${name} (${spec.name})`, async () => {
			await body(await spec.make());
		});
	}
}

/** Three unkeyed versions in store "s", oldest first. */
const seed_line = async (backend: Backend): Promise<void> => {
	for (let i = 0; i < 3; i++) {
		const version = `v${String(i)}`;
		await seed(backend, make_meta({ store_id: "s", version, data_key: `s/${version}`, created_at: at(i) }));
	}
};

/** Keyed groups e1 (3), e2 (2) and the unkeyed group (3), all in store "s". */
const seed_entity_groups = async (backend: Backend): Promise<void> => {
	const rows: [version: string, hour: number, entity_key: string | undefined][] = [
		["k0", 0, "e1"],
		["k1", 1, "e1"],
		["k2", 2, "e1"],
		["m0", 0, "e2"],
		["m1", 1, "e2"],
		["u0", 0, undefined],
		["u1", 1, undefined],
		["u2", 2, undefined],
	];
	for (const [version, hour, entity_key] of rows) {
		await seed(
			backend,
			make_meta({
				store_id: "s",
				version,
				data_key: `s/${version}`,
				created_at: at(hour),
				...(entity_key !== undefined && { entity_key }),
			}),
		);
	}
};

const case_keep_latest_1 = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_entity_groups(backend);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	const summary = result.value;
	// One survivor per group: k2, m1, u2 — the unkeyed group is separate from
	// the keyed ones.
	expect(summary.versions_kept).toBe(3);
	expect(summary.versions_deleted).toBe(5);
	expect(summary.versions_kept + summary.versions_deleted).toBe(8);
	expect(summary.per_store.s).toEqual({ versions_deleted: 5, versions_kept: 3, blobs_deleted: 5, bytes_freed: 10 });
	expect(summary.stores).toEqual(["s"]);
	expect(Object.keys(summary.per_store)).toEqual(["s"]);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["k2", "m1", "u2"]);
};

const case_keep_latest_2 = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_entity_groups(backend);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 2 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	const summary = result.value;
	// Two survivors per group: k2+k1, m1+m0, u2+u1.
	expect(summary.versions_kept).toBe(6);
	expect(summary.versions_deleted).toBe(2);
	expect(summary.per_store.s).toEqual({ versions_deleted: 2, versions_kept: 6, blobs_deleted: 2, bytes_freed: 4 });
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["k1", "k2", "m0", "m1", "u1", "u2"]);
};

const case_keep_newer_than = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_entity_groups(backend);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1, keep_newer_than: at(1) });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	const summary = result.value;
	// keep_latest: 1 keeps {k2, m1, u2}; keep_newer_than (inclusive >=) adds
	// the exactly-at(1) versions k1 and u1, which retention would have deleted.
	expect(summary.versions_kept).toBe(5);
	expect(summary.versions_deleted).toBe(3);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["k1", "k2", "m1", "u1", "u2"]);
};

const case_protect_keeps = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_line(backend);
	const consulted: string[] = [];
	const result = await gc(backend, {
		stores: ["s"],
		tracker,
		keep_latest: 1,
		protect: (meta) => {
			consulted.push(meta.version);
			return meta.version === "v1";
		},
	});
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	// The hook sees only deletion candidates (newest-first): v2 is
	// retention-kept and never reaches it.
	expect(consulted).toEqual(["v1", "v0"]);
	expect(result.value.versions_deleted).toBe(1);
	expect(result.value.versions_kept).toBe(2);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["v1", "v2"]);
};

const case_protect_failure = async (ctx: GcCtx, style: "throw" | "reject"): Promise<void> => {
	const { backend, tracker } = ctx;
	await seed_line(backend);
	const before = await list_versions(backend, "s");
	const rec: Recorder = { calls: [] };
	const protect =
		style === "throw"
			? (): boolean => {
					throw new Error("hook exploded");
				}
			: (): Promise<boolean> => Promise.reject(new Error("hook exploded"));
	const result = await gc(recording(backend, rec), { stores: ["s"], tracker, keep_latest: 1, protect });
	expect(result.ok).toBe(false);
	if (result.ok) return;
	if (result.error.kind !== "storage_error") throw new Error(`expected storage_error, got ${result.error.kind}`);
	expect(result.error.operation).toBe("gc.protect");
	expect(result.error.cause.message).toBe("hook exploded");
	expect(rec.calls).toEqual([]);
	expect(await list_versions(backend, "s")).toEqual(before);
	expect(await backend.data.exists("s/v0")).toBe(true);
};

const case_transitive_parents = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed(backend, make_meta({ store_id: "s", version: "v0", data_key: "s/v0", created_at: at(0) }));
	await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/v1", created_at: at(1) }));
	await seed(
		backend,
		make_meta({
			store_id: "s",
			version: "v2",
			data_key: "s/v2",
			created_at: at(2),
			parents: [{ store_id: "s", version: "v1" }],
		}),
	);
	await seed(
		backend,
		make_meta({
			store_id: "s",
			version: "v3",
			data_key: "s/v3",
			created_at: at(3),
			parents: [{ store_id: "s", version: "v2" }],
		}),
	);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	// Retention keeps v3; the parent fixpoint walks v3 -> v2 -> v1 transitively.
	expect(result.value.versions_deleted).toBe(1);
	expect(result.value.versions_kept).toBe(3);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["v1", "v2", "v3"]);
	expect(await backend.data.exists("s/v0")).toBe(false);
	expect(await backend.data.exists("s/v1")).toBe(true);
};

const case_cross_store_parent = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/v1", created_at: at(1) }));
	await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/v2", created_at: at(2) }));
	await seed(
		backend,
		make_meta({
			store_id: "other",
			version: "o2",
			data_key: "other/o2",
			created_at: at(5),
			parents: [{ store_id: "s", version: "v1" }],
		}),
	);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	// v1 is retention-doomed but named as a parent by a surviving version of a
	// NON-selected store — the reference scan spans every store.
	expect(result.value.versions_deleted).toBe(0);
	expect(result.value.versions_kept).toBe(2);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["v1", "v2"]);
	expect(await list_versions(backend, "other")).toEqual(["o2"]);
	expect(await backend.data.exists("s/v1")).toBe(true);
};

const manifest = (pkg: string, rev: string): VersionSetManifest => ({
	package: pkg,
	git_sha: rev.padEnd(40, "0"),
	created_at: new Date().toISOString(),
	builds: {
		worker: { artifact_ref: `worker-bundles/${pkg}-${rev}`, size_bytes: 1, compatibility_date: "2026-01-01" },
	},
	migrations: { do_migrations: [] },
	env_manifest_ref: `env-manifests/${pkg}-${rev}`,
	infra_plan_ref: `infra-plans/${pkg}-${rev}`,
});

const case_version_set_promote = async ({ backend, tracker }: GcCtx): Promise<void> => {
	const version_sets = version_set_store(backend, { id: "version-sets" });
	const v0 = await version_sets.put(manifest("other-package", "0"));
	if (!v0.ok) throw new Error(`seed: version_sets.put v0 failed (${v0.error.kind})`);
	const v1 = await version_sets.put(manifest("app", "1"));
	if (!v1.ok) throw new Error(`seed: version_sets.put v1 failed (${v1.error.kind})`);
	const v2 = await version_sets.promote(v1.value.version, ["env:production"]);
	if (!v2.ok) throw new Error(`seed: version_sets.promote failed (${v2.error.kind})`);
	expect(v2.value.parents.some((p) => p.store_id === "version-sets" && p.version === v1.value.version)).toBe(true);

	// The store maps the AD-7 scenario: one unkeyed group, so keep_latest: 1
	// retains only the newest (v2, the promote) — but v2's `promoted_from`
	// parent protects v1, and the unrelated v0 is deleted.
	const result = await gc(backend, { stores: ["version-sets"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	expect(result.value.versions_deleted).toBe(1);
	expect(result.value.versions_kept).toBe(2);
	expect((await list_versions(backend, "version-sets")).toSorted()).toEqual(
		[v1.value.version, v2.value.version].toSorted(),
	);
	// v0's blob is freed; the dedup-shared v1/v2 blob is kept.
	expect(await backend.data.exists(v0.value.data_key)).toBe(false);
	expect(await backend.data.exists(v1.value.data_key)).toBe(true);
};

const case_shared_blob_kept = async ({ backend, tracker }: GcCtx): Promise<void> => {
	const bytes = enc("same-bytes");
	await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(0) }), bytes);
	await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k1", created_at: at(1) }), bytes);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	// v1 is deleted, but the surviving v2 references the same blob.
	expect(result.value.versions_deleted).toBe(1);
	expect(result.value.blobs_deleted).toBe(0);
	expect(result.value.bytes_freed).toBe(0);
	expect(await backend.data.exists("s/k1")).toBe(true);
};

const case_blob_accounting = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed(backend, make_meta({ store_id: "s", version: "v1", data_key: "s/k1", created_at: at(1) }), enc("aaa"));
	await seed(backend, make_meta({ store_id: "s", version: "v2", data_key: "s/k2", created_at: at(2) }), enc("bbbb"));
	// t1 and t2 share a blob; both are deleted, so its bytes are counted ONCE.
	const shared = enc("55555");
	await seed(backend, make_meta({ store_id: "t", version: "t1", data_key: "t/kA", created_at: at(0) }), shared);
	await seed(backend, make_meta({ store_id: "t", version: "t2", data_key: "t/kA", created_at: at(1) }), shared);
	await seed(backend, make_meta({ store_id: "t", version: "t3", data_key: "t/kB", created_at: at(2) }), enc("7777777"));

	const result = await gc(backend, { stores: ["s", "t"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	const summary = result.value;
	expect(summary.versions_deleted).toBe(3);
	expect(summary.versions_kept).toBe(2);
	expect(summary.blobs_deleted).toBe(2);
	// Distinct deleted keys only: s/k1 (3) + t/kA (5, counted once) = 8.
	expect(summary.bytes_freed).toBe(8);
	expect(summary.per_store.s).toEqual({ versions_deleted: 1, versions_kept: 1, blobs_deleted: 1, bytes_freed: 3 });
	expect(summary.per_store.t).toEqual({ versions_deleted: 2, versions_kept: 1, blobs_deleted: 1, bytes_freed: 5 });
	expect(await backend.data.exists("s/k1")).toBe(false);
	expect(await backend.data.exists("t/kA")).toBe(false);
	expect(await backend.data.exists("s/k2")).toBe(true);
	expect(await backend.data.exists("t/kB")).toBe(true);
};

const shared_key_codec = json_codec(z.object({ n: z.string() }));
const shared_key_fn = ({ content_hash }: { content_hash: string }): string => `shared/${content_hash}`;

const case_data_key_fn_sharing = async ({ backend, tracker }: GcCtx): Promise<void> => {
	const sa = create_store(backend, define_store("sa", shared_key_codec, { data_key_fn: shared_key_fn }));
	const sb = create_store(backend, define_store("sb", shared_key_codec, { data_key_fn: shared_key_fn }));
	const a1 = await sa.put({ n: "x" });
	if (!a1.ok) throw new Error(`seed: sa.put a1 failed (${a1.error.kind})`);
	const a2 = await sa.put({ n: "y" });
	if (!a2.ok) throw new Error(`seed: sa.put a2 failed (${a2.error.kind})`);
	const b1 = await sb.put({ n: "x" });
	if (!b1.ok) throw new Error(`seed: sb.put b1 failed (${b1.error.kind})`);
	// Premise: the custom data_key_fn really does share the key across stores.
	expect(a1.value.data_key).toBe(b1.value.data_key);
	expect(a1.value.data_key).not.toBe(a2.value.data_key);

	const result = await gc(backend, { stores: ["sa"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	// a1 (the older sa version) is deleted, but its blob is still referenced by
	// the surviving b1 in the non-selected store "sb".
	expect(result.value.versions_deleted).toBe(1);
	expect(result.value.versions_kept).toBe(1);
	expect(result.value.blobs_deleted).toBe(0);
	expect(result.value.bytes_freed).toBe(0);
	expect(await backend.data.exists(a1.value.data_key)).toBe(true);
	expect(await backend.data.exists(a2.value.data_key)).toBe(true);
};

/** v0..v3 in "s", plus a non-selected store and two observations: obs_g0's
 * source is s/v1; obs_g1's source is other/o1 and its derived_from is s/v2. */
const seed_obs_state = async (backend: Backend): Promise<void> => {
	for (let i = 0; i < 4; i++) {
		const version = `v${String(i)}`;
		await seed(backend, make_meta({ store_id: "s", version, data_key: `s/${version}`, created_at: at(i) }));
	}
	await seed(backend, make_meta({ store_id: "other", version: "o1", data_key: "other/o1", created_at: at(0) }));
	await put_observation(backend, "obs_g0", { store_id: "s", version: "v1" });
	await put_observation(backend, "obs_g1", { store_id: "other", version: "o1" }, [{ store_id: "s", version: "v2" }]);
};

const case_observations_protect = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_obs_state(backend);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	const summary = result.value;
	// Retention would delete v0..v2; v1 is protected by obs_g0's source, v2 by
	// obs_g1's derived_from — only v0 goes.
	expect(summary.versions_deleted).toBe(1);
	expect(summary.versions_kept).toBe(3);
	expect("observations_deleted" in summary).toBe(false);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["v1", "v2", "v3"]);
	expect(await observation_ids(backend)).toEqual(["obs_g0", "obs_g1"]);
};

const case_observations_cascade = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_obs_state(backend);
	const result = await gc(backend, { stores: ["s"], tracker, keep_latest: 1, observations: "cascade" });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	const summary = result.value;
	// Under cascade, source pointers no longer protect: v1 (obs_g0's source) is
	// deleted AND obs_g0 is deleted with it (observations_deleted: 1). v2 is
	// still protected by obs_g1's derived_from — provenance is never cut.
	expect(summary.versions_deleted).toBe(2);
	expect(summary.versions_kept).toBe(2);
	expect(summary.observations_deleted).toBe(1);
	expect((await list_versions(backend, "s")).toSorted()).toEqual(["v2", "v3"]);
	expect(await observation_ids(backend)).toEqual(["obs_g1"]);
};

const expect_invalid = (result: Awaited<ReturnType<typeof gc>>): void => {
	expect(result.ok).toBe(false);
	if (!result.ok) expect(result.error.kind).toBe("invalid_config");
};

const case_invalid_config = async ({ backend, tracker }: GcCtx): Promise<void> => {
	const rec: Recorder = { calls: [] };
	expect_invalid(await gc(recording(backend, rec), { stores: ["s"], tracker, keep_latest: 0 }));
	expect_invalid(await gc(recording(backend, rec), { stores: ["s"], tracker, keep_latest: 1.5 }));
	expect_invalid(await gc(recording(backend, rec), { stores: ["s"], tracker, batch_size: 0 }));
	expect_invalid(await gc(recording(backend, rec), { stores: [] as unknown as [string, ...string[]], tracker }));
	const stripped: Backend = { ...backend, metadata: { ...backend.metadata, list_stores: undefined } };
	expect_invalid(await gc(recording(stripped, rec), { stores: ["s"], tracker }));
	// No mutation ever happened — not even a listing-driven delete.
	expect(rec.calls).toEqual([]);
	expect((await list_versions(backend, "s")).length).toBe(0);
};

const seed_parity_state = async (backend: Backend): Promise<void> => {
	for (let i = 0; i < 4; i++) {
		const version = `v${String(i)}`;
		await seed(backend, make_meta({ store_id: "s", version, data_key: `s/${version}`, created_at: at(i) }));
	}
	await seed(backend, make_meta({ store_id: "other", version: "o1", data_key: "other/o1", created_at: at(0) }));
	await put_observation(backend, "obs_g0", { store_id: "s", version: "v1" });
};

const case_path_parity = async (spec: BackendSpec): Promise<void> => {
	const a = await spec.make();
	const b = await spec.make();
	await seed_parity_state(a.backend);
	await seed_parity_state(b.backend);
	const base = { stores: ["s"], keep_latest: 1, observations: "cascade" } as const;

	const batched = await gc(a.backend, { ...base, tracker: a.tracker });
	const per_version = await gc(b.backend, { ...base, tracker: b.tracker, batch: false });
	expect(batched.ok).toBe(true);
	expect(per_version.ok).toBe(true);
	if (!batched.ok || !per_version.ok) return;

	// Equal summaries AND equal surviving state.
	expect(per_version.value).toEqual(batched.value);
	expect(await list_versions(a.backend, "s")).toEqual(await list_versions(b.backend, "s"));
	expect(await observation_ids(a.backend)).toEqual(await observation_ids(b.backend));

	expect(batched.value.versions_deleted).toBe(3);
	expect(batched.value.observations_deleted).toBe(1);
};

const case_idempotent = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_parity_state(backend);
	const opts = { stores: ["s"], tracker, keep_latest: 1, observations: "cascade" } as const;

	const first = await gc(backend, opts);
	expect(first.ok).toBe(true);
	if (!first.ok) return;
	expect(first.value.versions_deleted).toBe(3);
	expect(first.value.blobs_deleted).toBe(3);
	expect(first.value.bytes_freed).toBe(6);
	expect(first.value.observations_deleted).toBe(1);
	const after_first = await list_versions(backend, "s");

	const second = await gc(backend, opts);
	expect(second.ok).toBe(true);
	if (!second.ok) return;
	expect(second.value.versions_deleted).toBe(0);
	expect(second.value.versions_kept).toBe(1);
	expect(second.value.blobs_deleted).toBe(0);
	expect(second.value.bytes_freed).toBe(0);
	expect(second.value.observations_deleted).toBe(0);
	expect(await list_versions(backend, "s")).toEqual(after_first);
};

const case_unknown_store = async ({ backend, tracker }: GcCtx): Promise<void> => {
	await seed_line(backend);
	const before = await list_versions(backend, "s");
	const result = await gc(backend, { stores: ["ghost"], tracker, keep_latest: 1 });
	expect(result.ok).toBe(true);
	if (!result.ok) return;
	expect(result.value).toEqual({
		stores: ["ghost"],
		versions_deleted: 0,
		versions_kept: 0,
		blobs_deleted: 0,
		bytes_freed: 0,
		dry_run: false,
		per_store: { ghost: { versions_deleted: 0, versions_kept: 0, blobs_deleted: 0, bytes_freed: 0 } },
	});
	expect(await list_versions(backend, "s")).toEqual(before);
};

describe("gc() — integration", () => {
	beforeAll(() => {
		d1 = create_fake_d1_http([corpus_snapshots, corpus_observations]);
		s3 = create_fake_s3();
	});

	afterAll(() => {
		d1.stop();
		s3.stop();
	});

	beforeEach(() => {
		d1.reset();
		s3.reset();
	});

	afterEach(async () => {
		const dirs = tmp_dirs;
		tmp_dirs = [];
		await Promise.all(dirs.map((dir) => remove_tmp_dir(dir)));
	});

	for_each_backend("keep_latest: 1 keeps the newest per entity group, unkeyed separate", case_keep_latest_1);
	for_each_backend("keep_latest: 2 keeps two per group", case_keep_latest_2);
	for_each_backend("keep_newer_than is inclusive and unions with retention", case_keep_newer_than);
	for_each_backend("protect hook keeps versions and sees only deletion candidates", case_protect_keeps);
	for_each_backend("sync-throwing protect aborts with storage_error gc.protect", (ctx) =>
		case_protect_failure(ctx, "throw"),
	);
	for_each_backend("rejecting protect aborts with storage_error gc.protect", (ctx) =>
		case_protect_failure(ctx, "reject"),
	);
	for_each_backend("transitive parents keep the retained chain", case_transitive_parents);
	for_each_backend("a non-selected store's parent link protects its target", case_cross_store_parent);
	for_each_backend("version_set_store promote chain survives keep_latest: 1 via parents", case_version_set_promote);
	for_each_backend("a blob referenced by a surviving version is kept", case_shared_blob_kept);
	for_each_backend("bytes_freed counts distinct deleted keys once; per-store attribution", case_blob_accounting);
	for_each_backend("a data_key_fn-shared key survives gc of one of its stores", case_data_key_fn_sharing);
	for_each_backend("protect policy: source and derived_from each protect", case_observations_protect);
	for_each_backend("cascade policy: source rows deleted, derived_from still protects", case_observations_cascade);
	for_each_backend(
		"invalid opts and a missing list_stores fail with invalid_config, mutating nothing",
		case_invalid_config,
	);
	for_each_backend("a second run deletes nothing", case_idempotent);
	for_each_backend("an unknown selected store yields zero stats", case_unknown_store);

	it("batched and per-version paths agree (memory)", () => case_path_parity(memory_spec));
	it("batched and per-version paths agree (file)", () => case_path_parity(file_spec));
	it("batched and per-version paths agree (cloudflare-fake)", () => case_path_parity(cloudflare_spec));
});
