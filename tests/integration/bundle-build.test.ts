import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { create_file_backend } from "../../backend/file.js";
import { create_memory_backend } from "../../backend/memory.js";
import { build_bundle } from "../../bundle/build.js";
import { MANIFEST_FILE, compute_manifest_content, sha256_text } from "../../bundle/manifest.js";
import { canonical_json } from "../../canonical-json.js";
import { copy, create_corpus, define_store, err, json_codec, ok } from "../../index.js";
import { define_observation_type } from "../../observations/index.js";
import type { Backend, CorpusError, Result, SchemaLike, SnapshotMeta } from "../../types.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const meta_schema = z.object({ label: z.string() });
const doc_schema = z.object({ title: z.string() });
const note_schema = z.object({ body: z.string() });
const note_type = define_observation_type("note", z.object({ text: z.string() }));

// Untyped-at-the-call-site schema for meta-shape failure tests: `meta: unknown`
// accepts anything, so a Date (not JSON-safe) and a schema mismatch both reach
// build_bundle's own validation.
const loose_schema: SchemaLike<unknown> = z.object({ label: z.string() });

let tmp = "";

const exists = async (path: string): Promise<boolean> => {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
};

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

const make_meta = (
	overrides: Partial<SnapshotMeta> & Pick<SnapshotMeta, "store_id" | "version" | "data_key">,
): SnapshotMeta => ({
	parents: [],
	created_at: new Date("2024-06-01T00:00:00.000Z"),
	content_hash: `hash-${overrides.version}`,
	content_type: "application/octet-stream",
	size_bytes: 0,
	...overrides,
});

const seed = async (backend: Backend, meta: SnapshotMeta, bytes: Uint8Array): Promise<void> => {
	const data_put = await backend.data.put(meta.data_key, bytes);
	if (!data_put.ok) throw new Error(`seed: data.put failed (${data_put.error.kind})`);
	const meta_put = await backend.metadata.put({ ...meta, size_bytes: bytes.byteLength });
	if (!meta_put.ok) throw new Error(`seed: metadata.put failed (${meta_put.error.kind})`);
};

const put_observation = async (
	backend: Backend,
	id: string,
	store_id: string,
	version: string,
	text: string,
): Promise<void> => {
	if (!backend.observations) throw new Error("seed: backend has no observations client");
	const put = await backend.observations.put(note_type, {
		id,
		source: { store_id, version },
		content: { text },
	});
	if (!put.ok) throw new Error(`seed: observations.put failed (${put.error.kind})`);
};

const get_observation = async (backend: Backend, id: string) => {
	if (!backend.observations) throw new Error("expected an observations client");
	const got = await backend.observations.get(id);
	if (!got.ok) throw new Error(`expected observation ${id} (${got.error.kind})`);
	return got.value;
};

const collect = async (backend: Backend, store_id: string): Promise<SnapshotMeta[]> => {
	const out: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta);
	return out.toSorted((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));
};

const observation_ids = async (backend: Backend): Promise<string[]> => {
	if (!backend.observations) throw new Error("expected an observations client");
	const ids: string[] = [];
	for await (const obs of backend.observations.query()) ids.push(obs.id);
	return ids.toSorted();
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Fixed instant for the byte-identical manifest test. */
const module_clock = (): Date => new Date(Date.parse("2026-01-01T00:00:00.000Z"));

/** Payload-mode fill: two json_codec stores, two caller-id observations, all
 * inside ONE corpus.transaction over a counting apply_batch wrapper. */
const payload_fill =
	(counter: { apply_batch_calls: number }) =>
	async (staging: Backend): Promise<Result<unknown, CorpusError>> => {
		const counting: Backend = {
			...staging,
			apply_batch: (ops) => {
				counter.apply_batch_calls += 1;
				return staging.apply_batch!(ops);
			},
		};
		const corpus = create_corpus()
			.with_backend(counting)
			.with_store(define_store("docs", json_codec(doc_schema)))
			.with_store(define_store("notes", json_codec(note_schema)))
			.with_observations([note_type])
			.build();
		return corpus.transaction(async (tx) => {
			const doc = await tx.put(corpus.stores.docs, { title: "hello" });
			if (!doc.ok) return err(doc.error);
			const note = await tx.put(corpus.stores.notes, { body: "hi" });
			if (!note.ok) return err(note.error);
			const obs_a = await tx.observe(note_type, {
				id: "obs_a",
				source: { store_id: "docs", version: doc.value.version },
				content: { text: "a" },
			});
			if (!obs_a.ok) return err(obs_a.error);
			const obs_b = await tx.observe(note_type, {
				id: "obs_b",
				source: { store_id: "notes", version: note.value.version },
				content: { text: "b" },
			});
			if (!obs_b.ok) return err(obs_b.error);
			return ok(undefined);
		});
	};

describe("build_bundle", () => {
	beforeEach(async () => {
		tmp = await make_tmp_dir("bundle-build");
	});
	afterEach(async () => {
		await remove_tmp_dir(tmp);
	});

	it("payload mode: one transaction → exactly one apply_batch; manifest matches a fresh backend over root", async () => {
		const root = `${tmp}/payload`;
		const counter = { apply_batch_calls: 0 };
		const result = await build_bundle({
			root,
			meta_schema,
			meta: { label: "payload" },
			fill: payload_fill(counter),
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(counter.apply_batch_calls).toBe(1);
		expect(result.value.root).toBe(root);
		expect(Object.keys(result.value.manifest.stores).toSorted()).toEqual(["docs", "notes"]);
		expect(result.value.manifest.observations.count).toBe(2);
		expect(result.value.manifest.observations.source_stores).toEqual(["docs", "notes"]);

		const fresh = create_file_backend({ base_path: root });
		const recomputed = await compute_manifest_content(fresh);
		expect(recomputed.ok).toBe(true);
		if (!recomputed.ok) return;
		expect(recomputed.value).toEqual({
			stores: result.value.manifest.stores,
			observations: result.value.manifest.observations,
		});
	});

	it("export mode: copy() with after + observations copies only newer snapshots and observations", async () => {
		const source = create_memory_backend();
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1", created_at: new Date(Date.now() - 5000) }),
			enc("a"),
		);
		await put_observation(source, "obs_old", "docs", "v1", "older");
		const o0 = await get_observation(source, "obs_old");
		const watermark = o0.created_at;
		await sleep(10);
		await seed(
			source,
			make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2", created_at: new Date() }),
			enc("b"),
		);
		await sleep(10);
		await put_observation(source, "obs_new", "docs", "v2", "newer");

		const root = `${tmp}/export`;
		const result = await build_bundle({
			root,
			meta_schema,
			meta: { label: "export" },
			fill: (staging) => copy(source, staging, { after: watermark, observations: true }),
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(Object.keys(result.value.manifest.stores)).toEqual(["docs"]);
		expect(result.value.manifest.stores["docs"]!.snapshot_count).toBe(1);
		expect(result.value.manifest.observations.count).toBe(1);

		const fresh = create_file_backend({ base_path: root });
		expect((await collect(fresh, "docs")).map((m) => m.version)).toEqual(["v2"]);
		expect(await observation_ids(fresh)).toEqual(["obs_new"]);
	});

	it("empty fill: zero stores, empty observations section", async () => {
		const root = `${tmp}/empty`;
		const result = await build_bundle({
			root,
			meta_schema,
			meta: { label: "empty" },
			fill: async () => ok(undefined),
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.manifest.stores).toEqual({});
		expect(result.value.manifest.observations).toEqual({
			count: 0,
			digest: await sha256_text("[]"),
			source_stores: [],
		});
	});

	it("fill error: neither root nor root.building exist afterwards; error passed through unchanged", async () => {
		const root = `${tmp}/fill-error`;
		const custom_error = { code: "boom", detail: 7 };
		const result = await build_bundle({
			root,
			meta_schema,
			meta: { label: "x" },
			fill: async () => err(custom_error),
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toBe(custom_error);
		expect(await exists(root)).toBe(false);
		expect(await exists(`${root}.building`)).toBe(false);
	});

	it("existing root → invalid_config; stale root.building is replaced", async () => {
		const root = `${tmp}/existing`;
		await mkdir(root, { recursive: true });
		const result = await build_bundle({
			root,
			meta_schema,
			meta: { label: "x" },
			fill: async () => ok(undefined),
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_config");

		const stale_root = `${tmp}/stale`;
		const stale = `${stale_root}.building`;
		await mkdir(stale, { recursive: true });
		await writeFile(`${stale}/junk.txt`, "stale", "utf8");
		const rebuilt = await build_bundle({
			root: stale_root,
			meta_schema,
			meta: { label: "x" },
			fill: payload_fill({ apply_batch_calls: 0 }),
		});
		expect(rebuilt.ok).toBe(true);
		expect(await exists(stale)).toBe(false);
		expect(await exists(stale_root)).toBe(true);
	});

	it("meta containing a Date → validation_error before any write; no dirs left", async () => {
		const root = `${tmp}/meta-date`;
		const result = await build_bundle({
			root,
			meta_schema: loose_schema,
			meta: { label: "x", when: new Date(0) },
			fill: async () => ok(undefined),
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("validation_error");
		if (result.error.kind !== "validation_error") return;
		expect(result.error.message.startsWith("build_bundle: meta")).toBe(true);
		expect(await exists(root)).toBe(false);
		expect(await exists(`${root}.building`)).toBe(false);
	});

	it("meta failing the app schema → validation_error; no dirs left", async () => {
		const root = `${tmp}/meta-schema`;
		const result = await build_bundle({
			root,
			meta_schema: loose_schema,
			meta: { label: 42 },
			fill: async () => ok(undefined),
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("validation_error");
		if (result.error.kind !== "validation_error") return;
		expect(result.error.message.startsWith("build_bundle: meta")).toBe(true);
		expect(result.error.message).toContain("label");
		expect(await exists(root)).toBe(false);
		expect(await exists(`${root}.building`)).toBe(false);
	});

	it("invalid bundle_id → invalid_config", async () => {
		const result = await build_bundle({
			root: `${tmp}/bad-id`,
			meta_schema,
			meta: { label: "x" },
			fill: async () => ok(undefined),
			bundle_id: "bad/id",
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("invalid_config");
	});

	it("custom data_key_fn → bundle_rejected/data_key_invalid, no root", async () => {
		const root = `${tmp}/custom-key`;
		const result = await build_bundle({
			root,
			meta_schema,
			meta: { label: "custom" },
			fill: async (staging) => {
				const corpus = create_corpus()
					.with_backend(staging)
					.with_store(
						define_store("posts", json_codec(doc_schema), {
							data_key_fn: ({ version }) => `posts/${version}`,
						}),
					)
					.build();
				return corpus.transaction(async (tx) => {
					const put = await tx.put(corpus.stores.posts, { title: "x" });
					return put.ok ? ok(undefined) : err(put.error);
				});
			},
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe("bundle_rejected");
		if (result.error.kind !== "bundle_rejected") return;
		expect(result.error.reason).toBe("data_key_invalid");
		expect(result.error.store_id).toBe("posts");
		expect(await exists(root)).toBe(false);
		expect(await exists(`${root}.building`)).toBe(false);
	});

	it("fixed clock + fixed bundle_id: byte-identical manifest.json across two builds", async () => {
		const source = create_memory_backend();
		await seed(source, make_meta({ store_id: "docs", version: "v1", data_key: "docs/hash-v1" }), enc("a"));
		await seed(source, make_meta({ store_id: "docs", version: "v2", data_key: "docs/hash-v2" }), enc("b"));
		await put_observation(source, "obs_fix", "docs", "v1", "fixed");

		const clock = module_clock;
		const build_at = (root: string) =>
			build_bundle({
				root,
				meta_schema,
				meta: { label: "identical" },
				clock,
				bundle_id: "identical-0001",
				fill: (staging) => copy(source, staging, { observations: true }),
			});

		const root_a = `${tmp}/identical-a`;
		const root_b = `${tmp}/identical-b`;
		const a = await build_at(root_a);
		const b = await build_at(root_b);
		expect(a.ok).toBe(true);
		expect(b.ok).toBe(true);
		if (!a.ok || !b.ok) return;

		const text_a = await readFile(`${root_a}/${MANIFEST_FILE}`, "utf8");
		const text_b = await readFile(`${root_b}/${MANIFEST_FILE}`, "utf8");
		expect(text_a).toBe(text_b);

		// The on-disk bytes are exactly the canonical form of the returned manifest.
		const canonical_a = canonical_json(a.value.manifest);
		expect(canonical_a.ok).toBe(true);
		if (!canonical_a.ok) return;
		expect(text_a).toBe(canonical_a.value);
		expect(a.value.manifest.bundle_id).toBe("identical-0001");
		expect(a.value.manifest.created_at).toBe(module_clock().toISOString());
	});
});
