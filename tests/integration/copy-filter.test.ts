/**
 * Integration tests for `copy()`'s `CopyOpts.filter` stage (plan
 * filter-and-gc task 1.2, #72; AD-3/AD-4/AD-5/AD-6).
 *
 * Every case runs over BOTH commit paths — the batched path (default) and the
 * per-version path (`batch: false`) — and over every destination kind: memory,
 * file, cloudflare-fake and remote-fake. Sources are memory throughout: the
 * filter semantics under test live on the destination side (`existing`,
 * transfers, commits).
 *
 * The per-version variant uses `batch: false` rather than stripping
 * `apply_batch`, because the observation pass (`observations: true`) requires
 * `dest.apply_batch` regardless of commit path — a stripped destination would
 * fail copy()'s preconditions before any store is touched.
 *
 * Helpers are copied from tests/integration/copy.test.ts (never imported) per
 * the new-tests-in-new-files rule.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { copy, skip_unchanged, type CopyFilter, type CopyOpts, type CopyProgressEvent } from "../../copy.js";
import { create_cloudflare_backend } from "../../backend/cloudflare.js";
import { create_file_backend } from "../../backend/file.js";
import { create_memory_backend } from "../../backend/memory.js";
import { create_remote_backend } from "../../backend/remote.js";
import { corpus_snapshots } from "../../schema.js";
import { corpus_observations } from "../../observations/schema.js";
import { create_fake_d1, create_fake_r2 } from "../fakes/cloudflare.js";
import { create_fake_d1_http, type FakeD1HttpServer } from "../fakes/d1-http.js";
import { create_fake_s3, type FakeS3Server } from "../fakes/s3.js";
import { define_store, create_store, json_codec, type Backend, type SnapshotMeta } from "../../index.js";
import { define_observation_type } from "../../observations/index.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const STORE = "s";

const at = (hour: number): Date => new Date(Date.UTC(2024, 0, 1, hour));

function make_meta(
	overrides: Partial<SnapshotMeta> & Pick<SnapshotMeta, "store_id" | "version" | "data_key">,
): SnapshotMeta {
	return {
		parents: [],
		created_at: new Date("2024-06-01T00:00:00.000Z"),
		content_hash: `hash-${overrides.version}`,
		content_type: "application/octet-stream",
		size_bytes: 0,
		...overrides,
	};
}

async function seed(backend: Backend, meta: SnapshotMeta, bytes: Uint8Array): Promise<void> {
	const data_put = await backend.data.put(meta.data_key, bytes);
	if (!data_put.ok) throw new Error(`seed: data.put failed (${data_put.error.kind})`);
	const meta_put = await backend.metadata.put({ ...meta, size_bytes: bytes.byteLength });
	if (!meta_put.ok) throw new Error(`seed: metadata.put failed (${meta_put.error.kind})`);
}

async function collect(backend: Backend, store_id: string): Promise<SnapshotMeta[]> {
	const out: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta);
	return out.toSorted((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
}

const data_exists = (backend: Backend, data_key: string): Promise<boolean> => backend.data.exists(data_key);

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

const note_type = define_observation_type("note", z.object({ text: z.string() }));

async function put_observation(
	backend: Backend,
	id: string,
	store_id: string,
	version: string,
	text: string,
): Promise<void> {
	if (!backend.observations) throw new Error("seed: backend has no observations client");
	const put = await backend.observations.put(note_type, {
		id,
		source: { store_id, version },
		content: { text },
	});
	if (!put.ok) throw new Error(`seed: observations.put failed (${put.error.kind})`);
}

async function observation_ids(backend: Backend, store_id: string): Promise<string[]> {
	if (!backend.observations) throw new Error("expected an observations client");
	const ids: string[] = [];
	for await (const obs of backend.observations.query({ source_store: store_id })) ids.push(obs.id);
	return ids.toSorted();
}

/** Arguments the filter was called with, normalised for equality assertions. */
type FilterCall = { candidate: string; existing: string | null; existing_key: string | null };

function recording_filter(calls: FilterCall[], delegate: CopyFilter): CopyFilter {
	return (candidate, existing, ctx) => {
		calls.push({
			candidate: candidate.version,
			existing: existing?.version ?? null,
			existing_key: existing?.entity_key ?? null,
		});
		return delegate(candidate, existing, ctx);
	};
}

const accept_all: CopyFilter = () => true;

const reject_v2: CopyFilter = (candidate) => candidate.version !== "v2";

const collect_events = (): { events: CopyProgressEvent[]; on_progress: (e: CopyProgressEvent) => void } => {
	const events: CopyProgressEvent[] = [];
	return { events, on_progress: (e) => events.push(e) };
};

/** All version-level events as sorted JSON strings — order-independent comparison. */
const version_stream = (events: CopyProgressEvent[]): string[] =>
	events
		.filter((e) => ["store_start", "version_copied", "version_skipped", "store_done"].includes(e.type))
		.map((e) => JSON.stringify(e))
		.toSorted();

// One fake remote-server pair per FILE (reset per test), per the fakes'
// shared-transport convention.
let d1: FakeD1HttpServer;
let s3: FakeS3Server;
let tmp_dirs: string[] = [];

const memory_dest = (): Backend => create_memory_backend();

const file_dest = async (): Promise<Backend> => {
	const dir = await make_tmp_dir("copy-filter-dest");
	tmp_dirs.push(dir);
	return create_file_backend({ base_path: dir });
};

const cloudflare_dest = (): Backend =>
	create_cloudflare_backend({
		d1: create_fake_d1([corpus_snapshots, corpus_observations]),
		r2: create_fake_r2(),
	});

const remote_dest = (): Backend =>
	create_remote_backend({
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
	});

type DestSpec = { name: string; make: () => Promise<Backend> };

const spec = (name: string, make: () => Promise<Backend> | Backend): DestSpec => ({
	name,
	make: async () => make(),
});

const memory_spec = spec("memory", memory_dest);
const file_spec = spec("file", file_dest);
const cloudflare_spec = spec("cloudflare-fake", cloudflare_dest);
const remote_spec = spec("remote-fake", remote_dest);

// Destinations whose copy() observation pass can run: the pass requires
// dest.apply_batch, which the remote backend lacks by design.
const obs_specs = [memory_spec, file_spec, cloudflare_spec];
const all_specs = [...obs_specs, remote_spec];

type Path = "batched" | "per-version";
const path_opts = (path: Path): Pick<CopyOpts, "batch"> => (path === "per-version" ? { batch: false } : {});

function for_each_dest_and_path(
	name: string,
	body: (dest: Backend, path: Path) => Promise<void>,
	specs: DestSpec[] = all_specs,
): void {
	for (const dest_spec of specs) {
		for (const path of ["batched", "per-version"] as const) {
			it(`${name} (${dest_spec.name} dest, ${path})`, async () => {
				await body(await dest_spec.make(), path);
			});
		}
	}
}

const case_existing_is_group_latest = async (dest: Backend, path: Path): Promise<void> => {
	const source = create_memory_backend();
	await seed(
		source,
		make_meta({ store_id: STORE, version: "a", data_key: "s/h-a", entity_key: "e1", created_at: at(1) }),
		enc("a"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "b", data_key: "s/h-b", entity_key: "e1", created_at: at(2) }),
		enc("b"),
	);
	await seed(source, make_meta({ store_id: STORE, version: "u", data_key: "s/h-u", created_at: at(3) }), enc("u"));
	await seed(
		dest,
		make_meta({ store_id: STORE, version: "dk", data_key: "s/h-dk", entity_key: "e1", created_at: at(4) }),
		enc("dk"),
	);
	await seed(dest, make_meta({ store_id: STORE, version: "du", data_key: "s/h-du", created_at: at(0) }), enc("du"));

	const calls: FilterCall[] = [];
	const result = await copy(source, dest, {
		...path_opts(path),
		filter: recording_filter(calls, accept_all),
	});
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	// Oldest-first visits; `existing` is the DEST latest of the candidate's
	// own group — keyed candidates never see the unkeyed latest and vice
	// versa.
	expect(calls).toEqual([
		{ candidate: "a", existing: "dk", existing_key: "e1" },
		{ candidate: "b", existing: "dk", existing_key: "e1" },
		{ candidate: "u", existing: "du", existing_key: null },
	]);

	expect(result.value.versions_copied).toBe(3);
	expect(result.value.versions_filtered).toBe(0);
	expect(result.value.versions_skipped).toBe(0);
};

const case_in_run_duplicates = async (dest: Backend, path: Path): Promise<void> => {
	const source = create_memory_backend();
	// A and A2 are a byte-identical re-ship under a new version id — same
	// content_hash, hence the same data_key, exactly like a deduplicating put
	// would produce.
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "A",
			data_key: "s/h1",
			content_hash: "h1",
			entity_key: "e1",
			created_at: at(1),
		}),
		enc("same"),
	);
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "A2",
			data_key: "s/h1",
			content_hash: "h1",
			entity_key: "e1",
			created_at: at(2),
		}),
		enc("same"),
	);
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "B",
			data_key: "s/h2",
			content_hash: "h2",
			entity_key: "e1",
			created_at: at(3),
		}),
		enc("different"),
	);

	const calls: FilterCall[] = [];
	const result = await copy(source, dest, {
		...path_opts(path),
		filter: recording_filter(calls, skip_unchanged),
	});
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	// Call order proves `existing` advanced: A2 sees the in-run accepted A
	// (same hash → filtered), B sees A and is accepted (hash differs).
	expect(calls).toEqual([
		{ candidate: "A", existing: null, existing_key: null },
		{ candidate: "A2", existing: "A", existing_key: "e1" },
		{ candidate: "B", existing: "A", existing_key: "e1" },
	]);

	expect(result.value.versions_copied).toBe(2);
	expect(result.value.versions_filtered).toBe(1);
	expect(result.value.versions_skipped).toBe(0);

	const dest_versions = (await collect(dest, STORE)).map((m) => m.version);
	expect(dest_versions).toEqual(["A", "B"]);

	const latest = await dest.metadata.get_latest(STORE, { entity_key: "e1" });
	expect(latest.ok).toBe(true);
	if (latest.ok) expect(latest.value.version).toBe("B");

	expect(await data_exists(dest, "s/h1")).toBe(true);
	expect(await data_exists(dest, "s/h2")).toBe(true);
};

const case_older_does_not_advance = async (dest: Backend, path: Path): Promise<void> => {
	const source = create_memory_backend();
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "old",
			data_key: "s/h-old",
			content_hash: "h-old",
			entity_key: "e1",
			created_at: at(1),
		}),
		enc("old"),
	);
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "newer",
			data_key: "s/h-newer",
			content_hash: "h-newer",
			entity_key: "e1",
			created_at: at(2),
		}),
		enc("newer"),
	);
	await seed(
		dest,
		make_meta({
			store_id: STORE,
			version: "dk",
			data_key: "s/h-dk",
			content_hash: "h-dk",
			entity_key: "e1",
			created_at: at(3),
		}),
		enc("dk"),
	);

	const calls: FilterCall[] = [];
	const result = await copy(source, dest, {
		...path_opts(path),
		filter: recording_filter(calls, accept_all),
	});
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	// Both candidates are older than the dest latest, so neither advances
	// `existing` — every call still sees dk.
	expect(calls).toEqual([
		{ candidate: "old", existing: "dk", existing_key: "e1" },
		{ candidate: "newer", existing: "dk", existing_key: "e1" },
	]);

	expect(result.value.versions_copied).toBe(2);
	const latest = await dest.metadata.get_latest(STORE, { entity_key: "e1" });
	expect(latest.ok).toBe(true);
	if (latest.ok) expect(latest.value.version).toBe("dk");
};

const case_filtered_not_transferred = async (dest: Backend, path: Path): Promise<void> => {
	const source = create_memory_backend();
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v1", data_key: "s/h1", content_hash: "h1", created_at: at(1) }),
		enc("1"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v2", data_key: "s/h2", content_hash: "h2", created_at: at(2) }),
		enc("22"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v3", data_key: "s/h3", content_hash: "h3", created_at: at(3) }),
		enc("333"),
	);

	const { events, on_progress } = collect_events();
	const result = await copy(source, dest, { ...path_opts(path), filter: reject_v2, on_progress });
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	expect(result.value.versions_copied).toBe(2);
	expect(result.value.versions_skipped).toBe(0);
	expect(result.value.versions_filtered).toBe(1);
	expect(result.value.data_objects_copied).toBe(2);

	const data_keys = events
		.filter((e): e is Extract<CopyProgressEvent, { type: "data_copied" }> => e.type === "data_copied")
		.map((e) => e.data_key)
		.toSorted();
	expect(data_keys).toEqual(["s/h1", "s/h3"]);

	expect(await data_exists(dest, "s/h1")).toBe(true);
	expect(await data_exists(dest, "s/h3")).toBe(true);
	expect(await data_exists(dest, "s/h2")).toBe(false);

	const skip_events = events.filter(
		(e): e is Extract<CopyProgressEvent, { type: "version_skipped" }> => e.type === "version_skipped",
	);
	expect(skip_events).toEqual([{ type: "version_skipped", store_id: STORE, version: "v2", reason: "filtered" }]);
};

const case_dry_run_parity = async (dest: Backend, path: Path): Promise<void> => {
	const source = create_memory_backend();
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v1", data_key: "s/h1", content_hash: "h1", created_at: at(1) }),
		enc("1"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v2", data_key: "s/h2", content_hash: "h2", created_at: at(2) }),
		enc("22"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v3", data_key: "s/h3", content_hash: "h3", created_at: at(3) }),
		enc("333"),
	);

	const dry = collect_events();
	const dry_result = await copy(source, dest, {
		...path_opts(path),
		filter: reject_v2,
		dry_run: true,
		on_progress: dry.on_progress,
	});
	expect(dry_result.ok).toBe(true);
	if (!dry_result.ok) return;

	// Dry-run writes nothing: no metadata, no blobs.
	expect(await collect(dest, STORE)).toEqual([]);
	expect(await data_exists(dest, "s/h1")).toBe(false);
	expect(await data_exists(dest, "s/h2")).toBe(false);
	expect(await data_exists(dest, "s/h3")).toBe(false);

	// Documented dry-run limitation: data-object/byte counts stay 0.
	expect(dry_result.value.data_objects_copied).toBe(0);
	expect(dry_result.value.bytes_copied).toBe(0);

	const real = collect_events();
	const real_result = await copy(source, dest, {
		...path_opts(path),
		filter: reject_v2,
		on_progress: real.on_progress,
	});
	expect(real_result.ok).toBe(true);
	if (!real_result.ok) return;

	// Version-level counts and the version-level event stream match the real
	// run exactly.
	expect(real_result.value.versions_copied).toBe(dry_result.value.versions_copied);
	expect(real_result.value.versions_skipped).toBe(dry_result.value.versions_skipped);
	expect(real_result.value.versions_filtered).toBe(dry_result.value.versions_filtered);
	expect(version_stream(real.events)).toEqual(version_stream(dry.events));

	expect(real_result.value.versions_copied).toBe(2);
	expect(real_result.value.versions_filtered).toBe(1);
	expect(real_result.value.data_objects_copied).toBe(2);
};

const case_observations_filtered = async (dest: Backend, path: Path): Promise<void> => {
	const source = create_memory_backend();
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v1", data_key: "s/h1", content_hash: "h1", created_at: at(1) }),
		enc("1"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v2", data_key: "s/h2", content_hash: "h2", created_at: at(2) }),
		enc("2"),
	);
	await put_observation(source, "obs_o0", STORE, "v1", "on v1");
	await put_observation(source, "obs_o1", STORE, "v2", "on v2");

	const { events, on_progress } = collect_events();
	const result = await copy(source, dest, {
		...path_opts(path),
		observations: true,
		filter: reject_v2,
		on_progress,
	});
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	// Observations of the filtered version are dropped (they would dangle at
	// the destination) and counted in `observations.filtered`.
	const obs = result.value.observations;
	expect(obs).toEqual({ copied: 1, skipped: 0, filtered: 1 });

	const store_done = events.find(
		(e): e is Extract<CopyProgressEvent, { type: "store_done" }> => e.type === "store_done",
	);
	expect(store_done?.observations).toEqual({ copied: 1, skipped: 0, filtered: 1 });

	expect(await observation_ids(dest, STORE)).toEqual(["obs_o0"]);
};

const case_filter_failure = async (dest: Backend, path: Path, style: "throw" | "reject"): Promise<void> => {
	// Pre-seed the destination so "dest equals pre-run state" is a real
	// comparison, not just "still empty".
	await seed(dest, make_meta({ store_id: STORE, version: "dp", data_key: "s/h-dp", created_at: at(0) }), enc("dp"));
	const before = await collect(dest, STORE);

	const source = create_memory_backend();
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v1", data_key: "s/h1", content_hash: "h1", created_at: at(1) }),
		enc("1"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v2", data_key: "s/h2", content_hash: "h2", created_at: at(2) }),
		enc("2"),
	);

	const marker = style === "throw" ? "boom-sync" : "boom-async";
	const filter: CopyFilter =
		style === "throw"
			? (): boolean => {
					throw new Error(marker);
				}
			: (): Promise<boolean> => Promise.reject(new Error(marker));

	const { events, on_progress } = collect_events();
	const result = await copy(source, dest, { ...path_opts(path), filter, on_progress });
	expect(result.ok).toBe(false);
	if (result.ok) return;

	expect(result.error.kind).toBe("storage_error");
	if (result.error.kind !== "storage_error") return;
	expect(result.error.operation).toBe("copy.filter");
	expect(result.error.cause.message).toContain(marker);

	// Nothing transferred or committed for the store.
	expect(events.some((e) => e.type === "data_copied")).toBe(false);
	expect(events.some((e) => e.type === "version_copied")).toBe(false);

	// The destination is byte-identical to its pre-run state.
	expect(await collect(dest, STORE)).toEqual(before);
	expect(await data_exists(dest, "s/h1")).toBe(false);
	expect(await data_exists(dest, "s/h2")).toBe(false);
};

const item_schema = z.object({ title: z.string(), fetched_at: z.string() });
type Item = z.infer<typeof item_schema>;
const item_def = define_store(STORE, json_codec(item_schema));
const json_bytes = (item: Item): Uint8Array => enc(JSON.stringify(item));

const case_volatile_field_filter = async (dest: Backend, path: Path): Promise<void> => {
	// The news-reader scenario: payloads share the semantic field (`title`)
	// but differ in a volatile one (`fetched_at`), so content hashes differ
	// and a hash rule alone can't dedup them.
	const source = create_memory_backend();
	await seed(
		dest,
		make_meta({
			store_id: STORE,
			version: "dk",
			data_key: "s/h-d0",
			content_hash: "h-d0",
			content_type: "application/json",
			entity_key: "e1",
			created_at: at(0),
		}),
		json_bytes({ title: "a", fetched_at: "t0" }),
	);
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "v1",
			data_key: "s/h-v1",
			content_hash: "h-v1",
			content_type: "application/json",
			entity_key: "e1",
			created_at: at(1),
		}),
		json_bytes({ title: "a", fetched_at: "t1" }),
	);
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "v2",
			data_key: "s/h-v2",
			content_hash: "h-v2",
			content_type: "application/json",
			entity_key: "e1",
			created_at: at(2),
		}),
		json_bytes({ title: "a", fetched_at: "t2" }),
	);
	await seed(
		source,
		make_meta({
			store_id: STORE,
			version: "v3",
			data_key: "s/h-v3",
			content_hash: "h-v3",
			content_type: "application/json",
			entity_key: "e1",
			created_at: at(3),
		}),
		json_bytes({ title: "b", fetched_at: "t3" }),
	);

	const volatile_filter: CopyFilter = async (candidate, existing, ctx) => {
		const source_store = create_store(ctx.source, item_def);
		const dest_store = create_store(ctx.dest, item_def);
		const cand = await source_store.get_by_meta(candidate);
		if (!cand.ok) throw new Error(`filter: candidate decode failed (${cand.error.kind})`);
		if (existing === undefined) return true;
		const ex = await dest_store.get_by_meta(existing);
		if (!ex.ok) throw new Error(`filter: existing decode failed (${ex.error.kind})`);
		return cand.value.data.title !== ex.value.data.title;
	};

	const result = await copy(source, dest, { ...path_opts(path), filter: volatile_filter });
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	// v1 and v2 re-ship the same title (already at dest as dk) — filtered; v3
	// carries new content — accepted.
	expect(result.value.versions_copied).toBe(1);
	expect(result.value.versions_filtered).toBe(2);

	const dest_versions = (await collect(dest, STORE)).map((m) => m.version);
	expect(dest_versions).toEqual(["dk", "v3"]);
};

const case_no_filter_shape = async (dest: Backend, path: Path, use_observations: boolean): Promise<void> => {
	const source = create_memory_backend();
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v1", data_key: "s/h1", content_hash: "h1", created_at: at(1) }),
		enc("1"),
	);
	await seed(
		source,
		make_meta({ store_id: STORE, version: "v2", data_key: "s/h2", content_hash: "h2", created_at: at(2) }),
		enc("2"),
	);
	if (use_observations) await put_observation(source, "obs_o0", STORE, "v1", "on v1");

	const { events, on_progress } = collect_events();
	const result = await copy(source, dest, {
		...path_opts(path),
		...(use_observations && { observations: true }),
		on_progress,
	});
	expect(result.ok).toBe(true);
	if (!result.ok) return;

	// The filter count keys are ABSENT (not zero) when no filter is set — the
	// byte-identical-to-0.11 contract.
	expect("versions_filtered" in result.value).toBe(false);
	if (use_observations) {
		const obs = result.value.observations;
		expect(obs).toEqual({ copied: 1, skipped: 0 });
		if (obs) expect("filtered" in obs).toBe(false);
	}

	for (const event of events) {
		expect(Object.hasOwn(event, "reason")).toBe(false);
		if (event.type === "store_done") {
			expect("versions_filtered" in event).toBe(false);
			if (event.observations) expect("filtered" in event.observations).toBe(false);
		}
	}

	expect(result.value.versions_copied).toBe(2);
	if (use_observations) expect(await observation_ids(dest, STORE)).toEqual(["obs_o0"]);
};

describe("copy() filter — integration", () => {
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

	for_each_dest_and_path("existing is the dest latest per entity; unkeyed excluded", case_existing_is_group_latest);
	for_each_dest_and_path("in-run duplicates collapse via skip_unchanged; existing advances", case_in_run_duplicates);
	for_each_dest_and_path("a candidate older than dest latest does not advance existing", case_older_does_not_advance);
	for_each_dest_and_path("filtered versions transfer no blob", case_filtered_not_transferred);
	for_each_dest_and_path("dry_run matches the real run and writes nothing", case_dry_run_parity);
	for_each_dest_and_path("observations of filtered versions are skipped", case_observations_filtered, obs_specs);
	for_each_dest_and_path("sync-throwing filter aborts the store", (dest, path) =>
		case_filter_failure(dest, path, "throw"),
	);
	for_each_dest_and_path("rejecting filter aborts the store", (dest, path) =>
		case_filter_failure(dest, path, "reject"),
	);
	for_each_dest_and_path("volatile-field filter compares payloads via ctx", case_volatile_field_filter);
	for_each_dest_and_path(
		"no filter — summary/events carry no filter keys",
		(dest, path) => case_no_filter_shape(dest, path, true),
		obs_specs,
	);
	for_each_dest_and_path(
		"no filter — remote dest summary/events carry no filter keys",
		(dest, path) => case_no_filter_shape(dest, path, false),
		[remote_spec],
	);
});
