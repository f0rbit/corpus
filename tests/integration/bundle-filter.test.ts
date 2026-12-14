/**
 * `apply_bundle` / `drain` filter integration tests (plan task 1.2 / AD-3,
 * AD-4, AD-6): the bundle-side filter surface.
 *
 * Bundles are built through the real `build_bundle` and verified through
 * the real `open_bundle`, mirroring `bundle-apply.test.ts` /
 * `bundle-drain.test.ts` setups. Assertions cover:
 * - `StoreApplyStats.versions_filtered` is reported per store only when a
 *   filter is set (absent — not `undefined` — otherwise)
 * - `drain` forwards `opts.apply.filter` to `apply_bundle`
 * - a throwing OR rejecting filter aborts with `storage_error`
 *   (`operation: "copy.filter"`): `apply_bundle` commits nothing; `drain`
 *   stops with no ack, so the bundle stays pending in neither `applied`
 *   nor `rejected`
 * - the gc-resurrection guard: with a newer version already at the dest in
 *   every entity group, replaying an older bundle through a
 *   "newer-than-existing" filter lands nothing
 *
 * The main filter assertions run on BOTH commit paths (batched default and
 * `batch: false`).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { create_memory_backend } from "../../backend/memory.js";
import { apply_bundle, build_bundle, open_bundle } from "../../bundle.js";
import { drain } from "../../bundle/drain.js";
import { create_memory_transport, type MemoryTransport } from "../../bundle/memory-transport.js";
import type { ApplySummary, StoreApplyStats, VerifiedBundle } from "../../bundle/types.js";
import { type CopyFilter } from "../../copy.js";
import { binary_codec, create_corpus, define_store, err, ok } from "../../index.js";
import type { Backend, CorpusError, Result, SnapshotMeta } from "../../types.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const meta_schema = z.strictObject({});

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

type Fill = (staging: Backend) => Promise<Result<unknown, CorpusError>>;

const unwrap = <T>(result: Result<T, CorpusError>, what: string): T => {
	if (!result.ok) throw new Error(`${what}: expected ok, got ${result.error.kind}`);
	return result.value;
};

const unwrap_err = <T>(result: Result<T, CorpusError>, what: string): CorpusError => {
	if (result.ok) throw new Error(`${what}: expected an error, got ok`);
	return result.error;
};

/** The `operation` of a `storage_error` result — the AD-6 `copy.filter` check. */
const storage_operation = (result: Result<unknown, CorpusError>): string => {
	const error = unwrap_err(result, "storage_operation");
	if (error.kind !== "storage_error") throw new Error(`expected storage_error, got ${error.kind}`);
	return error.operation;
};

/**
 * Five versions across two stores: docs carries entity `a` twice, entity
 * `b` once, and one unkeyed version; notes carries one unkeyed version.
 * `prefix` keeps the two bundles' contents (and therefore versions) disjoint.
 */
const make_entity_fill =
	(prefix: string): Fill =>
	async (staging) => {
		const corpus = create_corpus()
			.with_backend(staging)
			.with_store(define_store("docs", binary_codec()))
			.with_store(define_store("notes", binary_codec()))
			.build();
		return corpus.transaction(async (tx) => {
			const doc = (text: string, entity?: string) =>
				tx.put(corpus.stores.docs, enc(text), entity === undefined ? {} : { entity_key: entity });
			const first = await doc(`${prefix}-a-1`, "a");
			if (!first.ok) return err(first.error);
			const second = await doc(`${prefix}-a-2`, "a");
			if (!second.ok) return err(second.error);
			const third = await doc(`${prefix}-b`, "b");
			if (!third.ok) return err(third.error);
			const fourth = await doc(`${prefix}-u`);
			if (!fourth.ok) return err(fourth.error);
			const note = await tx.put(corpus.stores.notes, enc(`${prefix}-note`));
			if (!note.ok) return err(note.error);
			return ok(undefined);
		});
	};

let tmp = "";

const build_and_open = async (name: string, fill: Fill): Promise<VerifiedBundle<unknown>> => {
	const root = join(tmp, name);
	unwrap(await build_bundle({ root, meta_schema, meta: {}, fill, bundle_id: name }), `build_bundle ${name}`);
	return unwrap(await open_bundle(root, { meta_schema }), `open_bundle ${name}`);
};

const collect_metas = async (backend: Backend, store_id: string): Promise<SnapshotMeta[]> => {
	const out: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta);
	return out;
};

const stat_of = (summary: ApplySummary, store_id: string): StoreApplyStats => {
	const stats = summary.stores[store_id];
	if (!stats) throw new Error(`summary has no stats for store ${store_id}`);
	return stats;
};

const send_root = async (transport: MemoryTransport, root: string): Promise<void> => {
	unwrap(await transport.send(root), `send ${root}`);
};

const pending_refs = async (transport: MemoryTransport): Promise<string[]> =>
	unwrap(await transport.list_pending(), "list_pending").map(String);

/** Rejects exactly the keyed-`a` candidates; keeps `b`, unkeyed, everything else. */
const reject_a: CopyFilter = (candidate) => candidate.entity_key !== "a";

/** Accepts only candidates strictly newer than the dest's latest in their group. */
const newer_than: CopyFilter = (candidate, existing) =>
	existing === undefined || candidate.created_at > existing.created_at;

beforeEach(async () => {
	tmp = await make_tmp_dir("bundle-filter");
});

afterEach(async () => {
	await remove_tmp_dir(tmp);
});

describe("apply_bundle filter", () => {
	it("reports versions_filtered per store when a filter is set, on both commit paths", async () => {
		const bundle = await build_and_open("filtered", make_entity_fill("f"));
		for (const opts of [{}, { batch: false }]) {
			const dest = create_memory_backend();

			const summary = unwrap(await apply_bundle(bundle, dest, { ...opts, filter: reject_a }), "apply");

			expect(stat_of(summary, "docs")).toEqual({
				versions_copied: 2,
				versions_skipped: 0,
				versions_filtered: 2,
				observations_copied: 0,
				observations_skipped: 0,
			});
			expect(stat_of(summary, "notes")).toEqual({
				versions_copied: 1,
				versions_skipped: 0,
				versions_filtered: 0,
				observations_copied: 0,
				observations_skipped: 0,
			});
			expect(summary.data_objects_copied).toBe(3);
			expect(summary.bytes_copied).toBe(enc("f-b").length + enc("f-u").length + enc("f-note").length);

			const docs = await collect_metas(dest, "docs");
			expect(docs).toHaveLength(2);
			expect(docs.every((meta) => meta.entity_key !== "a")).toBe(true);
			expect(await collect_metas(dest, "notes")).toHaveLength(1);
		}
	});

	it("omits versions_filtered from every store's stats when no filter is set", async () => {
		const bundle = await build_and_open("plain", make_entity_fill("p"));
		const dest = create_memory_backend();

		const summary = unwrap(await apply_bundle(bundle, dest), "apply");

		expect(stat_of(summary, "docs")).toEqual({
			versions_copied: 4,
			versions_skipped: 0,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect(stat_of(summary, "notes")).toEqual({
			versions_copied: 1,
			versions_skipped: 0,
			observations_copied: 0,
			observations_skipped: 0,
		});
		for (const stats of Object.values(summary.stores)) {
			expect("versions_filtered" in stats).toBe(false);
		}
		expect(await collect_metas(dest, "docs")).toHaveLength(4);
	});

	it("aborts with storage_error (copy.filter) and commits nothing when the filter throws", async () => {
		const bundle = await build_and_open("abort", make_entity_fill("ab"));
		const dest = create_memory_backend();

		const result = await apply_bundle(bundle, dest, {
			filter: () => {
				throw new Error("boom");
			},
		});

		expect(storage_operation(result)).toBe("copy.filter");
		expect(await collect_metas(dest, "docs")).toEqual([]);
		expect(await collect_metas(dest, "notes")).toEqual([]);
	});

	it("replaying an older bundle with a newer-than-existing filter resurrects nothing", async () => {
		const old_bundle = await build_and_open("old", make_entity_fill("old"));
		const new_bundle = await build_and_open("new", make_entity_fill("new"));
		const dest = create_memory_backend();
		unwrap(await apply_bundle(new_bundle, dest), "apply new");

		const replay = unwrap(await apply_bundle(old_bundle, dest, { filter: newer_than }), "replay old");

		expect(stat_of(replay, "docs")).toEqual({
			versions_copied: 0,
			versions_skipped: 0,
			versions_filtered: 4,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect(stat_of(replay, "notes")).toEqual({
			versions_copied: 0,
			versions_skipped: 0,
			versions_filtered: 1,
			observations_copied: 0,
			observations_skipped: 0,
		});
		expect(replay.data_objects_copied).toBe(0);

		const listing = async (backend: Backend) => ({
			docs: (await collect_metas(backend, "docs")).map((meta) => meta.version).toSorted(),
			notes: (await collect_metas(backend, "notes")).map((meta) => meta.version).toSorted(),
		});
		expect(await listing(dest)).toEqual(await listing(new_bundle.backend));
	});
});

describe("drain filter", () => {
	it("forwards apply.filter to apply_bundle", async () => {
		const bundle = await build_and_open("drainf", make_entity_fill("d"));
		const transport = create_memory_transport();
		await send_root(transport, bundle.root);
		const dest = create_memory_backend();

		const summary = unwrap(
			await drain(transport, dest, { open: { meta_schema }, apply: { filter: reject_a } }),
			"drain",
		);

		expect(summary.applied.map((entry) => String(entry.ref))).toEqual([bundle.manifest.bundle_id]);
		expect(summary.rejected).toEqual([]);
		const stats = summary.applied[0]!.summary.stores.docs;
		if (!stats) throw new Error("drain summary has no stats for docs");
		expect(stats).toEqual({
			versions_copied: 2,
			versions_skipped: 0,
			versions_filtered: 2,
			observations_copied: 0,
			observations_skipped: 0,
		});
		const docs = await collect_metas(dest, "docs");
		expect(docs).toHaveLength(2);
		expect(docs.every((meta) => meta.entity_key !== "a")).toBe(true);
		expect(await pending_refs(transport)).toEqual([]);
	});

	it("stops with storage_error (copy.filter) and no ack when the filter throws or rejects", async () => {
		const bundle = await build_and_open("throwing", make_entity_fill("t"));

		const sync_transport = create_memory_transport();
		await send_root(sync_transport, bundle.root);
		const sync_dest = create_memory_backend();
		const sync_failed = await drain(sync_transport, sync_dest, {
			open: { meta_schema },
			apply: {
				filter: () => {
					throw new Error("boom");
				},
			},
		});
		expect(storage_operation(sync_failed)).toBe("copy.filter");
		expect(sync_transport.acked.size).toBe(0);
		expect(await pending_refs(sync_transport)).toEqual([bundle.manifest.bundle_id]);
		expect(await collect_metas(sync_dest, "docs")).toEqual([]);
		expect(await collect_metas(sync_dest, "notes")).toEqual([]);

		const async_transport = create_memory_transport();
		await send_root(async_transport, bundle.root);
		const async_dest = create_memory_backend();
		const async_failed = await drain(async_transport, async_dest, {
			open: { meta_schema },
			apply: {
				filter: async () => {
					throw new Error("async boom");
				},
			},
		});
		expect(storage_operation(async_failed)).toBe("copy.filter");
		expect(async_transport.acked.size).toBe(0);
		expect(await pending_refs(async_transport)).toEqual([bundle.manifest.bundle_id]);
	});
});
