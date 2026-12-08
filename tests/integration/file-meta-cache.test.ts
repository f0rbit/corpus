import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { create_file_backend } from "../../backend/file.js";
import type { SnapshotMeta } from "../../types.js";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

let test_dir = "";

const make_meta = (store_id: string, version: string, data_key = `${store_id}/${version}`): SnapshotMeta => ({
	store_id,
	version,
	parents: [],
	created_at: new Date("2024-06-01T00:00:00.000Z"),
	content_hash: `hash-${version}`,
	content_type: "application/octet-stream",
	size_bytes: 0,
	data_key,
});

const meta_path = (store_id: string): string => join(test_dir, store_id, "_meta.json");

const collect = async (backend: ReturnType<typeof create_file_backend>, store_id: string): Promise<string[]> => {
	const versions: string[] = [];
	for await (const meta of backend.metadata.list(store_id)) versions.push(meta.version);
	return versions.toSorted();
};

/** Reads counted through a temporarily wrapped `Bun.file` (mock_fetch-style reassignment). */
function count_bun_file_reads(suffix: string): { reads: () => number; restore: () => void } {
	const bun = (globalThis as { Bun: { file: (path: string | URL, opts?: unknown) => unknown } }).Bun;
	const original_file = bun.file;
	let reads = 0;
	const wrapped_file = (path: string | URL, opts?: unknown) => {
		const inner = original_file(path, opts);
		if (!String(path).endsWith(suffix)) return inner;
		const target = inner as Record<string, unknown>;
		return new Proxy(target, {
			get(t, prop) {
				const value: unknown = Reflect.get(t, prop, t);
				if (typeof value !== "function") return value;
				if (prop === "text") {
					return (...args: unknown[]) => {
						reads++;
						return (value as (...a: unknown[]) => unknown).apply(t, args);
					};
				}
				return (value as (...a: unknown[]) => unknown).bind(t);
			},
		});
	};
	bun.file = wrapped_file;
	return {
		reads: () => reads,
		restore: () => {
			bun.file = original_file;
		},
	};
}

describe("file backend - metadata cache invalidation", () => {
	beforeEach(async () => {
		test_dir = await make_tmp_dir("file-meta-cache");
	});

	afterEach(async () => {
		await remove_tmp_dir(test_dir);
	});

	it("sees another instance's put and delete after having cached the store", async () => {
		const a = create_file_backend({ base_path: test_dir });
		const b = create_file_backend({ base_path: test_dir });

		expect((await a.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
		// A caches "items" here (get + list both populate the cache).
		expect((await a.metadata.get("items", "v1")).ok).toBe(true);
		expect(await collect(a, "items")).toEqual(["v1"]);

		expect((await b.metadata.put(make_meta("items", "v2"))).ok).toBe(true);
		expect((await a.metadata.get("items", "v2")).ok).toBe(true);
		expect((await a.metadata.get("items", "v1")).ok).toBe(true);
		expect(await collect(a, "items")).toEqual(["v1", "v2"]);

		expect((await b.metadata.delete("items", "v1")).ok).toBe(true);
		expect((await a.metadata.get("items", "v1")).ok).toBe(false);
		expect(await collect(a, "items")).toEqual(["v2"]);
	});

	it("sees an externally replaced _meta.json (different size, in-place write)", async () => {
		const backend = create_file_backend({ base_path: test_dir });
		expect((await backend.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
		expect((await backend.metadata.get("items", "v1")).ok).toBe(true);

		const external = make_meta("items", "external");
		external.content_hash = "a-much-longer-external-hash-so-the-file-size-changes";
		const entries = [
			["v1", { ...make_meta("items", "v1"), created_at: "2024-06-01T00:00:00.000Z" }],
			["external", { ...external, created_at: "2024-06-02T00:00:00.000Z" }],
		];
		await writeFile(meta_path("items"), JSON.stringify(entries));

		expect((await backend.metadata.get("items", "external")).ok).toBe(true);
	});

	it("sees an external same-size rename-over replacement (inode change detector)", async () => {
		const backend = create_file_backend({ base_path: test_dir });
		expect((await backend.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
		expect((await backend.metadata.get("items", "v1")).ok).toBe(true);

		// Same size, same content shape — only the inode differs. Writes by
		// another writer go through rename, so this is what a real
		// cross-instance write looks like.
		const swapped = make_meta("items", "v1");
		swapped.content_hash = "hash-vX";
		const entries = [["v1", { ...swapped, created_at: "2024-06-01T00:00:00.000Z" }]];
		const tmp = `${meta_path("items")}.swap-tmp`;
		await writeFile(tmp, JSON.stringify(entries));
		await rename(tmp, meta_path("items"));

		const got = await backend.metadata.get("items", "v1");
		expect(got.ok).toBe(true);
		if (got.ok) expect(got.value.content_hash).toBe("hash-vX");
	});

	it("delete-then-get on the same instance returns not-found", async () => {
		const backend = create_file_backend({ base_path: test_dir });
		expect((await backend.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
		expect((await backend.metadata.get("items", "v1")).ok).toBe(true);
		expect((await backend.metadata.delete("items", "v1")).ok).toBe(true);
		expect((await backend.metadata.get("items", "v1")).ok).toBe(false);
		expect(await collect(backend, "items")).toEqual([]);
	});

	it("get after apply_batch on the same instance sees committed ops", async () => {
		const backend = create_file_backend({ base_path: test_dir });
		expect((await backend.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
		expect((await backend.metadata.get("items", "v1")).ok).toBe(true);

		const batch = await backend.apply_batch!([
			{ type: "meta_put", meta: make_meta("items", "v2") },
			{ type: "meta_delete", store_id: "items", version: "v1" },
		]);
		expect(batch.ok).toBe(true);

		expect((await backend.metadata.get("items", "v1")).ok).toBe(false);
		expect((await backend.metadata.get("items", "v2")).ok).toBe(true);
		expect(await collect(backend, "items")).toEqual(["v2"]);
	});
});

describe("file backend - metadata cache mutation safety", () => {
	beforeEach(async () => {
		test_dir = await make_tmp_dir("file-meta-cache");
	});

	afterEach(async () => {
		await remove_tmp_dir(test_dir);
	});

	it("mutating a returned meta does not corrupt the cache or the file", async () => {
		const backend = create_file_backend({ base_path: test_dir });
		const meta = make_meta("items", "v1");
		meta.tags = ["keep"];
		expect((await backend.metadata.put(meta)).ok).toBe(true);

		const first = await backend.metadata.get("items", "v1");
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		first.value.tags!.push("mutated");
		first.value.parents.push({ store_id: "other", version: "v9" });
		first.value.created_at.setTime(0);
		// Mutate the caller's original too — the cached entry must be a copy.
		meta.tags.push("mutated-after-put");

		const second = await backend.metadata.get("items", "v1");
		expect(second.ok).toBe(true);
		if (!second.ok) return;
		expect(second.value.tags).toEqual(["keep"]);
		expect(second.value.parents).toEqual([]);
		expect(second.value.created_at.getTime()).toBe(new Date("2024-06-01T00:00:00.000Z").getTime());

		// A fresh instance reads the same pristine state from disk.
		const fresh = create_file_backend({ base_path: test_dir });
		const from_disk = await fresh.metadata.get("items", "v1");
		expect(from_disk.ok).toBe(true);
		if (from_disk.ok) expect(from_disk.value.tags).toEqual(["keep"]);
	});

	it("successful puts leave no tmp file beside _meta.json", async () => {
		const backend = create_file_backend({ base_path: test_dir });
		expect((await backend.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
		expect((await backend.metadata.get("items", "v1")).ok).toBe(true);
		expect((await backend.metadata.put(make_meta("items", "v2"))).ok).toBe(true);
		// Successful puts rename their tmp away — only _meta.json remains.
		const { readdir } = await import("node:fs/promises");
		const files = await readdir(join(test_dir, "items"));
		expect(files.filter((f) => f.includes(".tmp"))).toEqual([]);
	});
});

describe("file backend - metadata cache read avoidance", () => {
	beforeEach(async () => {
		test_dir = await make_tmp_dir("file-meta-cache");
	});

	afterEach(async () => {
		await remove_tmp_dir(test_dir);
	});

	it("repeated gets do not re-read the file; a foreign write forces exactly one re-read", async () => {
		const counter = count_bun_file_reads("_meta.json");
		try {
			const backend = create_file_backend({ base_path: test_dir });
			expect((await backend.metadata.put(make_meta("items", "v1"))).ok).toBe(true);
			expect((await backend.metadata.put(make_meta("items", "v2"))).ok).toBe(true);

			// Warm the cache.
			expect((await backend.metadata.get("items", "v1")).ok).toBe(true);

			const before = counter.reads();
			for (let i = 0; i < 20; i++) {
				expect((await backend.metadata.get("items", "v1")).ok).toBe(true);
				expect((await backend.metadata.get("items", "v2")).ok).toBe(true);
			}
			// Deterministic proof: zero file reads across 40 gets.
			expect(counter.reads()).toBe(before);

			// A write by ANOTHER instance changes the inode -> exactly one
			// re-read on this instance's next get.
			const other = create_file_backend({ base_path: test_dir });
			expect((await other.metadata.put(make_meta("items", "v3"))).ok).toBe(true);
			const after_foreign_put = counter.reads();
			expect((await backend.metadata.get("items", "v3")).ok).toBe(true);
			expect(counter.reads()).toBe(after_foreign_put + 1);
			// And the refreshed entry serves further reads without re-reading.
			expect((await backend.metadata.get("items", "v3")).ok).toBe(true);
			expect(counter.reads()).toBe(after_foreign_put + 1);
		} finally {
			counter.restore();
		}
	});
});
