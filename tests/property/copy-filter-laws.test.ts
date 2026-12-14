/**
 * Property test for `copy()`'s filter stage (copy.ts, plan task 1.2 /
 * AD-3, AD-4): memory → memory, generated snapshot sets with entity keys.
 *
 * Four laws, each run against a generated commit-path variant (the batched
 * default and `batch: false` — the per-version path):
 * - `filter: () => true` ≡ no filter: same dest state and same summary
 *   counts (versions_filtered stripped from the filtered run and asserted 0)
 * - `filter: () => false`: dest unchanged, every candidate (a source
 *   version not already present at the pre-seeded dest) counted in
 *   versions_filtered, nothing transferred
 * - `skip_unchanged`: within each entity group's dest listing
 *   (oldest-first), no newly landed version shares a content_hash with the
 *   version immediately before it
 * - dry-run parity: for any generated filter, the dry run's
 *   versions_copied / versions_skipped / versions_filtered equal the real
 *   run's, and the dry dest stays untouched
 *
 * created_at is unique WITHIN each entity group by construction
 * (`tick * |versions| + version_index`), so the group's dest listing order
 * (created_at desc + insertion tie-break) is deterministic and the
 * adjacency assertion in the skip_unchanged law is order-stable even under
 * `parallel_map`'s nondeterministic dest put order (which only matters
 * among equal created_at). The specs are unique per `(store_id, version)`
 * (the identity `copy()` dedups on), so a source never seeds the same
 * version twice.
 *
 * Plain `fc.*` arbitraries only (no `testing.compose`) and
 * `endOnFailure: true` on every law, per AGENTS.md's fast-check gotchas.
 * The dest-side data blobs are never verified here (no hash-checking in
 * `copy()`), so content hashes are plain pool labels; source data IS
 * seeded, because accepted candidates transfer real blobs.
 */

import { describe, test } from "bun:test";
import fc from "fast-check";
import { copy, skip_unchanged, type CopyFilter, type CopyOpts, type CopySummary } from "../../copy.js";
import { create_memory_backend } from "../../backend/memory.js";
import { entity_group } from "../../entity-group.js";
import type { Backend, SnapshotMeta } from "../../types.js";

const STORES = ["alpha", "beta"] as const;
const ENTITIES = ["e1", "e2", "e3"] as const;
const VERSIONS = ["v1", "v2", "v3", "v4", "v5", "v6"] as const;
const HASHES = ["h0", "h1", "h2", "h3"] as const;

const HASH_BYTES: Record<(typeof HASHES)[number], Uint8Array> = {
	h0: new TextEncoder().encode("content-h0"),
	h1: new TextEncoder().encode("content-h1"),
	h2: new TextEncoder().encode("content-h2"),
	h3: new TextEncoder().encode("content-h3"),
};

const BASE_MS = Date.UTC(2026, 0, 1);

type Spec = {
	store_id: (typeof STORES)[number];
	version: (typeof VERSIONS)[number];
	entity_key: string | undefined;
	hash: (typeof HASHES)[number];
	tick: number;
};

const spec_arb: fc.Arbitrary<Spec> = fc.record({
	store_id: fc.constantFrom(...STORES),
	version: fc.constantFrom(...VERSIONS),
	entity_key: fc.option(fc.constantFrom(...ENTITIES), { nil: undefined }),
	hash: fc.constantFrom(...HASHES),
	tick: fc.nat({ max: 30 }),
});

const specs_arb: fc.Arbitrary<Spec[]> = fc.uniqueArray(spec_arb, {
	selector: (spec) => `${spec.store_id}:${spec.version}`,
	minLength: 1,
	maxLength: 20,
});

/** Unique per entity group: same group ⇒ different (tick, version) ⇒ different minute. */
const created_at_of = (spec: Spec): Date =>
	new Date(BASE_MS + (spec.tick * VERSIONS.length + VERSIONS.indexOf(spec.version)) * 60_000);

const meta_of = (spec: Spec): SnapshotMeta => ({
	store_id: spec.store_id,
	version: spec.version,
	parents: [],
	created_at: created_at_of(spec),
	content_hash: `hash-${spec.hash}`,
	content_type: "application/octet-stream",
	size_bytes: HASH_BYTES[spec.hash].byteLength,
	data_key: `${spec.store_id}/${spec.hash}`,
	...(spec.entity_key === undefined ? {} : { entity_key: spec.entity_key }),
});

async function seed(backend: Backend, specs: readonly Spec[]): Promise<void> {
	for (const spec of specs) {
		const data_put = await backend.data.put(meta_of(spec).data_key, HASH_BYTES[spec.hash]);
		if (!data_put.ok) throw new Error(`seed: data.put failed (${data_put.error.kind})`);
		const meta_put = await backend.metadata.put(meta_of(spec));
		if (!meta_put.ok) throw new Error(`seed: metadata.put failed (${meta_put.error.kind})`);
	}
}

async function collect(backend: Backend, store_id: string): Promise<SnapshotMeta[]> {
	const out: SnapshotMeta[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta);
	return out;
}

type NormMeta = { version: string; entity_key: string | undefined; content_hash: string; created_at: number };

const norm = (meta: SnapshotMeta): NormMeta => ({
	version: meta.version,
	entity_key: meta.entity_key,
	content_hash: meta.content_hash,
	created_at: meta.created_at.getTime(),
});

const canonical = (metas: readonly SnapshotMeta[]): NormMeta[] =>
	metas.map(norm).toSorted((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));

const listing_of = async (backend: Backend): Promise<Record<string, NormMeta[]>> => {
	const out: Record<string, NormMeta[]> = {};
	for (const store_id of STORES) out[store_id] = canonical(await collect(backend, store_id));
	return out;
};

const PATHS: ReadonlyArray<CopyOpts> = [{}, { batch: false }];

const strip_filtered = (summary: CopySummary): Omit<CopySummary, "versions_filtered"> => ({
	stores: summary.stores,
	versions_copied: summary.versions_copied,
	versions_skipped: summary.versions_skipped,
	data_objects_copied: summary.data_objects_copied,
	data_objects_skipped: summary.data_objects_skipped,
	bytes_copied: summary.bytes_copied,
	dry_run: summary.dry_run,
	...(summary.observations !== undefined && { observations: summary.observations }),
});

const newer_than: CopyFilter = (candidate, existing) =>
	existing === undefined || candidate.created_at > existing.created_at;

const FILTERS: ReadonlyArray<CopyFilter> = [() => true, () => false, skip_unchanged, newer_than];

describe("property: copy() filter laws", () => {
	test("filter () => true is equivalent to no filter (dest state and counts)", async () => {
		await fc.assert(
			fc.asyncProperty(specs_arb, fc.constantFrom(...PATHS), async (specs, path) => {
				const source = create_memory_backend();
				await seed(source, specs);
				const filtered_dest = create_memory_backend();
				const plain_dest = create_memory_backend();

				const with_filter = await copy(source, filtered_dest, { ...path, filter: () => true });
				if (!with_filter.ok) throw new Error(`filtered copy failed: ${with_filter.error.kind}`);
				const without_filter = await copy(source, plain_dest, { ...path });
				if (!without_filter.ok) throw new Error(`plain copy failed: ${without_filter.error.kind}`);

				if (with_filter.value.versions_filtered !== 0) {
					throw new Error(`() => true filtered ${String(with_filter.value.versions_filtered)} versions`);
				}
				const filtered_summary = strip_filtered(with_filter.value);
				if (!Bun.deepEquals(filtered_summary, without_filter.value)) {
					throw new Error(
						`summaries diverge:\n  filtered: ${JSON.stringify(filtered_summary)}\n  plain:    ${JSON.stringify(without_filter.value)}`,
					);
				}

				const filtered_listing = await listing_of(filtered_dest);
				const plain_listing = await listing_of(plain_dest);
				if (!Bun.deepEquals(filtered_listing, plain_listing)) {
					throw new Error(
						`dest listings diverge:\n  filtered: ${JSON.stringify(filtered_listing)}\n  plain:    ${JSON.stringify(plain_listing)}`,
					);
				}
			}),
			{ numRuns: 50, endOnFailure: true },
		);
	});

	test("filter () => false leaves the dest unchanged and filters every candidate", async () => {
		await fc.assert(
			fc.asyncProperty(specs_arb, fc.constantFrom(...PATHS), async (specs, path) => {
				const source = create_memory_backend();
				await seed(source, specs);
				const dest = create_memory_backend();
				const present_specs = specs.filter((spec) => spec.tick % 2 === 0);
				for (const spec of present_specs) {
					const put = await dest.metadata.put(meta_of(spec));
					if (!put.ok) throw new Error(`dest seed: metadata.put failed (${put.error.kind})`);
				}
				const before = await listing_of(dest);

				const result = await copy(source, dest, { ...path, filter: () => false });
				if (!result.ok) throw new Error(`copy failed: ${result.error.kind}`);
				const summary = result.value;

				const expected_candidates = specs.length - present_specs.length;
				if (summary.versions_copied !== 0) {
					throw new Error(`() => false copied ${String(summary.versions_copied)} versions`);
				}
				// versions_skipped keeps meaning "already present at dest" — that
				// is exactly the pre-seeded half; the rest are candidates and all
				// filtered.
				if (summary.versions_skipped !== present_specs.length) {
					throw new Error(
						`versions_skipped ${String(summary.versions_skipped)} != pre-seeded ${String(present_specs.length)}`,
					);
				}
				if (summary.versions_filtered !== expected_candidates) {
					throw new Error(
						`versions_filtered ${String(summary.versions_filtered)} != candidate count ${String(expected_candidates)}`,
					);
				}
				if (summary.data_objects_copied !== 0 || summary.data_objects_skipped !== 0 || summary.bytes_copied !== 0) {
					throw new Error("() => false must not transfer any data");
				}

				const after = await listing_of(dest);
				if (!Bun.deepEquals(before, after)) {
					throw new Error(`dest changed:\n  before: ${JSON.stringify(before)}\n  after:  ${JSON.stringify(after)}`);
				}
			}),
			{ numRuns: 50, endOnFailure: true },
		);
	});

	test("skip_unchanged: no newly copied version repeats the previous hash in its group", async () => {
		await fc.assert(
			fc.asyncProperty(specs_arb, fc.constantFrom(...PATHS), async (specs, path) => {
				const source = create_memory_backend();
				await seed(source, specs);
				const dest = create_memory_backend();

				const result = await copy(source, dest, { ...path, filter: skip_unchanged });
				if (!result.ok) throw new Error(`copy failed: ${result.error.kind}`);
				const summary = result.value;
				const filtered_total = summary.versions_filtered;
				if (filtered_total === undefined) {
					throw new Error("summary has no versions_filtered despite a filter being set");
				}
				if (summary.versions_copied + filtered_total !== specs.length) {
					throw new Error(
						`copied ${String(summary.versions_copied)} + filtered ${String(filtered_total)} != candidates ${String(specs.length)}`,
					);
				}

				for (const store_id of STORES) {
					// The dest listing is newest-first; reversed it is oldest-first
					// with the earliest put first among created_at ties (all
					// distinct within a group here, so the order is total).
					const oldest_first = (await collect(dest, store_id)).toReversed();
					const groups = new Map<string, SnapshotMeta[]>();
					for (const meta of oldest_first) {
						const group = entity_group(meta);
						const seq = groups.get(group);
						if (seq) seq.push(meta);
						else groups.set(group, [meta]);
					}
					for (const [group, seq] of groups) {
						for (let index = 1; index < seq.length; index++) {
							const current = seq[index];
							const previous = seq[index - 1];
							if (current && previous && current.content_hash === previous.content_hash) {
								throw new Error(
									`store "${store_id}" group "${group}": version ${current.version} repeats ${previous.version}'s content_hash ${current.content_hash}`,
								);
							}
						}
					}
				}
			}),
			{ numRuns: 50, endOnFailure: true },
		);
	});

	test("dry_run parity: dry counts equal the real run's for any filter", async () => {
		await fc.assert(
			fc.asyncProperty(
				specs_arb,
				fc.constantFrom(...PATHS),
				fc.constantFrom(...FILTERS),
				async (specs, path, filter) => {
					const source = create_memory_backend();
					await seed(source, specs);
					const real_dest = create_memory_backend();
					const dry_dest = create_memory_backend();
					const present_specs = specs.filter((spec) => spec.tick % 3 === 0);
					for (const dest of [real_dest, dry_dest]) {
						for (const spec of present_specs) {
							const put = await dest.metadata.put(meta_of(spec));
							if (!put.ok) throw new Error(`dest seed: metadata.put failed (${put.error.kind})`);
						}
					}
					const dry_before = await listing_of(dry_dest);

					const dry = await copy(source, dry_dest, { ...path, filter, dry_run: true });
					if (!dry.ok) throw new Error(`dry copy failed: ${dry.error.kind}`);
					const real = await copy(source, real_dest, { ...path, filter });
					if (!real.ok) throw new Error(`real copy failed: ${real.error.kind}`);

					for (const field of ["versions_copied", "versions_skipped", "versions_filtered"] as const) {
						if (dry.value[field] !== real.value[field]) {
							throw new Error(`${field}: dry ${String(dry.value[field])} != real ${String(real.value[field])}`);
						}
					}
					if (dry.value.data_objects_copied !== 0 || dry.value.bytes_copied !== 0) {
						throw new Error("dry run must not copy data");
					}

					const dry_after = await listing_of(dry_dest);
					if (!Bun.deepEquals(dry_before, dry_after)) {
						throw new Error(
							`dry dest changed:\n  before: ${JSON.stringify(dry_before)}\n  after:  ${JSON.stringify(dry_after)}`,
						);
					}
				},
			),
			{ numRuns: 50, endOnFailure: true },
		);
	});
});
