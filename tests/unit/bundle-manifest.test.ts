/**
 * Unit tests for bundle/manifest.ts: the AD-1 manifest schema and its two
 * reject channels (manifest_invalid / unsupported_format), store and
 * observation digests (field sensitivity + listing-order invariance),
 * snapshot/observation invariant checks, the signing payload, and
 * bundle-id generation — all against the memory backend.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { create_memory_backend } from "../../backend/memory.js";
import {
	bundle_id_schema,
	bundle_rejected,
	check_observation_ids,
	check_snapshot_invariants,
	compute_manifest_content,
	compute_observations_section,
	compute_store_section,
	generate_bundle_id,
	parse_manifest,
	sha256_text,
	signing_payload,
	system_clock,
} from "../../bundle/manifest.js";
import type { BundleStoreSpec } from "../../bundle/types.js";
import type { ObservationRow } from "../../observations/index.js";
import type { CorpusError, Result, SnapshotMeta } from "../../types.js";
import { define_store } from "../../types.js";
import { json_codec } from "../../utils.js";

const unwrap = <T>(result: Result<T, CorpusError>): T => {
	if (!result.ok) throw new Error(`expected ok, got ${result.error.kind}`);
	return result.value;
};

const expect_rejected = (result: Result<unknown, CorpusError>) => {
	if (result.ok) throw new Error("expected err bundle_rejected, got ok");
	if (result.error.kind !== "bundle_rejected") throw new Error(`expected bundle_rejected, got ${result.error.kind}`);
	return result.error;
};

const expect_invalid_config = (result: Result<unknown, CorpusError>) => {
	if (result.ok) throw new Error("expected err invalid_config, got ok");
	if (result.error.kind !== "invalid_config") throw new Error(`expected invalid_config, got ${result.error.kind}`);
	return result.error;
};

const DIGEST = `sha256:${"ab".repeat(32)}`;

const valid_manifest = {
	format: "corpus-bundle",
	format_version: 1,
	bundle_id: "20260101T000000Z-1a2b3c4d",
	created_at: "2026-01-01T00:00:00.000Z",
	stores: { s: { snapshot_count: 1, digest: DIGEST } },
	observations: { count: 0, digest: DIGEST, source_stores: [] },
	meta: { app: true },
};

const make_meta = (overrides: Partial<SnapshotMeta> = {}): SnapshotMeta => ({
	store_id: "s",
	version: "v1",
	parents: [],
	created_at: new Date(0),
	content_hash: "hash-1",
	content_type: "application/json",
	size_bytes: 8,
	data_key: "s/hash-1",
	...overrides,
});

const section_of = async (metas: SnapshotMeta[]) => {
	const backend = create_memory_backend();
	for (const meta of metas) {
		const put = await backend.metadata.put(meta);
		if (!put.ok) throw new Error(put.error.kind);
	}
	return unwrap(await compute_store_section(backend, "s"));
};

const make_row = (overrides: Partial<ObservationRow> = {}): ObservationRow => ({
	id: "obs_a",
	type: "note",
	source_store_id: "s",
	source_version: "v1",
	source_path: null,
	source_span_start: null,
	source_span_end: null,
	content: JSON.stringify({ n: 1 }),
	confidence: null,
	observed_at: null,
	created_at: "2026-01-01T00:00:00.000Z",
	derived_from: null,
	entity_key: null,
	...overrides,
});

const obs_content_of = async (rows: ObservationRow[]) => {
	const backend = create_memory_backend();
	const applied = await backend.apply_batch?.(rows.map((row) => ({ type: "observation_put" as const, row })));
	if (!applied?.ok) throw new Error("expected apply_batch ok");
	return unwrap(await compute_observations_section(backend));
};

describe("bundle manifest schema", () => {
	test("accepts a valid manifest, keeping meta verbatim", () => {
		const parsed = unwrap(parse_manifest(valid_manifest));
		expect(parsed.bundle_id).toBe(valid_manifest.bundle_id);
		expect(parsed.stores).toEqual(valid_manifest.stores);
		expect(parsed.meta).toEqual({ app: true });
	});

	test("format_version 2 is unsupported_format", () => {
		const error = expect_rejected(parse_manifest({ ...valid_manifest, format_version: 2 }));
		expect(error.reason).toBe("unsupported_format");
	});

	test("a foreign format literal is unsupported_format", () => {
		const error = expect_rejected(parse_manifest({ ...valid_manifest, format: "corpus-x" }));
		expect(error.reason).toBe("unsupported_format");
	});

	const invalid: [string, object][] = [
		["unknown top-level key", { ...valid_manifest, extra: 1 }],
		['bundle_id "a/b"', { ...valid_manifest, bundle_id: "a/b" }],
		['bundle_id ".."', { ...valid_manifest, bundle_id: ".." }],
		["missing observations section", { ...valid_manifest, observations: undefined }],
		["bad store digest", { ...valid_manifest, stores: { s: { snapshot_count: 1, digest: "sha256:xyz" } } }],
		['store key "_data"', { ...valid_manifest, stores: { _data: valid_manifest.stores.s } }],
	];

	for (const [name, raw] of invalid) {
		test(`rejects ${name} as manifest_invalid`, () => {
			const error = expect_rejected(parse_manifest(raw));
			expect(error.reason).toBe("manifest_invalid");
			expect(error.message.length).toBeGreaterThan(0);
		});
	}

	test("rejects a non-object document as manifest_invalid", () => {
		const error = expect_rejected(parse_manifest("junk"));
		expect(error.reason).toBe("manifest_invalid");
	});

	test("bundle_rejected omits optional keys unless valued", () => {
		expect(bundle_rejected("manifest_invalid", "m")).toEqual({
			kind: "bundle_rejected",
			reason: "manifest_invalid",
			message: "m",
		});
		expect(bundle_rejected("store_mismatch", "m", { store_id: "s", version: "v1" })).toEqual({
			kind: "bundle_rejected",
			reason: "store_mismatch",
			message: "m",
			store_id: "s",
			version: "v1",
		});
	});
});

describe("store digests", () => {
	test("cover every serialized meta field and change on any single edit", async () => {
		const base = await section_of([make_meta()]);
		const variants: [string, Partial<SnapshotMeta>][] = [
			["tags", { tags: ["t"] }],
			["parents", { parents: [{ store_id: "p", version: "pv" }] }],
			["entity_key", { entity_key: "e" }],
			["data_key", { data_key: "s/other" }],
			["created_at", { created_at: new Date(1000) }],
			["content_type", { content_type: "text/plain" }],
		];
		for (const [, override] of variants) {
			const edited = await section_of([make_meta(override)]);
			expect(edited.digest).not.toBe(base.digest);
		}
	});

	test("are insertion-order invariant", async () => {
		const v2 = make_meta({ version: "v2", content_hash: "hash-2", data_key: "s/hash-2" });
		const forward = await section_of([make_meta(), v2]);
		const backward = await section_of([v2, make_meta()]);
		expect(forward.digest).toBe(backward.digest);
		expect(forward.metas.map((meta) => meta.version)).toEqual(["v1", "v2"]);
		expect(forward.snapshot_count).toBe(2);
	});
});

describe("observation digests", () => {
	test("cover every row field and change on any single edit", async () => {
		const base = await obs_content_of([make_row()]);
		const variants: [string, Partial<ObservationRow>][] = [
			["content", { content: JSON.stringify({ n: 2 }) }],
			["created_at", { created_at: "2026-01-02T00:00:00.000Z" }],
			["derived_from", { derived_from: JSON.stringify([{ store_id: "s", version: "v0" }]) }],
			["entity_key", { entity_key: "e" }],
		];
		for (const [, override] of variants) {
			const edited = await obs_content_of([make_row(override)]);
			expect(edited.section.digest).not.toBe(base.section.digest);
		}
	});

	test("are order-invariant and sorted by id", async () => {
		const b = make_row({ id: "obs_b", created_at: "2026-01-01T00:00:00.001Z" });
		const forward = await obs_content_of([make_row(), b]);
		const backward = await obs_content_of([b, make_row()]);
		expect(forward.section.digest).toBe(backward.section.digest);
		expect(forward.section.count).toBe(2);
		expect(forward.observations.map((observation) => observation.id)).toEqual(["obs_a", "obs_b"]);
		expect(forward.rows.map((row) => row.id)).toEqual(["obs_a", "obs_b"]);
	});

	test("source_stores are sorted and unique", async () => {
		const content = await obs_content_of([
			make_row({ id: "obs_a", source_store_id: "s" }),
			make_row({ id: "obs_b", source_store_id: "t" }),
			make_row({ id: "obs_c", source_store_id: "t" }),
		]);
		expect(content.section.source_stores).toEqual(["s", "t"]);
	});
});

describe("empty and manifest-wide content", () => {
	test("an empty backend yields empty sections", async () => {
		const content = unwrap(await compute_manifest_content(create_memory_backend()));
		expect(content.stores).toEqual({});
		expect(content.observations).toEqual({
			count: 0,
			digest: await sha256_text("[]"),
			source_stores: [],
		});
	});

	test("a backend without an observations client yields the empty observation section", async () => {
		const bare = { ...create_memory_backend(), observations: undefined };
		const content = unwrap(await compute_observations_section(bare));
		expect(content.section.count).toBe(0);
		expect(content.rows).toEqual([]);
		expect(content.section.digest).toBe(await sha256_text("[]"));
	});

	test("a backend without list_stores fails with invalid_config", async () => {
		const backend = create_memory_backend();
		const bare = { ...backend, metadata: { ...backend.metadata, list_stores: undefined } };
		const error = expect_invalid_config(await compute_manifest_content(bare));
		expect(error.message).toContain("list_stores");
	});

	test("computes every store section and the observation section together", async () => {
		const backend = create_memory_backend();
		const put = await backend.metadata.put(make_meta());
		if (!put.ok) throw new Error(put.error.kind);
		const applied = await backend.apply_batch?.([
			{ type: "observation_put", row: make_row() },
			{ type: "observation_put", row: make_row({ id: "obs_b", source_store_id: "t" }) },
		]);
		if (!applied?.ok) throw new Error("expected apply_batch ok");
		const content = unwrap(await compute_manifest_content(backend));
		const store_section = unwrap(await compute_store_section(backend, "s"));
		expect(content.stores).toEqual({
			s: { snapshot_count: store_section.snapshot_count, digest: store_section.digest },
		});
		expect(content.observations.count).toBe(2);
		expect(content.observations.source_stores).toEqual(["s", "t"]);
	});
});

describe("invariant checks", () => {
	test("a conforming snapshot passes", () => {
		expect(check_snapshot_invariants("s", [make_meta()]).ok).toBe(true);
	});

	test("a foreign store_id fails as store_mismatch with store and version", () => {
		const error = expect_rejected(check_snapshot_invariants("s", [make_meta({ store_id: "other" })]));
		expect(error.reason).toBe("store_mismatch");
		expect(error.store_id).toBe("s");
		expect(error.version).toBe("v1");
	});

	test("a non-default data key fails as data_key_invalid with store and version", () => {
		const error = expect_rejected(check_snapshot_invariants("s", [make_meta({ data_key: "s/zz" })]));
		expect(error.reason).toBe("data_key_invalid");
		expect(error.store_id).toBe("s");
		expect(error.version).toBe("v1");
	});

	test("conforming observation ids pass", () => {
		expect(check_observation_ids([make_row()]).ok).toBe(true);
	});

	test("a malformed observation id fails as observation_invalid", () => {
		const error = expect_rejected(check_observation_ids([make_row({ id: "not-an-id" })]));
		expect(error.reason).toBe("observation_invalid");
		expect(error.store_id).toBe("s");
	});
});

describe("signing payload", () => {
	test("ignores the signature field", () => {
		const parsed = unwrap(parse_manifest(valid_manifest));
		const base = unwrap(signing_payload(parsed));
		const signed = unwrap(signing_payload({ ...parsed, signature: { alg: "Ed25519", key_id: "k", value: "sig" } }));
		expect(base).toEqual(signed);
	});

	test("changes when any other field changes", () => {
		const parsed = unwrap(parse_manifest(valid_manifest));
		const base = unwrap(signing_payload(parsed));
		const with_created_at = unwrap(signing_payload({ ...parsed, created_at: "2026-01-02T00:00:00.000Z" }));
		const with_meta = unwrap(signing_payload({ ...parsed, meta: { app: false } }));
		expect(with_created_at).not.toEqual(base);
		expect(with_meta).not.toEqual(base);
	});

	test("returns UTF-8 bytes", () => {
		const parsed = unwrap(parse_manifest(valid_manifest));
		const payload = unwrap(signing_payload(parsed));
		expect(payload).toBeInstanceOf(Uint8Array);
	});
});

describe("bundle ids", () => {
	test("match bundle_id_schema and stamp the UTC second", () => {
		const id = generate_bundle_id(new Date(Date.UTC(2026, 0, 1, 0, 0, 0)));
		expect(bundle_id_schema.safeParse(id).success).toBe(true);
		expect(id).toMatch(/^20260101T000000Z-[0-9a-f]{8}$/);
	});

	test("are time-sortable", () => {
		const ids = Array.from({ length: 10 }, (_, i) => generate_bundle_id(new Date(i * 1000)));
		for (let i = 0; i < ids.length - 1; i++) {
			const current = ids[i];
			const next = ids[i + 1];
			if (current === undefined || next === undefined) throw new Error("expected 10 ids");
			expect(current < next).toBe(true);
		}
	});

	test("system_clock returns a Date", () => {
		expect(system_clock()).toBeInstanceOf(Date);
	});
});

describe("BundleStoreSpec assignability", () => {
	test("any StoreDefinition is assignable", () => {
		const definition = define_store("x", json_codec(z.object({ a: z.number() })));
		const spec: BundleStoreSpec = definition;
		expect(spec.id).toBe("x");
		expect(spec.codec.content_type).toBe("application/json");
	});
});
