/**
 * Integration tests for `Store.get_by_meta` / `Store.get_handle_by_meta`
 * (issue #67): reading a snapshot whose SnapshotMeta the caller already holds
 * must NOT re-read metadata — that's what makes list-then-read loops linear.
 */

import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
	create_corpus,
	create_memory_backend,
	define_store,
	json_codec,
	text_codec,
	err,
	type Backend,
	type SnapshotMeta,
	type Store,
} from "../../index.js";

const note_schema = z.object({ title: z.string() });
type Note = z.infer<typeof note_schema>;

function backend_with_broken_metadata_get(inner: Backend): Backend {
	return {
		...inner,
		metadata: {
			...inner.metadata,
			get: async () =>
				err({ kind: "storage_error", cause: new Error("metadata.get must not be called"), operation: "get" }),
		},
	};
}

describe("store.get_by_meta", () => {
	it("returns the snapshot for a caller-held meta", async () => {
		const corpus = create_corpus()
			.with_backend(create_memory_backend())
			.with_store(define_store("notes", json_codec(note_schema)))
			.build();
		const store: Store<Note> = corpus.stores.notes;

		const put_result = await store.put({ title: "hello" });
		expect(put_result.ok).toBe(true);
		if (!put_result.ok) return;

		const listed = await collect_metas(store);
		expect(listed).toHaveLength(1);
		const meta = listed[0]!;

		const result = await store.get_by_meta(meta);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.meta).toEqual(meta);
		expect(result.value.data).toEqual({ title: "hello" });
	});

	it("does not consult metadata.get — list-then-read loops stay linear", async () => {
		const inner = create_memory_backend();
		const corpus = create_corpus()
			.with_backend(backend_with_broken_metadata_get(inner))
			.with_store(define_store("notes", json_codec(note_schema)))
			.build();
		const store: Store<Note> = corpus.stores.notes;

		await store.put({ title: "hello" });
		const metas = await collect_metas(store);
		expect(metas).toHaveLength(1);

		// The plain get path goes through metadata.get and fails loudly here…
		const plain = await store.get(metas[0]!.version);
		expect(plain.ok).toBe(false);

		// …while get_by_meta reads by data_key only and succeeds.
		const result = await store.get_by_meta(metas[0]!);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.data).toEqual({ title: "hello" });
	});

	it("returns a validation_error when the meta belongs to a different store", async () => {
		const corpus = create_corpus()
			.with_backend(create_memory_backend())
			.with_store(define_store("notes", json_codec(note_schema)))
			.with_store(define_store("other", json_codec(note_schema)))
			.build();

		await corpus.stores.other.put({ title: "elsewhere" });
		const foreign = await collect_metas(corpus.stores.other);
		expect(foreign).toHaveLength(1);

		const by_meta = await corpus.stores.notes.get_by_meta(foreign[0]!);
		expect(by_meta.ok).toBe(false);
		if (by_meta.ok || by_meta.error.kind !== "validation_error") return;
		expect(by_meta.error.message).toContain("does not match store 'notes'");

		const by_handle = await corpus.stores.notes.get_handle_by_meta(foreign[0]!);
		expect(by_handle.ok).toBe(false);
		if (by_handle.ok || by_handle.error.kind !== "validation_error") return;
		expect(by_handle.error.message).toContain("does not match store 'notes'");
	});

	it("surfaces the backend's data error for a missing blob", async () => {
		const corpus = create_corpus()
			.with_backend(create_memory_backend())
			.with_store(define_store("notes", json_codec(note_schema)))
			.build();
		const store: Store<Note> = corpus.stores.notes;

		await store.put({ title: "hello" });
		const metas = await collect_metas(store);
		const dangling = { ...metas[0]!, data_key: "notes/no-such-blob" };

		const result = await store.get_by_meta(dangling);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("not_found");
	});

	it("get_handle_by_meta exposes the same lazy handle as get_handle", async () => {
		const corpus = create_corpus()
			.with_backend(create_memory_backend())
			.with_store(define_store("notes", text_codec()))
			.build();
		const store: Store<string> = corpus.stores.notes;

		await store.put("lazy-handle");
		const metas = await collect_metas(store);
		const meta = metas[0]!;

		const result = await store.get_handle_by_meta(meta);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.meta).toEqual(meta);
		expect(await result.value.handle.value()).toEqual(ok_value("lazy-handle"));
		expect(await result.value.handle.bytes()).toEqual(ok_value(new TextEncoder().encode("lazy-handle")));
	});
});

async function collect_metas<T>(store: Store<T>): Promise<SnapshotMeta[]> {
	const out: SnapshotMeta[] = [];
	for await (const meta of store.list()) out.push(meta);
	return out;
}

function ok_value<T>(value: T): { ok: true; value: T } {
	return { ok: true, value };
}
