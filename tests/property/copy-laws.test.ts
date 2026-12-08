/**
 * Property test for `copy()` (copy.ts, plan task 3.1): memory → memory,
 * generated snapshot sets.
 *
 * Asserts the two invariants the plan calls out specifically:
 * - idempotency — running `copy()` a second time against the same
 *   (source, dest) pair reports zero copies (everything skip-hit)
 * - fidelity — the destination's listing, per store, canonical-sorted and
 *   normalised per the equivalence-rule convention (Dates compared at epoch
 *   ms, list order-independent), equals the source's listing
 * - path parity — the batched path (`dest.apply_batch` present, chunked
 *   commits) and the per-version path produce identical summaries and dest
 *   state for the same source
 *
 * Both backends are `create_memory_backend()`, so the file-backend
 * `data_path` `/`→`_` aliasing gotcha (documented in
 * tests/integration/copy.test.ts's header) doesn't apply here — data keys
 * are still kept in the default `${store_id}/${content_hash}` shape anyway,
 * for realism.
 *
 * Uses a richer LOCAL meta arbitrary (parents + invoked_at), not the
 * registered `SNAPSHOT_META_BRAND` arbitrary — per AGENTS.md, that brand
 * always emits `parents: []` and never `invoked_at`. Payload arbitraries are
 * plain `fc.*` (record/array/constantFrom/option/date/uniqueArray), so
 * fast-check's default shrinker applies cleanly — no `testing.compose`
 * involved, so none of the `fc.gen()` non-terminating-shrink hazard.
 *
 * Observations ride the same generated specs: each snapshot may carry one
 * observation (caller-supplied id `obs_o0`..`obs_o11` from the per-run pool,
 * one per spec index, so ids are unique by construction), copied with
 * `observations: true`. Idempotency, fidelity and path parity are asserted
 * over canonical observation rows (via `observation_to_row` +
 * `canonical_json`), not just snapshot metas. Observation puts go through
 * the observations client with caller ids — `observations.put` stamps
 * `created_at` at put time, which is fine here because BOTH sides are
 * seeded through the same path and `copy()` must reproduce the rows
 * verbatim regardless.
 */

import { describe, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import { copy } from "../../copy.js";
import { canonical_json } from "../../canonical-json.js";
import { create_memory_backend } from "../../backend/memory.js";
import { define_observation_type } from "../../observations/index.js";
import { observation_to_row } from "../../observations/storage.js";
import type { Backend, SnapshotMeta } from "../../types.js";

const STORE_IDS = ["alpha", "beta"] as const;
const VERSIONS = ["v1", "v2", "v3", "v4", "v5"] as const;

const CONTENTS = [
	{ hash: "hash-alpha", bytes: new TextEncoder().encode("content-alpha") },
	{ hash: "hash-beta", bytes: new TextEncoder().encode("content-beta") },
	{ hash: "hash-gamma", bytes: new TextEncoder().encode("content-gamma") },
] as const;

const note_type = define_observation_type("note", z.object({ text: z.string(), idx: z.number() }));

const date_arb = fc.date({
	min: new Date("2000-01-01T00:00:00.000Z"),
	max: new Date("2100-01-01T00:00:00.000Z"),
	noInvalidDate: true,
});

type Spec = {
	store_id: (typeof STORE_IDS)[number];
	version: (typeof VERSIONS)[number];
	content_idx: 0 | 1 | 2;
	parents: Array<{ store_id: (typeof STORE_IDS)[number]; version: (typeof VERSIONS)[number] }>;
	created_at: Date;
	invoked_at: Date | undefined;
	tags: string[] | undefined;
	with_obs: boolean;
};

const spec_arb: fc.Arbitrary<Spec> = fc.record({
	store_id: fc.constantFrom(...STORE_IDS),
	version: fc.constantFrom(...VERSIONS),
	content_idx: fc.constantFrom(0, 1, 2),
	parents: fc.array(fc.record({ store_id: fc.constantFrom(...STORE_IDS), version: fc.constantFrom(...VERSIONS) }), {
		maxLength: 2,
	}),
	created_at: date_arb,
	invoked_at: fc.option(date_arb, { nil: undefined }),
	tags: fc.option(fc.array(fc.constantFrom("draft", "reviewed", "hot"), { maxLength: 3 }), { nil: undefined }),
	with_obs: fc.boolean(),
});

const specs_arb = fc.uniqueArray(spec_arb, {
	selector: (s) => `${s.store_id}:${s.version}`,
	minLength: 1,
	maxLength: 12,
});

type NormMeta = {
	store_id: string;
	version: string;
	parents: ReadonlyArray<{ store_id: string; version: string }>;
	created_at: number;
	invoked_at?: number;
	content_hash: string;
	content_type: string;
	size_bytes: number;
	data_key: string;
	tags?: readonly string[];
};

const norm_meta = (m: SnapshotMeta): NormMeta => ({
	store_id: m.store_id,
	version: m.version,
	parents: m.parents.map((p) => ({ store_id: p.store_id, version: p.version })),
	created_at: m.created_at.getTime(),
	...(m.invoked_at === undefined ? {} : { invoked_at: m.invoked_at.getTime() }),
	content_hash: m.content_hash,
	content_type: m.content_type,
	size_bytes: m.size_bytes,
	data_key: m.data_key,
	...(m.tags === undefined ? {} : { tags: [...m.tags] }),
});

const canonical = (metas: SnapshotMeta[]): NormMeta[] =>
	metas.map(norm_meta).toSorted((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));

async function seed(backend: Backend, specs: readonly Spec[]): Promise<number> {
	let observations = 0;
	for (const [index, spec] of specs.entries()) {
		const content = CONTENTS[spec.content_idx];
		const data_key = `${spec.store_id}/${content.hash}`;
		const meta: SnapshotMeta = {
			store_id: spec.store_id,
			version: spec.version,
			parents: spec.parents,
			created_at: spec.created_at,
			invoked_at: spec.invoked_at,
			content_hash: content.hash,
			content_type: "application/octet-stream",
			size_bytes: content.bytes.byteLength,
			data_key,
			tags: spec.tags,
		};
		const data_put = await backend.data.put(data_key, content.bytes);
		if (!data_put.ok) throw new Error(`seed: data.put failed (${data_put.error.kind})`);
		const meta_put = await backend.metadata.put(meta);
		if (!meta_put.ok) throw new Error(`seed: metadata.put failed (${meta_put.error.kind})`);

		if (spec.with_obs) {
			// Caller-supplied ids from a fixed pool; uniqueArray guarantees the
			// (store_id, version) pairs — and therefore the indices — are unique.
			if (!backend.observations) throw new Error("seed: backend has no observations client");
			const put = await backend.observations.put(note_type, {
				id: `obs_o${String(index)}`,
				source: { store_id: spec.store_id, version: spec.version },
				content: { text: `obs-${spec.store_id}-${spec.version}`, idx: index },
			});
			if (!put.ok) throw new Error(`seed: observations.put failed (${put.error.kind})`);
			observations++;
		}
	}
	return observations;
}

/**
 * Canonical observation rows per store, sorted by id — the fidelity oracle
 * for the observation pass (see the integration suite for per-field asserts).
 */
async function canonical_observations(backend: Backend, store_id: string): Promise<Array<[string, string]>> {
	if (!backend.observations) throw new Error("expected an observations client");
	const rows: Array<[string, string]> = [];
	for await (const obs of backend.observations.query({ source_store: store_id })) {
		const canon = canonical_json(observation_to_row(obs));
		if (!canon.ok) {
			const message = "message" in canon.error ? (canon.error.message ?? canon.error.kind) : canon.error.kind;
			throw new Error(`canonical_json failed: ${message}`);
		}
		rows.push([obs.id, canon.value]);
	}
	return rows.toSorted((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

async function collect(backend: Backend, store_id: string): Promise<SnapshotMeta[]> {
	const out: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta);
	return out;
}

describe("property: copy() — memory to memory", () => {
	test("second run copies nothing (idempotency) and dest listing matches source (fidelity)", async () => {
		await fc.assert(
			fc.asyncProperty(specs_arb, async (specs) => {
				const source = create_memory_backend();
				const observation_total = await seed(source, specs);
				const dest = create_memory_backend();

				const first = await copy(source, dest, { observations: true });
				if (!first.ok) throw new Error(`copy() failed: ${first.error.kind}`);
				if (!first.value.observations) throw new Error("first copy() summary has no observations field");
				if (first.value.observations.copied !== observation_total || first.value.observations.skipped !== 0) {
					throw new Error(
						`first copy() observation counts ${JSON.stringify(first.value.observations)} != { copied: ${String(observation_total)}, skipped: 0 }`,
					);
				}

				const second = await copy(source, dest, { observations: true });
				if (!second.ok) throw new Error(`second copy() failed: ${second.error.kind}`);
				if (second.value.versions_copied !== 0 || second.value.data_objects_copied !== 0) {
					throw new Error(
						`copy() not idempotent: second run reported versions_copied=${String(second.value.versions_copied)}, data_objects_copied=${String(second.value.data_objects_copied)}`,
					);
				}
				if (!second.value.observations) throw new Error("second copy() summary has no observations field");
				if (second.value.observations.copied !== 0 || second.value.observations.skipped !== observation_total) {
					throw new Error(
						`copy() observations not idempotent: second run reported ${JSON.stringify(second.value.observations)} != { copied: 0, skipped: ${String(observation_total)} }`,
					);
				}

				const store_ids = [...new Set(specs.map((s) => s.store_id))];
				for (const store_id of store_ids) {
					const source_metas = canonical(await collect(source, store_id));
					const dest_metas = canonical(await collect(dest, store_id));
					if (!Bun.deepEquals(source_metas, dest_metas)) {
						throw new Error(
							`dest listing for store "${store_id}" diverges from source:\n  source: ${JSON.stringify(source_metas)}\n  dest:   ${JSON.stringify(dest_metas)}`,
						);
					}
					const source_rows = await canonical_observations(source, store_id);
					const dest_rows = await canonical_observations(dest, store_id);
					if (!Bun.deepEquals(source_rows, dest_rows)) {
						throw new Error(
							`dest observation rows for store "${store_id}" diverge from source:\n  source: ${JSON.stringify(source_rows)}\n  dest:   ${JSON.stringify(dest_rows)}`,
						);
					}
				}
			}),
			{ numRuns: 200 },
		);
	});

	test("batched and per-version paths are equivalent (memory dest, chunked commits)", async () => {
		await fc.assert(
			fc.asyncProperty(specs_arb, async (specs) => {
				const source = create_memory_backend();
				await seed(source, specs);

				// batch_size 1 forces one apply_batch chunk per version, so chunk
				// boundaries are exercised even for short histories. The
				// per-version arm keeps apply_batch (observations commit through
				// it) and forces the per-version snapshot path with batch: false.
				const batched_dest = create_memory_backend();
				const per_dest = create_memory_backend();

				const batched = await copy(source, batched_dest, { batch_size: 1, observations: true });
				const per_version = await copy(source, per_dest, { batch: false, observations: true });
				if (!batched.ok || !per_version.ok) {
					throw new Error(
						`copy() failed: batched=${batched.ok ? "ok" : batched.error.kind} per_version=${per_version.ok ? "ok" : per_version.error.kind}`,
					);
				}
				if (!Bun.deepEquals(batched.value, per_version.value)) {
					throw new Error(
						`summaries diverge:\n  batched:     ${JSON.stringify(batched.value)}\n  per_version: ${JSON.stringify(per_version.value)}`,
					);
				}

				for (const store_id of STORE_IDS) {
					const batched_metas = canonical(await collect(batched_dest, store_id));
					const per_metas = canonical(await collect(per_dest, store_id));
					if (!Bun.deepEquals(batched_metas, per_metas)) {
						throw new Error(
							`dest listing for store "${store_id}" diverges between paths:\n  batched:     ${JSON.stringify(batched_metas)}\n  per_version: ${JSON.stringify(per_metas)}`,
						);
					}
					const batched_rows = await canonical_observations(batched_dest, store_id);
					const per_rows = await canonical_observations(per_dest, store_id);
					if (!Bun.deepEquals(batched_rows, per_rows)) {
						throw new Error(
							`dest observation rows for store "${store_id}" diverge between paths:\n  batched:     ${JSON.stringify(batched_rows)}\n  per_version: ${JSON.stringify(per_rows)}`,
						);
					}
				}
			}),
			{ numRuns: 200 },
		);
	});
});
