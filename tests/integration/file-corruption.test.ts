import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { z } from "zod";
import { create_file_backend } from "../../backend/file.js";
import { define_observation_type, create_pointer } from "../../observations/index.js";
import type { Backend, BatchOp, CorpusEvent, SnapshotMeta } from "../../types.js";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

let test_dir = "";

// Root can read files regardless of mode, so the chmod-000 corruption is not reproducible there.
const running_as_root = typeof process.getuid === "function" && process.getuid() === 0;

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

function require_observations(backend: Backend): NonNullable<Backend["observations"]> {
	const observations = backend.observations;
	if (!observations) throw new Error("file backend always exposes observations");
	return observations;
}

function error_events(events: CorpusEvent[]): Extract<CorpusEvent, { type: "error" }>[] {
	return events.filter((e): e is Extract<CorpusEvent, { type: "error" }> => e.type === "error");
}

async function seed_store(dir: string, store_id: string): Promise<void> {
	const backend = create_file_backend({ base_path: dir });
	const put = await backend.metadata.put(make_meta({ store_id, version: "v1", data_key: `${store_id}/hash-v1` }));
	if (!put.ok) throw new Error(`seed: metadata.put failed (${put.error.kind})`);
}

type Corrupted = {
	backend: Backend;
	events: CorpusEvent[];
	meta_path: string;
	pristine: Buffer;
	/** Bytes as they stand after corrupting — what put/delete/apply_batch must leave untouched. */
	corrupt_bytes: Buffer;
};

async function make_corrupted(
	dir: string,
	store_id: string,
	corrupt: (meta_path: string) => Promise<void>,
): Promise<Corrupted> {
	await seed_store(dir, store_id);
	const meta_path = join(dir, store_id, "_meta.json");
	const pristine = await readFile(meta_path);
	await corrupt(meta_path);
	let corrupt_bytes: Buffer;
	try {
		corrupt_bytes = await readFile(meta_path);
	} catch {
		// chmod-only corruption: the file is unreadable now, but its content is unchanged
		corrupt_bytes = pristine;
	}
	const events: CorpusEvent[] = [];
	const backend = create_file_backend({ base_path: dir, on_event: (e) => events.push(e) });
	return { backend, events, meta_path, pristine, corrupt_bytes };
}

type MetaCase = {
	name: string;
	corrupt: (meta_path: string) => Promise<void>;
	restore: (meta_path: string) => Promise<void>;
	skip_when_root?: boolean;
};

const chmod_restore = (meta_path: string) => chmod(meta_path, 0o644);

const corrupt_cases: MetaCase[] = [
	{
		name: "malformed JSON",
		corrupt: (meta_path) => writeFile(meta_path, "{ this is not json"),
		restore: async () => undefined,
	},
	{
		name: "schema-invalid JSON",
		corrupt: (meta_path) =>
			writeFile(
				meta_path,
				JSON.stringify([["v1", { store_id: "docs", version: "v1", created_at: "2024-06-01T00:00:00.000Z" }]]),
			),
		restore: async () => undefined,
	},
	{
		name: "chmod 000 (unreadable)",
		corrupt: (meta_path) => chmod(meta_path, 0o000),
		restore: chmod_restore,
		skip_when_root: running_as_root,
	},
];

function assert_storage_error(
	result: { ok: false; error: { kind: string; operation?: string; cause?: Error } } | { ok: true },
	operation: string,
): void {
	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.error.kind).toBe("storage_error");
	if (result.error.kind === "storage_error") {
		expect(result.error.operation).toBe(operation);
		expect(result.error.cause).toBeDefined();
	}
}

describe("file backend — corrupt _meta.json", () => {
	beforeEach(async () => {
		test_dir = await make_tmp_dir("file-corruption");
	});

	afterEach(async () => {
		await remove_tmp_dir(test_dir);
	});

	for (const corrupt_case of corrupt_cases) {
		const test = it.skipIf(corrupt_case.skip_when_root ?? false);

		test("get/get_latest/put/delete fail with storage_error and the file is never rewritten", async () => {
			const { backend, meta_path, corrupt_bytes } = await make_corrupted(test_dir, "docs", corrupt_case.corrupt);

			const results = {
				get: await backend.metadata.get("docs", "v1"),
				latest: await backend.metadata.get_latest("docs"),
				put: await backend.metadata.put(make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" })),
				del: await backend.metadata.delete("docs", "v1"),
			};
			await corrupt_case.restore(meta_path);

			assert_storage_error(results.get, "metadata.get");
			if (!results.get.ok && results.get.error.kind === "storage_error")
				expect(results.get.error.cause.message).toContain(meta_path);
			assert_storage_error(results.latest, "metadata.get_latest");
			assert_storage_error(results.put, "metadata.put");
			assert_storage_error(results.del, "metadata.delete");

			expect((await readFile(meta_path)).equals(corrupt_bytes)).toBe(true);
		});

		test("list and list_stores emit an error event and end", async () => {
			const { backend, events, meta_path } = await make_corrupted(test_dir, "docs", corrupt_case.corrupt);

			const listed: SnapshotMeta[] = [];
			for await (const meta of backend.metadata.list("docs")) listed.push(meta);
			const store_ids: string[] = [];
			for await (const id of backend.metadata.list_stores!()) store_ids.push(id);
			await corrupt_case.restore(meta_path);

			expect(listed).toEqual([]);
			expect(store_ids).toEqual([]);

			const errors = error_events(events);
			expect(errors).toHaveLength(2);
			for (const event of errors) {
				expect(event.error.kind).toBe("storage_error");
			}
			if (errors[0]?.error.kind === "storage_error") expect(errors[0].error.operation).toBe("metadata.list");
			if (errors[1]?.error.kind === "storage_error") expect(errors[1].error.operation).toBe("metadata.list_stores");
		});

		test("apply_batch touching the store aborts without renaming anything", async () => {
			const { backend, meta_path, corrupt_bytes } = await make_corrupted(test_dir, "docs", corrupt_case.corrupt);

			const op: BatchOp = {
				type: "meta_put",
				meta: make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }),
			};
			const result = await backend.apply_batch!([op]);
			await corrupt_case.restore(meta_path);

			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe("transaction_aborted");
			expect((await readFile(meta_path)).equals(corrupt_bytes)).toBe(true);
			expect(readdirSync(test_dir).filter((n) => n.startsWith(".tx-"))).toEqual([]);
		});

		test("the meta cache is not poisoned — a repaired file is read on the next call", async () => {
			const { backend, meta_path, pristine } = await make_corrupted(test_dir, "docs", corrupt_case.corrupt);

			const before_repair = await backend.metadata.get("docs", "v1");
			await corrupt_case.restore(meta_path);
			await writeFile(meta_path, pristine);

			const after_repair = await backend.metadata.get("docs", "v1");
			const latest = await backend.metadata.get_latest("docs");
			const put = await backend.metadata.put(make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }));

			expect(before_repair.ok).toBe(false);
			expect(after_repair.ok).toBe(true);
			if (after_repair.ok) expect(after_repair.value.version).toBe("v1");
			if (latest.ok) expect(latest.value.version).toBe("v1");
			expect(put.ok).toBe(true);
		});
	}

	it("a missing _meta.json is still an empty store", async () => {
		const events: CorpusEvent[] = [];
		const backend = create_file_backend({ base_path: test_dir, on_event: (e) => events.push(e) });

		const got = await backend.metadata.get("fresh", "v1");
		const latest = await backend.metadata.get_latest("fresh");
		const listed: SnapshotMeta[] = [];
		for await (const meta of backend.metadata.list("fresh")) listed.push(meta);
		const store_ids: string[] = [];
		for await (const id of backend.metadata.list_stores!()) store_ids.push(id);
		const put = await backend.metadata.put(make_meta({ store_id: "fresh", version: "v1", data_key: "fresh/h1" }));
		const after = await backend.metadata.get("fresh", "v1");

		expect(got.ok).toBe(false);
		if (!got.ok) expect(got.error.kind).toBe("not_found");
		expect(latest.ok).toBe(false);
		if (!latest.ok) expect(latest.error.kind).toBe("not_found");
		expect(listed).toEqual([]);
		expect(store_ids).toEqual([]);
		expect(put.ok).toBe(true);
		expect(after.ok).toBe(true);
		expect(events.filter((e) => e.type === "error")).toEqual([]);
	});

	it("get_latest on a healthy store keeps entity_key scoping and the not-found error", async () => {
		await seed_store(test_dir, "docs");
		const backend = create_file_backend({ base_path: test_dir });
		const put = await backend.metadata.put(
			make_meta({
				store_id: "docs",
				version: "v2",
				data_key: "docs/hash-v2",
				created_at: new Date("2024-06-02T00:00:00.000Z"),
				entity_key: "e1",
			}),
		);
		expect(put.ok).toBe(true);

		const latest_all = await backend.metadata.get_latest("docs");
		const latest_entity = await backend.metadata.get_latest("docs", { entity_key: "e1" });
		const latest_other = await backend.metadata.get_latest("docs", { entity_key: "e2" });

		if (latest_all.ok) expect(latest_all.value.version).toBe("v2");
		if (latest_entity.ok) expect(latest_entity.value.version).toBe("v2");
		expect(latest_other.ok).toBe(false);
		if (!latest_other.ok) expect(latest_other.error.kind).toBe("not_found");
	});
});

describe("file backend — corrupt _observations.json", () => {
	const simple_type = define_observation_type("simple", z.object({ value: z.string() }));

	beforeEach(async () => {
		test_dir = await make_tmp_dir("file-corruption-obs");
	});

	afterEach(async () => {
		await remove_tmp_dir(test_dir);
	});

	async function seed_observation(): Promise<string> {
		const backend = create_file_backend({ base_path: test_dir });
		const put = await require_observations(backend).put(simple_type, {
			source: create_pointer("docs", "v1"),
			content: { value: "a" },
		});
		if (!put.ok) throw new Error(`seed: observations.put failed (${put.error.kind})`);
		return put.value.id;
	}

	function corrupt_observations(): Promise<void> {
		return writeFile(join(test_dir, "_observations.json"), "{ not json");
	}

	it("query emits an error event and ends instead of throwing", async () => {
		await seed_observation();
		await corrupt_observations();

		const events: CorpusEvent[] = [];
		const backend = create_file_backend({ base_path: test_dir, on_event: (e) => events.push(e) });
		const collected: string[] = [];
		for await (const obs of require_observations(backend).query()) collected.push(obs.id);

		expect(collected).toEqual([]);
		const errors = error_events(events);
		expect(errors).toHaveLength(1);
		if (errors[0]?.error.kind === "storage_error") expect(errors[0].error.operation).toBe("observations.query_rows");
	});

	it("get returns a storage_error Result", async () => {
		await seed_observation();
		await corrupt_observations();

		const backend = create_file_backend({ base_path: test_dir });
		const got = await require_observations(backend).get("any-id");

		assert_storage_error(got, "observations.get_row");
	});

	it("put/delete refuse to overwrite the corrupt file", async () => {
		const seeded_id = await seed_observation();
		const obs_path = join(test_dir, "_observations.json");
		await corrupt_observations();
		const corrupt_bytes = await readFile(obs_path);

		const backend = create_file_backend({ base_path: test_dir });
		const put = await require_observations(backend).put(simple_type, {
			source: create_pointer("docs", "v1"),
			content: { value: "b" },
		});
		const del = await require_observations(backend).delete(seeded_id);
		const deleted_by_source = await require_observations(backend).delete_by_source(create_pointer("docs", "v1"));

		assert_storage_error(put, "observations.put_row");
		assert_storage_error(del, "observations.delete_row");
		assert_storage_error(deleted_by_source, "observations.delete_by_source");
		expect((await readFile(obs_path)).equals(corrupt_bytes)).toBe(true);
	});

	it("apply_batch with an observation op aborts and leaves the file untouched", async () => {
		await seed_observation();
		const obs_path = join(test_dir, "_observations.json");
		await corrupt_observations();
		const corrupt_bytes = await readFile(obs_path);

		const backend = create_file_backend({ base_path: test_dir });
		const row = {
			id: "obs_batch",
			type: "simple",
			source_store_id: "docs",
			source_version: "v1",
			source_path: null,
			source_span_start: null,
			source_span_end: null,
			content: JSON.stringify({ value: "b" }),
			confidence: null,
			observed_at: null,
			created_at: "2024-06-02T00:00:00.000Z",
			derived_from: null,
			entity_key: null,
		};
		const result = await backend.apply_batch!([{ type: "observation_put", row }]);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("transaction_aborted");
		expect((await readFile(obs_path)).equals(corrupt_bytes)).toBe(true);
	});
});
