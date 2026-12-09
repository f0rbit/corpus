/**
 * `apply_bundle` integration tests (plan task 2.4 / AD-8, AD-12, AD-13).
 *
 * Bundles are built through the real `build_bundle` and verified through
 * the real `open_bundle`; assertions compare canonical listings
 * (`serialize_meta` per snapshot, `observation_to_row` → canonical JSON per
 * observation) between the bundle backend and the destination.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { create_file_backend } from "../../backend/file.js";
import { create_layered_backend } from "../../backend/layered.js";
import { create_memory_backend } from "../../backend/memory.js";
import { apply_bundle, build_bundle, open_bundle } from "../../bundle.js";
import type { ApplySummary } from "../../bundle/types.js";
import { canonical_json } from "../../canonical-json.js";
import type { CopyProgressEvent } from "../../copy.js";
import { binary_codec, create_corpus, define_store, err, ok } from "../../index.js";
import { define_observation_type } from "../../observations/index.js";
import { observation_to_row } from "../../observations/storage.js";
import { serialize_meta } from "../../meta-json.js";
import type { Backend, CorpusError, Result, SnapshotMeta } from "../../types.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const meta_schema = z.object({ label: z.string() });
const note_type = define_observation_type("note", z.object({ text: z.string() }));

let tmp = "";

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

const unwrap = <T>(result: Result<T, CorpusError>, what: string): T => {
	if (!result.ok) throw new Error(`${what}: expected ok, got ${result.error.kind}`);
	return result.value;
};

const error_kind = (result: Result<unknown, CorpusError>): string => {
	if (result.ok) throw new Error("expected an error, got ok");
	return result.error.kind;
};

const expect_kind = (result: Result<unknown, CorpusError>, kind: CorpusError["kind"]): void => {
	if (result.ok) throw new Error(`expected ${kind}, got ok`);
	expect(result.error.kind).toBe(kind);
};

type Fill = (staging: Backend) => Promise<Result<unknown, CorpusError>>;

const build_and_open = async (name: string, fill: Fill) => {
	const root = join(tmp, name);
	unwrap(await build_bundle({ root, meta_schema, meta: { label: name }, fill }), `build_bundle ${name}`);
	return unwrap(await open_bundle(root, { meta_schema }), `open_bundle ${name}`);
};

const fill_main: Fill = async (staging) => {
	const corpus = create_corpus()
		.with_backend(staging)
		.with_store(define_store("docs", binary_codec()))
		.with_store(define_store("notes", binary_codec()))
		.with_observations([note_type])
		.build();
	return corpus.transaction(async (tx) => {
		const d1 = await tx.put(corpus.stores.docs, enc("doc-1"));
		if (!d1.ok) return err(d1.error);
		const d2 = await tx.put(corpus.stores.docs, enc("doc-2"));
		if (!d2.ok) return err(d2.error);
		const n1 = await tx.put(corpus.stores.notes, enc("note-1"));
		if (!n1.ok) return err(n1.error);
		for (const [id, version] of [
			["obs_1", d1.value.version],
			["obs_2", d2.value.version],
		] as const) {
			const put = await tx.observe(note_type, {
				id,
				content: { text: id },
				source: { store_id: "docs", version },
			});
			if (!put.ok) return err(put.error);
		}
		return ok(undefined);
	});
};

const fill_annotations: Fill = async (staging) => {
	const corpus = create_corpus().with_backend(staging).with_observations([note_type]).build();
	return corpus.transaction(async (tx) => {
		for (const id of ["obs_1", "obs_2", "obs_3"]) {
			const put = await tx.observe(note_type, {
				id,
				content: { text: id },
				source: { store_id: "s", version: "v0" },
			});
			if (!put.ok) return err(put.error);
		}
		return ok(undefined);
	});
};

const fill_snapshots_only: Fill = async (staging) => {
	const corpus = create_corpus().with_backend(staging).with_store(define_store("only", binary_codec())).build();
	return corpus.transaction(async (tx) => {
		const put = await tx.put(corpus.stores.only, enc("one"));
		if (!put.ok) return err(put.error);
		return ok(undefined);
	});
};

const available_of = (bundle: {
	manifest: { stores: Record<string, unknown>; observations: { source_stores: string[] } };
}): string[] =>
	[...new Set([...Object.keys(bundle.manifest.stores), ...bundle.manifest.observations.source_stores])].toSorted();

const collect_metas = async (backend: Backend, store_id: string): Promise<SnapshotMeta[]> => {
	const out: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta);
	return out.toSorted((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
};

const snapshot_listing = async (backend: Backend, store_ids: readonly string[]): Promise<Record<string, unknown>> => {
	const out: Record<string, unknown> = {};
	for (const store_id of store_ids) {
		out[store_id] = (await collect_metas(backend, store_id)).map(serialize_meta);
	}
	return out;
};

const observation_listing = async (backend: Backend): Promise<unknown[]> => {
	if (!backend.observations) throw new Error("expected an observations client");
	const rows = [];
	for await (const obs of backend.observations.query()) rows.push(observation_to_row(obs));
	return rows
		.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.map((row) => unwrap(canonical_json(row), "canonical_json"));
};

const expect_listings_equal = async (bundle: Awaited<ReturnType<typeof build_and_open>>, dest: Backend) => {
	const ids = available_of(bundle);
	expect(await snapshot_listing(dest, ids)).toEqual(await snapshot_listing(bundle.backend, ids));
	expect(await observation_listing(dest)).toEqual(await observation_listing(bundle.backend));
};

const store_stats = (summary: ApplySummary, store_id: string) =>
	summary.stores[store_id] ?? {
		versions_copied: -1,
		versions_skipped: -1,
		observations_copied: -1,
		observations_skipped: -1,
	};

beforeEach(async () => {
	tmp = await make_tmp_dir("bundle-apply");
});

afterEach(async () => {
	await remove_tmp_dir(tmp);
});

describe("apply_bundle", () => {
	it("applies to a memory destination with fidelity, and reports per-store counts", async () => {
		const bundle = await build_and_open("fidelity", fill_main);
		const dest = create_memory_backend();

		const summary = unwrap(await apply_bundle(bundle, dest), "apply");

		expect(summary.bundle_id).toBe(bundle.manifest.bundle_id);
		expect(store_stats(summary, "docs")).toEqual({
			versions_copied: 2,
			versions_skipped: 0,
			observations_copied: 2,
			observations_skipped: 0,
		});
		expect(store_stats(summary, "notes")).toEqual({
			versions_copied: 1,
			versions_skipped: 0,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect(summary.data_objects_copied).toBe(3);
		expect(summary.bytes_copied).toBe("doc-1".length + "doc-2".length + "note-1".length);
		await expect_listings_equal(bundle, dest);
	});

	it("is idempotent: a second apply copies nothing and skips everything", async () => {
		const bundle = await build_and_open("idempotent", fill_main);
		const dest = create_memory_backend();
		unwrap(await apply_bundle(bundle, dest), "first apply");

		const second = unwrap(await apply_bundle(bundle, dest), "second apply");

		expect(store_stats(second, "docs")).toEqual({
			versions_copied: 0,
			versions_skipped: 2,
			observations_copied: 0,
			observations_skipped: 2,
		});
		expect(store_stats(second, "notes")).toEqual({
			versions_copied: 0,
			versions_skipped: 1,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect(second.data_objects_copied).toBe(0);
		expect(second.bytes_copied).toBe(0);
		await expect_listings_equal(bundle, dest);
	});

	it("reaches identical canonical listings through memory, file and layered destinations", async () => {
		const bundle = await build_and_open("parity", fill_main);
		const cache = create_memory_backend();
		const file_layer = create_file_backend({ base_path: join(tmp, "parity-layered") });
		const layered = create_layered_backend({ read: [file_layer], write: [cache, file_layer] });
		const dests = [create_memory_backend(), create_file_backend({ base_path: join(tmp, "parity-file") }), layered];
		const ids = available_of(bundle);
		const expected_snapshots = await snapshot_listing(bundle.backend, ids);
		const expected_observations = await observation_listing(bundle.backend);

		for (const dest of dests) {
			unwrap(await apply_bundle(bundle, dest), "apply");
			expect(await snapshot_listing(dest, ids)).toEqual(expected_snapshots);
			expect(await observation_listing(dest)).toEqual(expected_observations);
		}
	});

	it("applies an annotation-only bundle (observations about a store with no snapshots)", async () => {
		const bundle = await build_and_open("annotations", fill_annotations);
		expect(Object.keys(bundle.manifest.stores)).toEqual([]);
		expect(bundle.manifest.observations.source_stores).toEqual(["s"]);
		const dest = create_memory_backend();

		const summary = unwrap(await apply_bundle(bundle, dest), "apply");

		expect(store_stats(summary, "s")).toEqual({
			versions_copied: 0,
			versions_skipped: 0,
			observations_copied: 3,
			observations_skipped: 0,
		});
		await expect_listings_equal(bundle, dest);
	});

	it("fails with invalid_config against a destination without apply_batch when observations are bundled, writes nothing, and still applies a snapshot-only bundle", async () => {
		const observations_bundle = await build_and_open("no-batch-obs", fill_main);
		const mem = create_memory_backend();
		const dest: Backend = { ...mem, apply_batch: undefined };

		const rejected = await apply_bundle(observations_bundle, dest);
		expect(error_kind(rejected)).toBe("invalid_config");
		for (const store_id of available_of(observations_bundle)) {
			expect(await collect_metas(dest, store_id)).toEqual([]);
		}
		expect(await observation_listing(dest)).toEqual([]);

		const snapshots_bundle = await build_and_open("no-batch-snap", fill_snapshots_only);
		const summary = unwrap(await apply_bundle(snapshots_bundle, dest), "snapshot-only apply");
		expect(store_stats(summary, "only")).toEqual({
			versions_copied: 1,
			versions_skipped: 0,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect((await collect_metas(dest, "only")).length).toBe(1);
	});

	it("rejects a stray store in opts.stores with invalid_config, and applies a valid subset", async () => {
		const bundle = await build_and_open("stray", fill_main);
		const dest = create_memory_backend();

		expect_kind(await apply_bundle(bundle, dest, { stores: ["docs", "nope"] }), "invalid_config");
		expect_kind(await apply_bundle(bundle, create_memory_backend(), { stores: ["nope"] }), "invalid_config");

		const subset = unwrap(await apply_bundle(bundle, dest, { stores: ["notes"] }), "subset apply");
		expect(store_stats(subset, "notes")).toEqual({
			versions_copied: 1,
			versions_skipped: 0,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect("docs" in subset.stores).toBe(false);
		expect((await collect_metas(dest, "docs")).length).toBe(0);
		expect((await collect_metas(dest, "notes")).length).toBe(1);
	});

	it("forwards every copy() progress event to opts.on_progress", async () => {
		const bundle = await build_and_open("progress", fill_main);
		const events: CopyProgressEvent[] = [];

		unwrap(
			await apply_bundle(bundle, create_memory_backend(), { on_progress: (event) => events.push(event) }),
			"apply",
		);

		expect(events.some((event) => event.type === "store_start" && event.store_id === "docs")).toBe(true);
		expect(events.some((event) => event.type === "store_done" && event.store_id === "docs")).toBe(true);
		expect(events.some((event) => event.type === "store_done" && event.store_id === "notes")).toBe(true);
		expect(events.filter((event) => event.type === "version_copied")).toHaveLength(3);
		expect(events.some((event) => event.type === "data_copied")).toBe(true);
	});

	it("rejects a hand-built bundle at the type level (missing VerifiedBundle brand)", async () => {
		const bundle = await build_and_open("brand", fill_main);
		const hand_built = { root: bundle.root, manifest: bundle.manifest, backend: bundle.backend };

		// @ts-expect-error — a hand-built { root, manifest, backend } lacks VerifiedBundle's verification brand
		const applied = await apply_bundle(hand_built, create_memory_backend());
		expect(applied.ok).toBe(true);
	});
});
