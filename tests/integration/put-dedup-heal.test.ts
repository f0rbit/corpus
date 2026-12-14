import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { z } from "zod";
import { create_memory_backend } from "../../backend/memory.js";
import { create_file_backend } from "../../backend/file.js";
import { create_cloudflare_backend } from "../../backend/cloudflare.js";
import { create_corpus, define_store, err, json_codec, ok } from "../../index.js";
import { storage_error } from "../../backend/errors.js";
import type { Backend, Corpus, CorpusEvent, Store } from "../../types.js";
import { corpus_snapshots, corpus_observations } from "../../schema.js";
import { create_fake_d1, create_fake_r2 } from "../fakes/cloudflare.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

let test_dir = "";

const item_schema = z.object({ id: z.string(), value: z.number() });
type Item = z.infer<typeof item_schema>;

const A: Item = { id: "x", value: 1 };
const B: Item = { id: "x", value: 2 };

const make_corpus = (b: Backend): Corpus<{ items: Store<Item> }> =>
	create_corpus()
		.with_backend(b)
		.with_store(define_store("items", json_codec(item_schema)))
		.build();

// Wrapping backend (no mocks): counts data.exists probes so the tests can pin
// exactly when the self-heal is allowed to pay its one-exists cost.
const with_exists_counter = (backend: Backend): { backend: Backend; counts: { exists: number } } => {
	const counts = { exists: 0 };
	const wrapped: Backend = {
		...backend,
		data: {
			...backend.data,
			exists: async (data_key) => {
				counts.exists++;
				return backend.data.exists(data_key);
			},
		},
	};
	return { backend: wrapped, counts };
};

const strip_apply_batch = (backend: Backend): Backend => ({ ...backend, apply_batch: undefined });

const suites: { name: string; make: () => Backend; setup?: () => Promise<void>; cleanup?: () => Promise<void> }[] = [
	{ name: "memory", make: () => create_memory_backend() },
	{
		name: "file",
		make: () => create_file_backend({ base_path: test_dir }),
		setup: async () => {
			test_dir = await make_tmp_dir("put-dedup-heal");
		},
		cleanup: () => remove_tmp_dir(test_dir),
	},
	{
		name: "cloudflare-fake",
		make: () =>
			create_cloudflare_backend({
				d1: create_fake_d1([corpus_snapshots, corpus_observations]),
				r2: create_fake_r2(),
			}),
	},
];

for (const suite of suites) {
	describe(`put dedup self-heal (${suite.name})`, () => {
		beforeEach(async () => {
			await suite.setup?.();
		});
		afterEach(async () => {
			await suite.cleanup?.();
		});

		it("heals a dangling blob on the next put of the same content", async () => {
			const corpus = make_corpus(suite.make());

			const first = await corpus.stores.items.put(A);
			expect(first.ok).toBe(true);
			if (!first.ok) return;
			const data_key = first.value.data_key;
			expect(await corpus.data.exists(data_key)).toBe(true);

			// simulate the gc race / crash window: metadata survives, blob is gone
			const deleted = await corpus.data.delete(data_key);
			expect(deleted.ok).toBe(true);
			expect(await corpus.data.exists(data_key)).toBe(false);

			const healed = await corpus.stores.items.put(A);
			expect(healed.ok).toBe(true);
			if (!healed.ok) return;
			expect(healed.value.deduplicated).toBe(true);
			expect(healed.value.unchanged).toBe(false);
			expect(healed.value.data_key).toBe(data_key);
			expect(await corpus.data.exists(data_key)).toBe(true);

			// both versions resolve again — the dangling one included
			const reread_first = await corpus.stores.items.get(first.value.version);
			const reread_healed = await corpus.stores.items.get(healed.value.version);
			expect(reread_first.ok && reread_first.value.data).toEqual(A);
			expect(reread_healed.ok && reread_healed.value.data).toEqual(A);
		});

		it("emits the unchanged data_put event shape when healing", async () => {
			const events: CorpusEvent[] = [];
			const backend = suite.make();
			backend.on_event = (e) => events.push(e);
			const corpus = make_corpus(backend);

			const first = await corpus.stores.items.put(A);
			if (!first.ok) return;
			await corpus.data.delete(first.value.data_key);

			events.length = 0;
			const healed = await corpus.stores.items.put(A);
			expect(healed.ok && healed.value.deduplicated).toBe(true);

			const data_puts = events.filter((e) => e.type === "data_put");
			expect(data_puts).toHaveLength(1);
			const data_put = data_puts[0];
			expect(data_put?.store_id).toBe("items");
			expect(data_put?.version).toBe(healed.ok ? healed.value.version : "");
			expect(data_put?.deduplicated).toBe(true);
			expect(data_put?.size_bytes).toBeGreaterThan(0);
		});

		it("tx.put heals through apply_batch", async () => {
			const corpus = make_corpus(suite.make());

			const first = await corpus.stores.items.put(A);
			if (!first.ok) return;
			const data_key = first.value.data_key;
			await corpus.data.delete(data_key);

			const result = await corpus.transaction(async (tx) => {
				const put = await tx.put(corpus.stores.items, A);
				if (!put.ok) return put;
				return ok(put.value);
			});

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.value.deduplicated).toBe(true);
			expect(result.value.value.data_key).toBe(data_key);
			expect(await corpus.data.exists(data_key)).toBe(true);

			const reread_first = await corpus.stores.items.get(first.value.version);
			const reread_tx = await corpus.stores.items.get(result.value.value.version);
			expect(reread_first.ok && reread_first.value.data).toEqual(A);
			expect(reread_tx.ok && reread_tx.value.data).toEqual(A);
		});

		it("tx.put heals through the sequential fallback (apply_batch stripped)", async () => {
			const corpus = make_corpus(strip_apply_batch(suite.make()));

			const first = await corpus.stores.items.put(A);
			if (!first.ok) return;
			const data_key = first.value.data_key;
			await corpus.data.delete(data_key);

			const result = await corpus.transaction(async (tx) => {
				const put = await tx.put(corpus.stores.items, A);
				if (!put.ok) return put;
				return ok(put.value);
			});

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.value.deduplicated).toBe(true);
			expect(result.value.value.data_key).toBe(data_key);
			expect(await corpus.data.exists(data_key)).toBe(true);
		});

		it("pays exactly one exists probe per dedup-hit put, zero elsewhere", async () => {
			const { backend, counts } = with_exists_counter(suite.make());
			const corpus = make_corpus(backend);

			// fresh non-dedup put: no exists
			const first = await corpus.stores.items.put(A);
			expect(first.ok).toBe(true);
			expect(counts.exists).toBe(0);

			// second fresh content: still no exists
			await corpus.stores.items.put(B);
			expect(counts.exists).toBe(0);

			// healthy dedup hit: exactly one probe
			const dedup = await corpus.stores.items.put(A);
			expect(dedup.ok && dedup.value.deduplicated).toBe(true);
			expect(counts.exists).toBe(1);

			// if_changed no-op: returns before any exists
			const unchanged = await corpus.stores.items.put(A, { if_changed: true });
			expect(unchanged.ok && unchanged.value.unchanged).toBe(true);
			expect(counts.exists).toBe(1);
		});

		it("tx.put probes exists once on a live dedup hit and not for buffered hits", async () => {
			const { backend, counts } = with_exists_counter(suite.make());
			const corpus = make_corpus(backend);

			const first = await corpus.stores.items.put(A);
			if (!first.ok) return;
			counts.exists = 0;

			const result = await corpus.transaction(async (tx) => {
				const live_hit = await tx.put(corpus.stores.items, A);
				if (!live_hit.ok) return live_hit;
				const buffered_hit = await tx.put(corpus.stores.items, A);
				if (!buffered_hit.ok) return buffered_hit;
				return ok({ live_hit: live_hit.value, buffered_hit: buffered_hit.value });
			});

			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(result.value.value.live_hit.deduplicated).toBe(true);
			expect(result.value.value.buffered_hit.deduplicated).toBe(true);
			expect(counts.exists).toBe(1);
		});
	});
}

// Sequential-fallback-only repro: compensation runs only on that path.
describe("put dedup self-heal (sequential fallback hazard)", () => {
	it("aborting a tx that healed a shared key leaves the blob a concurrent version references", async () => {
		// Interleaving: v1's blob K is deleted (gc race). A tx heals K via a
		// buffered data_put. While the tx is open, a plain put of the same
		// content dedups onto K, finds it missing, heals it itself and commits
		// v2 referencing K. The tx commit then fails; compensation must NOT
		// delete the healed key (leaking an orphan is the safe direction).
		let meta_puts = 0;
		const base = create_memory_backend();
		const backend: Backend = {
			...base,
			apply_batch: undefined,
			metadata: {
				...base.metadata,
				put: async (meta) => {
					meta_puts++;
					if (meta_puts >= 3) return err(storage_error("meta.put")(new Error("forced failure")));
					return base.metadata.put(meta);
				},
			},
		};
		const corpus = make_corpus(backend);

		const v1 = await corpus.stores.items.put(A);
		expect(v1.ok).toBe(true);
		if (!v1.ok) return;
		const data_key = v1.value.data_key;
		await corpus.data.delete(data_key);

		let concurrent_version = "";
		const result = await corpus.transaction(async (tx) => {
			const heal = await tx.put(corpus.stores.items, A); // buffered heal of K
			if (!heal.ok) return heal;
			const concurrent = await corpus.stores.items.put(A); // commits v2 against K
			if (!concurrent.ok) return concurrent;
			concurrent_version = concurrent.value.version;
			return ok({ heal: heal.value, concurrent: concurrent.value });
		});

		expect(result.ok).toBe(false); // forced metadata.put failure at commit
		// compensation skipped the healed key, so the concurrent version still resolves
		expect(await corpus.data.exists(data_key)).toBe(true);
		const reread = await corpus.stores.items.get(concurrent_version);
		expect(reread.ok && reread.value.data).toEqual(A);
	});
});
