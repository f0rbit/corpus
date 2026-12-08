/**
 * Integration tests for `copy()` (copy.ts, plan task 3.1) against real
 * backends: file → file, and remote-fake → file using the phase-2 D1-HTTP /
 * S3 fakes (same fakes as tests/integration/remote-backend.test.ts).
 *
 * Seeded data keys stay in the default `${store_id}/${content_hash}` shape.
 * The file backend sanitises `/` → `_` when mapping a data_key to a file
 * name, so an exotic custom `data_key_fn` layout could alias two distinct
 * source keys; the backend rejects the second put (tests/integration/
 * file-concurrency.test.ts) and `copy()` surfaces that error. Not exercised
 * here on purpose; the default layout never collides.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { copy, type CopyProgressEvent } from "../../copy.js";
import { canonical_json } from "../../canonical-json.js";
import { create_file_backend } from "../../backend/file.js";
import { create_layered_backend } from "../../backend/layered.js";
import { create_memory_backend } from "../../backend/memory.js";
import { create_remote_backend } from "../../backend/remote.js";
import { corpus_snapshots } from "../../schema.js";
import { create_fake_d1_http, type FakeD1HttpServer } from "../fakes/d1-http.js";
import { create_fake_s3, type FakeS3Server } from "../fakes/s3.js";
import { err, type Backend, type MetadataClient, type SnapshotMeta } from "../../types.js";
import { define_observation_type } from "../../observations/index.js";
import { observation_to_row } from "../../observations/storage.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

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

async function bytes_at(backend: Backend, data_key: string): Promise<Uint8Array> {
	const got = await backend.data.get(data_key);
	if (!got.ok) throw new Error(`expected data at ${data_key} (${got.error.kind})`);
	return got.value.bytes();
}

function per_version_dest(backend: Backend): Backend {
	return { ...backend, apply_batch: undefined };
}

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

async function get_observation(backend: Backend, id: string) {
	if (!backend.observations) throw new Error("expected an observations client");
	const got = await backend.observations.get(id);
	if (!got.ok) throw new Error(`expected observation ${id} (${got.error.kind})`);
	return got.value;
}

async function canonical_observations(backend: Backend, store_id: string): Promise<Map<string, string>> {
	if (!backend.observations) throw new Error("expected an observations client");
	const rows = new Map<string, string>();
	for await (const obs of backend.observations.query({ source_store: store_id })) {
		const canon = canonical_json(observation_to_row(obs));
		if (!canon.ok) {
			const message = "message" in canon.error ? (canon.error.message ?? canon.error.kind) : canon.error.kind;
			throw new Error(`canonical_json failed: ${message}`);
		}
		rows.set(obs.id, canon.value);
	}
	return rows;
}

async function observation_ids(backend: Backend, store_id: string): Promise<string[]> {
	return [...(await canonical_observations(backend, store_id)).keys()].toSorted();
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("copy() — integration", () => {
	let src_dir = "";
	let dest_dir = "";

	beforeEach(async () => {
		src_dir = await make_tmp_dir("copy-src");
		dest_dir = await make_tmp_dir("copy-dest");
	});

	afterEach(async () => {
		await remove_tmp_dir(src_dir);
		await remove_tmp_dir(dest_dir);
	});

	it("clones a store's versions + data verbatim, file → file", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest = create_file_backend({ base_path: dest_dir });

		const bytes_a = new TextEncoder().encode("hello-a");
		const bytes_b = new TextEncoder().encode("hello-b");
		await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), bytes_a);
		await seed(source, make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }), bytes_b);

		const result = await copy(source, dest);
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		expect(result.value).toEqual({
			stores: ["docs"],
			versions_copied: 2,
			versions_skipped: 0,
			data_objects_copied: 2,
			data_objects_skipped: 0,
			bytes_copied: bytes_a.byteLength + bytes_b.byteLength,
			dry_run: false,
		});

		const source_metas = await collect(source, "docs");
		const dest_metas = await collect(dest, "docs");
		expect(dest_metas).toEqual(source_metas);

		expect(await bytes_at(dest, "docs/hash-v1")).toEqual(bytes_a);
		expect(await bytes_at(dest, "docs/hash-v2")).toEqual(bytes_b);
	});

	it("second run is a no-op — hash-skip idempotency", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest = create_file_backend({ base_path: dest_dir });

		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }),
			new TextEncoder().encode("a"),
		);
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }),
			new TextEncoder().encode("b"),
		);

		const first = await copy(source, dest);
		expect(first.ok).toBe(true);

		const second = await copy(source, dest);
		expect(second.ok).toBe(true);
		if (!second.ok) return;

		// Both versions are skipped at the metadata level, so dest.data is never
		// even queried the second time around — data_objects_skipped stays 0
		// (distinct from data_objects_copied/skipped, which only count versions
		// whose metadata was a miss at dest; see copy.ts's copy_version).
		expect(second.value).toEqual({
			stores: ["docs"],
			versions_copied: 0,
			versions_skipped: 2,
			data_objects_copied: 0,
			data_objects_skipped: 0,
			bytes_copied: 0,
			dry_run: false,
		});
	});

	it("filters by store id and by tags", async () => {
		const source = create_file_backend({ base_path: src_dir });

		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1", tags: ["published"] }),
			new TextEncoder().encode("a"),
		);
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2", tags: ["draft"] }),
			new TextEncoder().encode("b"),
		);
		await seed(
			source,
			make_meta({ store_id: "notes", version: "v1", data_key: "notes/hash-v1" }),
			new TextEncoder().encode("c"),
		);

		const dest = create_file_backend({ base_path: dest_dir });
		const store_filtered = await copy(source, dest, { stores: ["docs"] });
		expect(store_filtered.ok).toBe(true);
		if (!store_filtered.ok) return;
		expect(store_filtered.value.stores).toEqual(["docs"]);
		expect(store_filtered.value.versions_copied).toBe(2);
		expect(await collect(dest, "notes")).toHaveLength(0);

		await remove_tmp_dir(dest_dir);
		const dest2 = create_file_backend({ base_path: dest_dir });
		const tag_filtered = await copy(source, dest2, { stores: ["docs"], tags: ["published"] });
		expect(tag_filtered.ok).toBe(true);
		if (!tag_filtered.ok) return;
		expect(tag_filtered.value.versions_copied).toBe(1);
		const docs_at_dest2 = await collect(dest2, "docs");
		expect(docs_at_dest2.map((m) => m.version)).toEqual(["v1"]);
	});

	it("dry-run reports what would happen without writing to dest", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest = create_file_backend({ base_path: dest_dir });

		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }),
			new TextEncoder().encode("a"),
		);

		const result = await copy(source, dest, { dry_run: true });
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		expect(result.value).toEqual({
			stores: ["docs"],
			versions_copied: 1,
			versions_skipped: 0,
			data_objects_copied: 0,
			data_objects_skipped: 0,
			bytes_copied: 0,
			dry_run: true,
		});

		expect(await collect(dest, "docs")).toHaveLength(0);
		expect(await dest.data.exists("docs/hash-v1")).toBe(false);
	});

	it("dedups data transfer across versions sharing a data_key", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest = create_file_backend({ base_path: dest_dir });

		const shared_bytes = new TextEncoder().encode("shared-content");
		const shared_key = "docs/shared-hash";
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: shared_key, content_hash: "shared-hash" }),
			shared_bytes,
		);
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v2", data_key: shared_key, content_hash: "shared-hash" }),
			shared_bytes,
		);

		const events: CopyProgressEvent[] = [];
		const result = await copy(source, dest, { on_progress: (e) => events.push(e) });
		expect(result.ok).toBe(true);
		if (!result.ok) return;

		expect(result.value.versions_copied).toBe(2);
		expect(result.value.data_objects_copied).toBe(1);
		expect(events.filter((e) => e.type === "data_copied")).toHaveLength(1);

		const dest_metas = await collect(dest, "docs");
		expect(dest_metas).toHaveLength(2);
		expect(await bytes_at(dest, shared_key)).toEqual(shared_bytes);
	});

	it("honours the concurrency bound for data transfers", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest_inner = create_file_backend({ base_path: dest_dir });

		let current = 0;
		let max_concurrent = 0;
		const dest: Backend = {
			...dest_inner,
			data: {
				...dest_inner.data,
				async put(data_key, data) {
					current++;
					max_concurrent = Math.max(max_concurrent, current);
					try {
						await new Promise((resolve) => setTimeout(resolve, 15));
						return await dest_inner.data.put(data_key, data);
					} finally {
						current--;
					}
				},
			},
		};

		for (let i = 0; i < 8; i++) {
			await seed(
				source,
				make_meta({ store_id: "docs", version: `v${String(i)}`, data_key: `docs/hash-v${String(i)}` }),
				new TextEncoder().encode(`payload-${String(i)}`),
			);
		}

		const result = await copy(source, dest, { concurrency: 2 });
		expect(result.ok).toBe(true);
		expect(max_concurrent).toBeLessThanOrEqual(2);
		expect(max_concurrent).toBeGreaterThan(1);
	});

	it("an interrupted copy leaves no dangling metadata at dest, and a re-run resumes to completion", async () => {
		// Closes the verification gap noted at review time: data-before-metadata
		// ordering (copy_version's doc comment) was checked "by reasoning" —
		// this test forces an actual mid-copy failure and asserts the invariant
		// holds, not just that the code reads that way. Run for BOTH paths:
		// per-version (failure injected into dest.data.put) and batched
		// (failure injected into apply_batch after the first chunk commits —
		// the batched path transfers all blobs before any chunk commits, so a
		// data.put injection there would never reach the commit phase).
		const source = create_file_backend({ base_path: src_dir });

		const versions = ["v1", "v2", "v3", "v4"];
		for (const version of versions) {
			await seed(
				source,
				make_meta({ store_id: "docs", version, data_key: `docs/hash-${version}` }),
				new TextEncoder().encode(`payload-${version}`),
			);
		}

		async function run_mode(mode: "per-version" | "batched"): Promise<void> {
			const mode_dir = await make_tmp_dir(`copy-dest-${mode}`);
			try {
				const dest = create_file_backend({ base_path: mode_dir });
				const FAIL_AFTER = 2;
				let put_calls = 0;
				let batch_calls = 0;
				const failing_dest: Backend =
					mode === "per-version"
						? {
								...dest,
								data: {
									...dest.data,
									async put(data_key, data) {
										put_calls++;
										if (put_calls > FAIL_AFTER) {
											return err({
												kind: "storage_error",
												cause: new Error("simulated interruption"),
												operation: "put",
											});
										}
										return dest.data.put(data_key, data);
									},
								},
							}
						: {
								...dest,
								apply_batch: async (ops) => {
									batch_calls++;
									if (batch_calls === FAIL_AFTER) {
										return err({
											kind: "transaction_aborted",
											reason: "apply_batch_failed",
											cause: new Error("simulated chunk failure"),
										});
									}
									return dest.apply_batch!(ops);
								},
							};

				const mode_opts = mode === "per-version" ? { concurrency: 1, batch: false } : { batch_size: 2 };
				const interrupted = await copy(source, failing_dest, mode_opts);
				expect(interrupted.ok).toBe(false);

				const dest_metas_after_interruption = await collect(dest, "docs");
				expect(dest_metas_after_interruption.length).toBeGreaterThan(0);
				expect(dest_metas_after_interruption.length).toBeLessThan(versions.length);

				// The core invariant: every metadata row that DID land at dest has
				// its data already present. Interrupting mid-copy must never
				// produce metadata pointing at missing data.
				for (const meta of dest_metas_after_interruption) {
					expect(await dest.data.exists(meta.data_key)).toBe(true);
				}
				// And the converse for what didn't land: no orphaned metadata for
				// the versions that failed/never started.
				const copied_versions = new Set(dest_metas_after_interruption.map((m) => m.version));
				for (const version of versions) {
					if (copied_versions.has(version)) continue;
					const got = await dest.metadata.get("docs", version);
					expect(got.ok).toBe(false);
				}

				// Resumability: re-run against the real (non-failing) dest completes
				// the remaining versions without re-transferring what already landed.
				const resumed = await copy(source, dest, mode_opts);
				expect(resumed.ok).toBe(true);
				if (!resumed.ok) return;
				expect(resumed.value.versions_copied).toBe(versions.length - dest_metas_after_interruption.length);
				expect(resumed.value.versions_skipped).toBe(dest_metas_after_interruption.length);

				const final_source_metas = await collect(source, "docs");
				const final_dest_metas = await collect(dest, "docs");
				expect(final_dest_metas).toEqual(final_source_metas);
				for (const version of versions) {
					expect(await dest.data.exists(`docs/hash-${version}`)).toBe(true);
				}
			} finally {
				await remove_tmp_dir(mode_dir);
			}
		}

		await run_mode("per-version");
		await run_mode("batched");
	});

	it("commits metadata in batch_size chunks and resumes after a chunk failure", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest = create_file_backend({ base_path: dest_dir });

		const versions = ["v1", "v2", "v3", "v4"];
		for (const version of versions) {
			await seed(
				source,
				make_meta({ store_id: "docs", version, data_key: `docs/hash-${version}` }),
				new TextEncoder().encode(`payload-${version}`),
			);
		}

		let batch_calls = 0;
		const failing_dest: Backend = {
			...dest,
			apply_batch: async (ops) => {
				batch_calls++;
				if (batch_calls === 2) {
					return err({
						kind: "transaction_aborted",
						reason: "apply_batch_failed",
						cause: new Error("simulated chunk failure"),
					});
				}
				return dest.apply_batch!(ops);
			},
		};

		const interrupted = await copy(source, failing_dest, { batch_size: 2 });
		expect(interrupted.ok).toBe(false);
		// 4 versions / batch_size 2 = 2 chunks: the first commits, the second
		// fails, and no further chunk is attempted.
		expect(batch_calls).toBe(2);

		// The failed chunk's versions are absent at dest; the committed chunk's
		// versions all have their data (blobs transfer before any commit).
		const landed = await collect(dest, "docs");
		expect(landed).toHaveLength(2);
		for (const meta of landed) {
			expect(await dest.data.exists(meta.data_key)).toBe(true);
		}
		const landed_versions = new Set(landed.map((m) => m.version));
		for (const version of versions) {
			if (landed_versions.has(version)) continue;
			expect((await dest.metadata.get("docs", version)).ok).toBe(false);
		}

		// Re-run resumes: the committed chunk is skipped, the failed chunk
		// re-commits (its blobs were already transferred and are skipped via
		// the data exists check).
		const resumed = await copy(source, dest, { batch_size: 2 });
		expect(resumed.ok).toBe(true);
		if (!resumed.ok) return;
		expect(resumed.value.versions_copied).toBe(2);
		expect(resumed.value.versions_skipped).toBe(2);
		expect(await collect(dest, "docs")).toEqual(await collect(source, "docs"));
	});

	it("aborts the store when the destination listing fails while looking empty (probe)", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest_inner = create_file_backend({ base_path: dest_dir });

		const bytes = new TextEncoder().encode("already-there");
		const meta = make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" });
		await seed(source, meta, bytes);
		await seed(dest_inner, meta, bytes);

		// A failed listing ends the AsyncIterable silently — simulate that by
		// yielding nothing even though dest.metadata.get still resolves the
		// version. copy() must abort, not re-copy everything.
		const lying_dest: Backend = {
			...dest_inner,
			metadata: { ...dest_inner.metadata, list: async function* () {} },
		};

		const result = await copy(source, lying_dest);
		expect(result.ok).toBe(false);
		if (result.ok || result.error.kind !== "storage_error") return;
		expect(result.error.operation).toBe("dest.metadata.list");
	});

	it("propagates a non-not_found probe error when the destination looks empty and get fails", async () => {
		const source = create_file_backend({ base_path: src_dir });
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }),
			new TextEncoder().encode("a"),
		);

		const dest_inner = create_file_backend({ base_path: dest_dir });
		const broken_dest: Backend = {
			...dest_inner,
			metadata: {
				...dest_inner.metadata,
				list: async function* () {},
				get: async () => err({ kind: "storage_error", cause: new Error("boom"), operation: "get" }),
			},
		};

		const result = await copy(source, broken_dest);
		expect(result.ok).toBe(false);
		if (result.ok || result.error.kind !== "storage_error") return;
		expect(result.error.operation).toBe("get");
	});

	it("a genuinely empty destination passes the probe and copies everything", async () => {
		const source = create_file_backend({ base_path: src_dir });
		const dest = create_file_backend({ base_path: dest_dir });

		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }),
			new TextEncoder().encode("a"),
		);

		const result = await copy(source, dest, { batch_size: 1 });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.versions_copied).toBe(1);
		expect(await collect(dest, "docs")).toEqual(await collect(source, "docs"));
	});

	describe("batched vs per-version path parity", () => {
		async function assert_parity(
			batched_dest: Backend,
			per_dest: Backend,
			source: Backend,
			keys: string[],
		): Promise<void> {
			const batched = await copy(source, batched_dest);
			const per_version = await copy(source, per_dest);
			expect(batched.ok).toBe(true);
			expect(per_version.ok).toBe(true);
			if (!batched.ok || !per_version.ok) return;

			expect(batched.value).toEqual(per_version.value);

			// second (skip-everything) run parity
			const batched_second = await copy(source, batched_dest);
			const per_second = await copy(source, per_dest);
			expect(batched_second.ok && per_second.ok).toBe(true);
			if (batched_second.ok && per_second.ok) {
				expect(batched_second.value).toEqual(per_second.value);
			}

			// dry-run parity: same counts, dest untouched
			const batched_dry = await copy(source, batched_dest, { dry_run: true });
			const per_dry = await copy(source, per_dest, { dry_run: true });
			expect(batched_dry.ok && per_dry.ok).toBe(true);
			if (batched_dry.ok && per_dry.ok) {
				expect(batched_dry.value).toEqual(per_dry.value);
			}

			for (const store_id of ["docs", "notes"]) {
				expect(await collect(batched_dest, store_id)).toEqual(await collect(per_dest, store_id));
			}
			for (const data_key of keys) {
				expect(await bytes_at(batched_dest, data_key)).toEqual(await bytes_at(per_dest, data_key));
			}
		}

		it("memory dest — identical summaries and dest state across both paths", async () => {
			const source = create_memory_backend();
			const shared_bytes = new TextEncoder().encode("shared-content");
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v1", data_key: "docs/shared", content_hash: "shared" }),
				shared_bytes,
			);
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v2", data_key: "docs/shared", content_hash: "shared" }),
				shared_bytes,
			);
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v3", data_key: "docs/hash-v3" }),
				new TextEncoder().encode("c"),
			);
			await seed(
				source,
				make_meta({ store_id: "notes", version: "v1", data_key: "notes/hash-n1" }),
				new TextEncoder().encode("n"),
			);

			await assert_parity(create_memory_backend(), per_version_dest(create_memory_backend()), source, [
				"docs/shared",
				"docs/hash-v3",
				"notes/hash-n1",
			]);
		});

		it("file dest — identical summaries and dest state across both paths", async () => {
			const source = create_file_backend({ base_path: src_dir });
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }),
				new TextEncoder().encode("a"),
			);
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }),
				new TextEncoder().encode("b"),
			);
			await seed(
				source,
				make_meta({ store_id: "notes", version: "v1", data_key: "notes/hash-n1" }),
				new TextEncoder().encode("n"),
			);

			const per_dir = await make_tmp_dir("copy-dest-per-version");
			try {
				await assert_parity(
					create_file_backend({ base_path: dest_dir }),
					per_version_dest(create_file_backend({ base_path: per_dir })),
					source,
					["docs/hash-v1", "docs/hash-v2", "notes/hash-n1"],
				);
			} finally {
				await remove_tmp_dir(per_dir);
			}
		});
	});

	it("returns invalid_config when the source has no list_stores and no store filter is given", async () => {
		const inner = create_memory_backend();
		// Explicit member list (no `list_stores`) rather than destructuring it
		// away — memory_backend always implements list_stores, and copy() must
		// fall back to opts.stores when the method is absent entirely.
		const metadata_without_list_stores: MetadataClient = {
			get: inner.metadata.get,
			put: inner.metadata.put,
			delete: inner.metadata.delete,
			list: inner.metadata.list,
			get_latest: inner.metadata.get_latest,
			get_children: inner.metadata.get_children,
			find_by_hash: inner.metadata.find_by_hash,
		};
		const source: Backend = { ...inner, metadata: metadata_without_list_stores };
		const dest = create_file_backend({ base_path: dest_dir });

		const result = await copy(source, dest);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_config");
	});

	describe("observations", () => {
		it("memory dest — rows verbatim (id + created_at preserved), second copy skips all", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("hello-a"));
			await seed(source, make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }), enc("hello-b"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");
			await put_observation(source, "obs_o1", "docs", "v2", "second");

			const dest = create_memory_backend();
			const events: CopyProgressEvent[] = [];
			const first = await copy(source, dest, { observations: true, on_progress: (e) => events.push(e) });
			expect(first.ok).toBe(true);
			if (!first.ok) return;

			expect(first.value).toEqual({
				stores: ["docs"],
				versions_copied: 2,
				versions_skipped: 0,
				data_objects_copied: 2,
				data_objects_skipped: 0,
				bytes_copied: enc("hello-a").byteLength + enc("hello-b").byteLength,
				dry_run: false,
				observations: { copied: 2, skipped: 0 },
			});
			const store_done = events.find((e) => e.type === "store_done");
			expect(store_done).toEqual({
				type: "store_done",
				store_id: "docs",
				versions_copied: 2,
				versions_skipped: 0,
				observations: { copied: 2, skipped: 0 },
			});

			// Verbatim: canonical rows (id, created_at, content, source pointer,
			// entity_key, …) identical source → dest, and created_at equal as a
			// Date per id (the put would have re-stamped it).
			const source_rows = await canonical_observations(source, "docs");
			expect(await canonical_observations(dest, "docs")).toEqual(source_rows);
			expect((await get_observation(dest, "obs_o0")).created_at.getTime()).toBe(
				(await get_observation(source, "obs_o0")).created_at.getTime(),
			);

			const second = await copy(source, dest, { observations: true });
			expect(second.ok).toBe(true);
			if (!second.ok) return;
			expect(second.value.versions_copied).toBe(0);
			expect(second.value.observations).toEqual({ copied: 0, skipped: 2 });
		});

		it("file dest — rows verbatim, second copy skips all", async () => {
			const source = create_file_backend({ base_path: src_dir });
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");
			await put_observation(source, "obs_o1", "docs", "v1", "second");

			const dest = create_file_backend({ base_path: dest_dir });
			const first = await copy(source, dest, { observations: true });
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			expect(first.value.observations).toEqual({ copied: 2, skipped: 0 });
			expect(await canonical_observations(dest, "docs")).toEqual(await canonical_observations(source, "docs"));

			const second = await copy(source, dest, { observations: true });
			expect(second.ok).toBe(true);
			if (!second.ok) return;
			expect(second.value.observations).toEqual({ copied: 0, skipped: 2 });
		});

		it("layered dest — rows land in the bottom write layer via apply_batch, cache stays cold", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");

			const persist = create_memory_backend();
			const cache = create_memory_backend();
			const dest = create_layered_backend({ read: [persist, cache], write: [persist] });

			const first = await copy(source, dest, { observations: true });
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			expect(first.value.observations).toEqual({ copied: 1, skipped: 0 });

			expect(await canonical_observations(dest, "docs")).toEqual(await canonical_observations(source, "docs"));
			// Batched observation commits reach only the bottom write layer.
			expect((await canonical_observations(cache, "docs")).size).toBe(0);

			const second = await copy(source, dest, { observations: true });
			expect(second.ok).toBe(true);
			if (!second.ok) return;
			expect(second.value.observations).toEqual({ copied: 0, skipped: 1 });
		});

		it("aborts with validation_error naming the id on a content conflict, writing nothing for the store", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "source-content");

			const dest = create_memory_backend();
			await seed(dest, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(dest, "obs_o0", "docs", "v1", "dest-content");

			const result = await copy(source, dest, { observations: true });
			expect(result.ok).toBe(false);
			if (result.ok || result.error.kind !== "validation_error") return;
			expect(result.error.message).toContain("obs_o0");

			// The dest row is untouched and nothing else from the store landed.
			expect(await observation_ids(dest, "docs")).toEqual(["obs_o0"]);
			expect((await get_observation(dest, "obs_o0")).content).toEqual({ text: "dest-content" });
			expect((await dest.metadata.get("docs", "v1")).ok).toBe(true);
		});

		it("invalid_config before any write when the destination has no apply_batch", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");

			const dest = per_version_dest(create_memory_backend());
			const result = await copy(source, dest, { observations: true });
			expect(result.ok).toBe(false);
			if (result.ok || result.error.kind !== "invalid_config") return;
			expect(result.error.message).toContain("apply_batch");

			// Checked before any store was touched — dest is completely empty.
			expect(await collect(dest, "docs")).toHaveLength(0);
			expect((await canonical_observations(dest, "docs")).size).toBe(0);
		});

		it("invalid_config when a backend has no observations client", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");

			const dest = create_memory_backend();
			const source_no_obs: Backend = { ...source, observations: undefined };
			const source_result = await copy(source_no_obs, dest, { observations: true });
			expect(source_result.ok).toBe(false);
			if (!source_result.ok && source_result.error.kind === "invalid_config") {
				expect(source_result.error.message).toContain("source");
			}

			const dest_no_obs: Backend = { ...dest, observations: undefined };
			const dest_result = await copy(source, dest_no_obs, { observations: true });
			expect(dest_result.ok).toBe(false);
			if (!dest_result.ok && dest_result.error.kind === "invalid_config") {
				expect(dest_result.error.message).toContain("destination");
			}

			// Checked before any store was touched — dest is completely empty.
			expect(await collect(dest, "docs")).toHaveLength(0);
			expect((await canonical_observations(dest, "docs")).size).toBe(0);
		});

		it("tags select the right snapshots and observations (version_filter)", async () => {
			const source = create_memory_backend();
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1", tags: ["published"] }),
				enc("a"),
			);
			await seed(
				source,
				make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2", tags: ["draft"] }),
				enc("b"),
			);
			await put_observation(source, "obs_o0", "docs", "v1", "on-v1");
			await put_observation(source, "obs_o1", "docs", "v2", "on-v2");

			const dest = create_memory_backend();
			const result = await copy(source, dest, { observations: true, tags: ["published"] });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.versions_copied).toBe(1);
			expect(result.value.observations).toEqual({ copied: 1, skipped: 0 });

			expect((await collect(dest, "docs")).map((m) => m.version)).toEqual(["v1"]);
			expect(await observation_ids(dest, "docs")).toEqual(["obs_o0"]);
		});

		it("after/before select the right snapshots and observations on both paths", async () => {
			async function run_mode(mode: "batched" | "per-version"): Promise<void> {
				const source = create_memory_backend();
				const T0 = new Date(Date.now() - 5000);
				await seed(
					source,
					make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1", created_at: T0 }),
					enc("a"),
				);
				await put_observation(source, "obs_o0", "docs", "v1", "older");
				const o0 = await get_observation(source, "obs_o0");
				const C1 = o0.created_at;
				await sleep(10);
				const T1 = new Date();
				await seed(
					source,
					make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2", created_at: T1 }),
					enc("b"),
				);
				await sleep(10);
				await put_observation(source, "obs_o1", "docs", "v2", "newer");

				const mode_opts = mode === "batched" ? {} : { batch: false as const };

				// after: v1 (and its observation) are older than the watermark.
				const after_dest = create_memory_backend();
				const after_result = await copy(source, after_dest, { observations: true, after: C1, ...mode_opts });
				expect(after_result.ok).toBe(true);
				if (!after_result.ok) return;
				expect(after_result.value.versions_copied).toBe(1);
				expect(after_result.value.observations).toEqual({ copied: 1, skipped: 0 });
				expect((await collect(after_dest, "docs")).map((m) => m.version)).toEqual(["v2"]);
				expect(await observation_ids(after_dest, "docs")).toEqual(["obs_o1"]);

				// before: v2 (and its observation) are newer than the watermark.
				const before_dest = create_memory_backend();
				const before_result = await copy(source, before_dest, { observations: true, before: T1, ...mode_opts });
				expect(before_result.ok).toBe(true);
				if (!before_result.ok) return;
				expect(before_result.value.versions_copied).toBe(1);
				expect(before_result.value.observations).toEqual({ copied: 1, skipped: 0 });
				expect((await collect(before_dest, "docs")).map((m) => m.version)).toEqual(["v1"]);
				expect(await observation_ids(before_dest, "docs")).toEqual(["obs_o0"]);
			}

			await run_mode("batched");
			await run_mode("per-version");
		});

		it("batch: false still copies observations through apply_batch", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");
			await put_observation(source, "obs_o1", "docs", "v1", "second");

			const dest = create_memory_backend();
			const result = await copy(source, dest, { batch: false, observations: true });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.versions_copied).toBe(1);
			expect(result.value.observations).toEqual({ copied: 2, skipped: 0 });
			expect(await canonical_observations(dest, "docs")).toEqual(await canonical_observations(source, "docs"));
		});

		it("dry_run counts observations without writing", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");
			await put_observation(source, "obs_o1", "docs", "v1", "second");

			const dest = create_memory_backend();
			const result = await copy(source, dest, { dry_run: true, observations: true });
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value).toEqual({
				stores: ["docs"],
				versions_copied: 1,
				versions_skipped: 0,
				data_objects_copied: 0,
				data_objects_skipped: 0,
				bytes_copied: 0,
				dry_run: true,
				observations: { copied: 2, skipped: 0 },
			});
			expect(await collect(dest, "docs")).toHaveLength(0);
			expect((await canonical_observations(dest, "docs")).size).toBe(0);
		});

		it("observations unset — summary and store_done carry no observations key", async () => {
			const source = create_memory_backend();
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
			await put_observation(source, "obs_o0", "docs", "v1", "first");

			const dest = create_memory_backend();
			const events: CopyProgressEvent[] = [];
			const result = await copy(source, dest, { on_progress: (e) => events.push(e) });
			expect(result.ok).toBe(true);
			if (!result.ok) return;

			// Exact shape: `observations` is absent (not undefined), so callers
			// spreading the summary (CLI clone --json) see byte-identical output.
			expect(result.value).toEqual({
				stores: ["docs"],
				versions_copied: 1,
				versions_skipped: 0,
				data_objects_copied: 1,
				data_objects_skipped: 0,
				bytes_copied: enc("a").byteLength,
				dry_run: false,
			});
			const store_done = events.find((e) => e.type === "store_done");
			expect(store_done).toEqual({
				type: "store_done",
				store_id: "docs",
				versions_copied: 1,
				versions_skipped: 0,
			});
			expect(await observation_ids(dest, "docs")).toEqual([]);
		});
	});

	describe("remote-fake → file", () => {
		let d1: FakeD1HttpServer;
		let s3: FakeS3Server;

		beforeEach(() => {
			d1 = create_fake_d1_http([corpus_snapshots]);
			s3 = create_fake_s3();
		});

		afterEach(() => {
			d1.stop();
			s3.stop();
		});

		it("clones from the remote (D1 HTTP + R2 S3) backend to a file backend", async () => {
			const source = create_remote_backend({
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
			const dest = create_file_backend({ base_path: dest_dir });

			const bytes = new TextEncoder().encode("remote-payload");
			await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), bytes);

			const result = await copy(source, dest);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.versions_copied).toBe(1);
			expect(result.value.data_objects_copied).toBe(1);

			expect(await bytes_at(dest, "docs/hash-v1")).toEqual(bytes);
			const dest_meta = await dest.metadata.get("docs", "v1");
			expect(dest_meta.ok).toBe(true);
			if (dest_meta.ok) expect(dest_meta.value.content_hash).toBe("hash-v1");

			const second = await copy(source, dest);
			expect(second.ok).toBe(true);
			if (second.ok) {
				expect(second.value.versions_copied).toBe(0);
				expect(second.value.data_objects_copied).toBe(0);
			}
		});
	});
});
