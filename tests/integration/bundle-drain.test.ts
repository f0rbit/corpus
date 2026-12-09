/**
 * `drain()` integration tests (plan task 3.3 / AD-8).
 *
 * The memory transport drives every case; bundles come from the real
 * `build_bundle` (filled through a corpus transaction) and from
 * `write_fixture_bundle` (the corruption cases). Assertions compare
 * canonical listings (`serialize_meta` per snapshot, `observation_to_row`
 * → canonical JSON per observation) between the bundles' own backends
 * and the destination.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { create_memory_backend } from "../../backend/memory.js";
import { build_bundle } from "../../bundle/build.js";
import { drain, rejection_of } from "../../bundle/drain.js";
import { create_memory_transport, type MemoryTransport } from "../../bundle/memory-transport.js";
import { open_bundle } from "../../bundle/open.js";
import type { BundleTransport } from "../../bundle/transport.js";
import type { BundleRef, VerifiedBundle } from "../../bundle/types.js";
import { canonical_json } from "../../canonical-json.js";
import { serialize_meta } from "../../meta-json.js";
import {
	binary_codec,
	create_corpus,
	define_store,
	err,
	ok,
	type Backend,
	type CorpusError,
	type Result,
	type SnapshotMeta,
} from "../../index.js";
import { define_observation_type } from "../../observations/index.js";
import { observation_to_row } from "../../observations/storage.js";
import { data_path, flip_byte, write_fixture_bundle } from "../support/bundle-fixture.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const meta_schema = z.strictObject({});
const note_type = define_observation_type("note", z.object({ text: z.string() }));

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

type AnyBundle = VerifiedBundle<unknown>;
type Fill = (staging: Backend) => Promise<Result<unknown, CorpusError>>;

const unwrap = <T, E>(label: string, result: Result<T, E>): T => {
	if (result.ok) return result.value;
	throw new Error(`${label}: expected ok, got ${JSON.stringify(result.error)}`);
};

const unwrap_err = <T, E>(label: string, result: Result<T, E>): E => {
	if (!result.ok) return result.error;
	throw new Error(`${label}: expected an error, got ok`);
};

const fill_docs: Fill = (staging) => {
	const corpus = create_corpus()
		.with_backend(staging)
		.with_store(define_store("docs", binary_codec()))
		.with_observations([note_type])
		.build();
	return corpus.transaction(async (tx) => {
		const first = await tx.put(corpus.stores.docs, enc("doc-one"));
		if (!first.ok) return err(first.error);
		const second = await tx.put(corpus.stores.docs, enc("doc-two"));
		if (!second.ok) return err(second.error);
		for (const [id, version] of [
			["obs_1", first.value.version],
			["obs_2", second.value.version],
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

const fill_more: Fill = (staging) => {
	const corpus = create_corpus()
		.with_backend(staging)
		.with_store(define_store("more", binary_codec()))
		.with_observations([note_type])
		.build();
	return corpus.transaction(async (tx) => {
		const put = await tx.put(corpus.stores.more, enc("doc-three"));
		if (!put.ok) return err(put.error);
		const observe = await tx.observe(note_type, {
			id: "obs_3",
			content: { text: "obs_3" },
			source: { store_id: "more", version: put.value.version },
		});
		if (!observe.ok) return err(observe.error);
		return ok(undefined);
	});
};

const make_bundle = async (root: string, bundle_id: string, created_at: string, fill: Fill): Promise<AnyBundle> => {
	const built = unwrap(
		`build_bundle ${bundle_id}`,
		await build_bundle({ root, meta_schema, meta: {}, fill, clock: () => new Date(created_at), bundle_id }),
	);
	return unwrap(`open_bundle ${bundle_id}`, await open_bundle(built.root, { meta_schema }));
};

const store_ids_of = (bundle: AnyBundle): string[] =>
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

const observation_rows = async (backend: Backend): Promise<string[]> => {
	if (!backend.observations) throw new Error("expected an observations client");
	const rows: string[] = [];
	for await (const obs of backend.observations.query()) {
		rows.push(unwrap("canonical_json", canonical_json(observation_to_row(obs))));
	}
	return rows.toSorted();
};

const union_snapshot_listing = async (bundles: readonly AnyBundle[]): Promise<Record<string, unknown>> => {
	const out: Record<string, unknown> = {};
	for (const bundle of bundles) {
		Object.assign(out, await snapshot_listing(bundle.backend, store_ids_of(bundle)));
	}
	return out;
};

const union_observation_rows = async (bundles: readonly AnyBundle[]): Promise<string[]> =>
	(await Promise.all(bundles.map((bundle) => observation_rows(bundle.backend)))).flat().toSorted();

const send_root = async (transport: BundleTransport, root: string): Promise<BundleRef> => {
	const sent = await transport.send(root);
	return unwrap(`send ${root}`, sent);
};

const pending_refs = async (transport: BundleTransport): Promise<string[]> =>
	unwrap("list_pending", await transport.list_pending()).map(String);

const acked_outcomes = (transport: MemoryTransport): Record<string, unknown> => {
	const out: Record<string, unknown> = {};
	for (const [ref, outcome] of transport.acked) out[String(ref)] = outcome;
	return out;
};

/** Turns a dest fault on and off; while armed, the wrapped op fails. */
type Flag = { armed: boolean };

/** A dest whose `data.put` fails on the Nth call while `flag.armed`. */
const with_failing_put = (inner: Backend, flag: Flag, fail_on_call: number): Backend => {
	const state = { calls: 0 };
	return {
		...inner,
		data: {
			...inner.data,
			put: async (data_key: string, data: ReadableStream<Uint8Array> | Uint8Array) => {
				if (!flag.armed) return inner.data.put(data_key, data);
				state.calls += 1;
				if (state.calls < fail_on_call) return inner.data.put(data_key, data);
				return err({
					kind: "storage_error",
					cause: new Error(`data.put call ${String(state.calls)} failed`),
					operation: "test.data.put",
				});
			},
		},
	};
};

/** A dest whose `apply_batch` fails while `flag.armed`. */
const with_failing_batch = (inner: Backend, flag: Flag): Backend => ({
	...inner,
	apply_batch: async (ops) => {
		if (flag.armed) {
			return err({ kind: "storage_error", cause: new Error("apply_batch failed"), operation: "test.apply_batch" });
		}
		const batch = inner.apply_batch;
		if (!batch) throw new Error("with_failing_batch: inner backend has no apply_batch");
		return batch(ops);
	},
});

let tmp = "";

beforeEach(async () => {
	tmp = await make_tmp_dir("bundle-drain");
});

afterEach(async () => {
	await remove_tmp_dir(tmp);
});

describe("drain", () => {
	it("applies two valid bundles in list_pending order, acks both done, and lands the union on the dest", async () => {
		const b1 = await make_bundle(join(tmp, "b1"), "b1", "2026-01-01T01:00:00.000Z", fill_docs);
		const b2 = await make_bundle(join(tmp, "b2"), "b2", "2026-01-01T02:00:00.000Z", fill_more);
		const transport = create_memory_transport();
		await send_root(transport, b1.root);
		await send_root(transport, b2.root);
		const dest = create_memory_backend();

		const applied_order: string[] = [];
		const result = await drain(transport, dest, {
			open: { meta_schema },
			on_applied: async (bundle) => {
				applied_order.push(bundle.manifest.bundle_id);
				return ok(undefined);
			},
		});

		const summary = unwrap("drain", result);
		expect(applied_order).toEqual(["b1", "b2"]);
		expect(summary.applied.map((entry) => String(entry.ref))).toEqual(["b1", "b2"]);
		expect(summary.applied.map((entry) => entry.summary.bundle_id)).toEqual(["b1", "b2"]);
		expect(summary.rejected).toEqual([]);
		expect(acked_outcomes(transport)).toEqual({ b1: { kind: "done" }, b2: { kind: "done" } });
		expect(await pending_refs(transport)).toEqual([]);

		expect(await snapshot_listing(dest, ["docs", "more"])).toEqual(await union_snapshot_listing([b1, b2]));
		expect(await observation_rows(dest)).toEqual(await union_observation_rows([b1, b2]));
	});

	it("acks a blob-corrupt bundle rejected and still applies the next one", async () => {
		const fixture_dir = join(tmp, "corrupt");
		const fixture = await write_fixture_bundle(fixture_dir, {
			snapshots: [{ store_id: "docs", value: enc("payload") }],
		});
		await flip_byte(data_path(fixture_dir, "docs", fixture.snapshots[0]!.content_hash), 0);
		const good = await make_bundle(join(tmp, "b2"), "b2", "2026-01-02T00:00:00.000Z", fill_docs);
		const transport = create_memory_transport();
		const corrupt_ref = await send_root(transport, fixture_dir);
		await send_root(transport, good.root);
		const dest = create_memory_backend();

		const summary = unwrap("drain", await drain(transport, dest, { open: { meta_schema } }));

		expect(String(corrupt_ref)).toBe("fixture-1");
		expect(summary.rejected.map((entry) => String(entry.ref))).toEqual(["fixture-1"]);
		expect(summary.rejected[0]!.reason).toBe("blob_hash_mismatch");
		expect(summary.applied.map((entry) => String(entry.ref))).toEqual(["b2"]);

		const rejected_outcome = transport.acked.get(corrupt_ref);
		if (!rejected_outcome || rejected_outcome.kind !== "rejected") {
			throw new Error(`expected a rejected outcome for fixture-1, got ${JSON.stringify(rejected_outcome)}`);
		}
		expect(rejected_outcome.reason).toBe("blob_hash_mismatch");
		expect(rejected_outcome.message.length).toBeGreaterThan(0);
		expect(acked_outcomes(transport)["b2"]).toEqual({ kind: "done" });

		expect(await snapshot_listing(dest, ["docs"])).toEqual(await snapshot_listing(good.backend, ["docs"]));
		expect(await observation_rows(dest)).toEqual(await observation_rows(good.backend));
		expect(await pending_refs(transport)).toEqual([]);
	});

	it("stops on a transient dest data.put failure with no ack, and a cleared re-drain reaches the clean final state", async () => {
		const bundle = await make_bundle(join(tmp, "b1"), "b1", "2026-01-01T01:00:00.000Z", fill_docs);
		const transport = create_memory_transport();
		await send_root(transport, bundle.root);
		const dest = create_memory_backend();
		const flag: Flag = { armed: true };

		const failed = await drain(transport, with_failing_put(dest, flag, 2), { open: { meta_schema } });
		expect(unwrap_err("drain with failing put", failed).kind).toBe("storage_error");
		expect(transport.acked.size).toBe(0);
		expect(await pending_refs(transport)).toEqual(["b1"]);

		flag.armed = false;
		const resumed = unwrap("re-drain", await drain(transport, dest, { open: { meta_schema } }));
		expect(resumed.applied.map((entry) => String(entry.ref))).toEqual(["b1"]);

		const clean_transport = create_memory_transport();
		const clean_dest = create_memory_backend();
		await send_root(clean_transport, bundle.root);
		unwrap("clean drain", await drain(clean_transport, clean_dest, { open: { meta_schema } }));

		expect(await snapshot_listing(dest, ["docs"])).toEqual(await snapshot_listing(clean_dest, ["docs"]));
		expect(await observation_rows(dest)).toEqual(await observation_rows(clean_dest));
	});

	it("stops on a transient dest apply_batch failure with no ack, and a cleared re-drain reaches the clean final state", async () => {
		const bundle = await make_bundle(join(tmp, "b1"), "b1", "2026-01-01T01:00:00.000Z", fill_docs);
		const transport = create_memory_transport();
		await send_root(transport, bundle.root);
		const dest = create_memory_backend();
		const flag: Flag = { armed: true };

		const failed = await drain(transport, with_failing_batch(dest, flag), { open: { meta_schema } });
		expect(unwrap_err("drain with failing apply_batch", failed).kind).toBe("storage_error");
		expect(transport.acked.size).toBe(0);
		expect(await pending_refs(transport)).toEqual(["b1"]);

		flag.armed = false;
		const resumed = unwrap("re-drain", await drain(transport, dest, { open: { meta_schema } }));
		expect(resumed.applied.map((entry) => String(entry.ref))).toEqual(["b1"]);

		const clean_transport = create_memory_transport();
		const clean_dest = create_memory_backend();
		await send_root(clean_transport, bundle.root);
		unwrap("clean drain", await drain(clean_transport, clean_dest, { open: { meta_schema } }));

		expect(await snapshot_listing(dest, ["docs"])).toEqual(await snapshot_listing(clean_dest, ["docs"]));
		expect(await observation_rows(dest)).toEqual(await observation_rows(clean_dest));
	});

	it("stops on an on_applied error with no ack; a re-drain re-applies and re-runs the projection idempotently", async () => {
		const bundle = await make_bundle(join(tmp, "b1"), "b1", "2026-01-01T01:00:00.000Z", fill_docs);
		const transport = create_memory_transport();
		await send_root(transport, bundle.root);
		const dest = create_memory_backend();

		const hooks: string[] = [];
		const flag: Flag = { armed: true };
		const on_applied = async (verified: VerifiedBundle<unknown>): Promise<Result<void, { kind: "hook_failed" }>> => {
			hooks.push(verified.manifest.bundle_id);
			return flag.armed ? err({ kind: "hook_failed" }) : ok(undefined);
		};

		const failed = await drain(transport, dest, { open: { meta_schema }, on_applied });
		expect(unwrap_err("drain with failing hook", failed).kind).toBe("hook_failed");
		expect(hooks).toEqual(["b1"]);
		expect(transport.acked.size).toBe(0);
		expect(await pending_refs(transport)).toEqual(["b1"]);

		flag.armed = false;
		const resumed = unwrap("re-drain", await drain(transport, dest, { open: { meta_schema }, on_applied }));
		expect(hooks).toEqual(["b1", "b1"]);
		expect(resumed.applied.map((entry) => String(entry.ref))).toEqual(["b1"]);

		const stats = resumed.applied[0]!.summary.stores.docs!;
		expect(stats.versions_copied).toBe(0);
		expect(stats.versions_skipped).toBe(2);
		expect(stats.observations_copied).toBe(0);
		expect(stats.observations_skipped).toBe(2);
	});

	it("processes at most `limit` bundles, and rejects a bad limit before touching the transport", async () => {
		const b1 = await make_bundle(join(tmp, "b1"), "b1", "2026-01-01T01:00:00.000Z", fill_docs);
		const b2 = await make_bundle(join(tmp, "b2"), "b2", "2026-01-01T02:00:00.000Z", fill_more);
		const transport = create_memory_transport();
		await send_root(transport, b1.root);
		await send_root(transport, b2.root);
		const dest = create_memory_backend();

		const first = unwrap("limit 1", await drain(transport, dest, { open: { meta_schema }, limit: 1 }));
		expect(first.applied.map((entry) => String(entry.ref))).toEqual(["b1"]);
		expect(first.rejected).toEqual([]);
		expect(await pending_refs(transport)).toEqual(["b2"]);

		for (const bad_limit of [0, 1.5]) {
			const error = unwrap_err(
				`limit ${String(bad_limit)}`,
				await drain(transport, dest, { open: { meta_schema }, limit: bad_limit }),
			);
			expect(error.kind).toBe("invalid_config");
		}
		expect(await pending_refs(transport)).toEqual(["b2"]);
	});

	it("rejection_of maps only bundle_rejected to a rejection, over one instance per CorpusError kind", () => {
		const table: Record<CorpusError["kind"], CorpusError> = {
			not_found: { kind: "not_found", store_id: "s", version: "v" },
			already_exists: { kind: "already_exists", store_id: "s", version: "v" },
			storage_error: { kind: "storage_error", cause: new Error("boom"), operation: "op" },
			decode_error: { kind: "decode_error", cause: new Error("boom") },
			encode_error: { kind: "encode_error", cause: new Error("boom") },
			hash_mismatch: { kind: "hash_mismatch", expected: "a", actual: "b" },
			invalid_config: { kind: "invalid_config", message: "bad" },
			validation_error: { kind: "validation_error", cause: new Error("boom"), message: "bad" },
			observation_not_found: { kind: "observation_not_found", id: "obs_1" },
			transaction_aborted: { kind: "transaction_aborted", reason: "returned_err" },
			partial_commit: { kind: "partial_commit", ops_completed: 1, ops_failed: 1, cause: new Error("boom") },
			concurrent_modification: { kind: "concurrent_modification", store_id: "s", version: "v" },
			bundle_rejected: { kind: "bundle_rejected", reason: "digest_mismatch", message: "store s: digest mismatch" },
			bundle_not_found: { kind: "bundle_not_found", ref: "nope" },
		};
		const kinds: readonly CorpusError["kind"][] = [
			"not_found",
			"already_exists",
			"storage_error",
			"decode_error",
			"encode_error",
			"hash_mismatch",
			"invalid_config",
			"validation_error",
			"observation_not_found",
			"transaction_aborted",
			"partial_commit",
			"concurrent_modification",
			"bundle_rejected",
			"bundle_not_found",
		];
		for (const kind of kinds) {
			const error = table[kind];
			if (kind === "bundle_rejected") {
				expect(rejection_of(error)).toEqual({ reason: "digest_mismatch", message: "store s: digest mismatch" });
			} else {
				expect(rejection_of(error)).toBeNull();
			}
		}
	});

	it("stops with the transport's locate error and acks nothing", async () => {
		const bundle = await make_bundle(join(tmp, "b1"), "b1", "2026-01-01T01:00:00.000Z", fill_docs);
		const inner = create_memory_transport();
		await send_root(inner, bundle.root);
		const broken: BundleTransport = {
			...inner,
			locate: async () => err({ kind: "storage_error", cause: new Error("locate failed"), operation: "test.locate" }),
		};

		const error = unwrap_err(
			"drain with failing locate",
			await drain(broken, create_memory_backend(), { open: { meta_schema } }),
		);
		expect(error.kind).toBe("storage_error");
		expect(inner.acked.size).toBe(0);
		expect(await pending_refs(inner)).toEqual(["b1"]);
	});

	it("acks a bundle whose blob cannot be read rejected and completes with only rejections", async () => {
		const fixture_dir = join(tmp, "dir-blob");
		const fixture = await write_fixture_bundle(fixture_dir, {
			snapshots: [{ store_id: "docs", value: enc("payload") }],
		});
		const blob = data_path(fixture_dir, "docs", fixture.snapshots[0]!.content_hash);
		const transport = create_memory_transport();
		await send_root(transport, fixture_dir);

		await unlink(blob);
		await mkdir(blob);

		const summary = unwrap("drain", await drain(transport, create_memory_backend(), { open: { meta_schema } }));
		expect(summary.applied).toEqual([]);
		expect(summary.rejected).toHaveLength(1);
		expect(summary.rejected[0]!.reason).toBe("blob_missing");
		expect(summary.rejected[0]!.message.length).toBeGreaterThan(0);
		expect(transport.acked.size).toBe(1);
		expect(await pending_refs(transport)).toEqual([]);
	});

	it("stops without acking when a blob read fails for a non-structural reason (EACCES)", async () => {
		const fixture_dir = join(tmp, "locked-blob");
		const fixture = await write_fixture_bundle(fixture_dir, {
			snapshots: [{ store_id: "docs", value: enc("payload") }],
		});
		const blob = data_path(fixture_dir, "docs", fixture.snapshots[0]!.content_hash);
		const transport = create_memory_transport();
		await send_root(transport, fixture_dir);

		await chmod(blob, 0o000);
		try {
			if (process.getuid?.() === 0) return; // root ignores file modes
			const error = unwrap_err("drain", await drain(transport, create_memory_backend(), { open: { meta_schema } }));
			expect(error.kind).toBe("storage_error");
			expect(transport.acked.size).toBe(0);
			expect(await pending_refs(transport)).toHaveLength(1);
		} finally {
			await chmod(blob, 0o644);
		}
	});
});
