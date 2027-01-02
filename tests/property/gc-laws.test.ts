/**
 * Property laws for `gc()` (plan filter-and-gc phase 2, AD-7..AD-13) over
 * generated multi-store histories, seeded DIRECTLY via `data.put` /
 * `metadata.put` / `observations.put` (no corpus builder, no store codec —
 * the same direct-seeding style as tests/property/copy-laws.test.ts).
 *
 * Histories: 2–3 stores, versions from a fixed pool keyed by
 * `${store_id}:${version}` (fc.uniqueArray selector), entities from a small
 * pool plus unkeyed, a 3-slot content pool whose data keys are SHARED across
 * stores (`blob-<idx>` — a custom data_key_fn layout, legal and the
 * aggressive case for the rescan), pooled `created_at` with ties, occasional
 * parent links to other specs, and pooled observation rows (`obs_g<n>` ids,
 * optional `derived_from` provenance). All arbitraries are plain `fc.*` —
 * no `testing.compose`, no `fc.gen()` shrink hazard — and every law runs
 * with `endOnFailure: true`, ~50 runs.
 *
 * The listing-order tie-break (newest-first, later-PUT-first on equal
 * `created_at`) is derived INDEPENDENTLY in `expected_outcome` from the seed
 * order, not read back from the backend, so a backend that violates the
 * documented listing contract fails here too.
 *
 * Laws:
 * 1. idempotent — a second run with the same options deletes nothing;
 * 2. safety — the surviving set equals the independently computed policy
 *    outcome (retention ∪ protect hook ∪ observation protection ∪
 *    non-selected stores, closed over parents to a fixpoint, repeated until
 *    a pass deletes nothing — law 6 drives that with chain-dense histories),
 *    which in particular keeps every policy-kept/protected/observation-protected or
 *    parent-of-survivor version, and every non-empty entity group keeps
 *    ≥ min(keep_latest, group size);
 * 3. no dangling — every surviving meta's data_key exists in data storage;
 * 4. dry-run parity — dry and real summaries agree exactly on all metadata
 *    fields (versions deleted/kept, per-store versions, observations_deleted
 *    presence/count); blob counts are plan-time in dry-run vs
 *    rescan-verified in the real run (shared blobs can make the real run
 *    free strictly less), so the law asserts dry ≥ real and pins the REAL
 *    count to the independently computed rescan-verified value;
 * 5. memory vs cloudflare-fake — equal summaries, surviving sets, and
 *    surviving observation ids for the same history and options.
 */

import { describe, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import { gc, type GcOpts, type GcStoreStats, type GcSummary } from "../../gc.js";
import { entity_group } from "../../entity-group.js";
import { with_error_tracking, type ErrorTracker } from "../../listing.js";
import { create_memory_backend } from "../../backend/memory.js";
import { create_cloudflare_backend } from "../../backend/cloudflare.js";
import { create_fake_d1, create_fake_r2 } from "../fakes/cloudflare.js";
import { corpus_snapshots, corpus_observations } from "../../schema.js";
import { define_observation_type } from "../../observations/index.js";
import type { Backend, EventHandler, SnapshotMeta } from "../../types.js";

const STORE_IDS = ["s1", "s2", "s3"] as const;
const VERSIONS = ["v1", "v2", "v3", "v4", "v5"] as const;

const CONTENTS = [
	{ bytes: new TextEncoder().encode("content-alpha-012345") },
	{ bytes: new TextEncoder().encode("content-beta-0123456789012345") },
	{ bytes: new TextEncoder().encode("content-gamma-012345678901234567890123456789") },
] as const;

const DATES = [0, 1, 2, 3, 4].map((hour) => new Date(Date.UTC(2024, 0, 1, hour)));

const note_type = define_observation_type("gc_law_note", z.object({}));

type Pointer = { store_id: string; version: string };

type Spec = {
	store_id: string;
	version: string;
	content_idx: 0 | 1 | 2;
	entity_key: string | undefined;
	created_at: Date;
	parents: Pointer[];
};

type ObsSeed = { id: string; source: Pointer; derived_from?: Pointer };

type Policy = {
	selected: string[];
	keep_latest: number;
	keep_newer_than: Date | undefined;
	obs_policy: "protect" | "cascade";
	protect_versions: string[];
};

type RunSpec = { specs: Spec[]; observations: ObsSeed[]; policy: Policy };

type RawRun = {
	specs: Array<{
		store_id: string;
		version: string;
		content_idx: 0 | 1 | 2;
		entity_key: string | undefined;
		created_at: Date;
	}>;
	links: Array<{ child: number; parent: number }>;
	obs: Array<{ spec_idx: number; derived_idx: number | undefined }>;
	policy: {
		selected: string[];
		keep_latest: 1 | 2 | 3;
		keep_newer_than: Date | undefined;
		obs_policy: "protect" | "cascade";
		protect_versions: string[];
	};
};

const spec_arb = fc.record({
	store_id: fc.constantFrom(...STORE_IDS),
	version: fc.constantFrom(...VERSIONS),
	content_idx: fc.constantFrom(0, 1, 2),
	entity_key: fc.option(fc.constantFrom("e1", "e2"), { nil: undefined }),
	created_at: fc.constantFrom(...DATES),
});

const links_arb = fc.array(fc.record({ child: fc.nat({ max: 11 }), parent: fc.nat({ max: 11 }) }), { maxLength: 4 });

const obs_arb = fc.array(
	fc.record({ spec_idx: fc.nat({ max: 11 }), derived_idx: fc.option(fc.nat({ max: 11 }), { nil: undefined }) }),
	{
		maxLength: 5,
	},
);

const run_arb = fc.record({
	specs: fc.uniqueArray(spec_arb, { selector: (s) => `${s.store_id}:${s.version}`, minLength: 1, maxLength: 12 }),
	links: links_arb,
	obs: obs_arb,
	policy: fc.record({
		selected: fc.uniqueArray(fc.constantFrom(...STORE_IDS), { minLength: 1, maxLength: STORE_IDS.length }),
		keep_latest: fc.constantFrom(1, 2, 3),
		keep_newer_than: fc.option(fc.constantFrom(...DATES), { nil: undefined }),
		obs_policy: fc.constantFrom("protect", "cascade"),
		protect_versions: fc.uniqueArray(fc.constantFrom(...VERSIONS)),
	}),
});

/** Materialises generated raw draws into a seedable run (parent links + observation ids). */
const build_run = (raw: RawRun): RunSpec => {
	const specs: Spec[] = raw.specs.map((spec) => ({ ...spec, parents: [] }));
	for (const link of raw.links) {
		const child = specs[link.child];
		const parent = specs[link.parent];
		if (child === undefined || parent === undefined || link.child === link.parent) continue;
		child.parents.push({ store_id: parent.store_id, version: parent.version });
	}
	const observations: ObsSeed[] = raw.obs.flatMap((obs, index) => {
		const source = raw.specs[obs.spec_idx];
		if (source === undefined) return [];
		const derived = obs.derived_idx === undefined ? undefined : raw.specs[obs.derived_idx];
		return [
			{
				id: `obs_g${String(index)}`,
				source: { store_id: source.store_id, version: source.version },
				...(derived === undefined ? {} : { derived_from: { store_id: derived.store_id, version: derived.version } }),
			},
		];
	});
	return { specs, observations, policy: raw.policy };
};

const data_key_of = (spec: Pick<Spec, "content_idx">): string => `blob-${String(spec.content_idx)}`;

const vkey = (pointer: Pick<SnapshotMeta, "store_id" | "version">): string => `${pointer.store_id}|${pointer.version}`;

async function seed(backend: Backend, run: RunSpec): Promise<void> {
	for (const spec of run.specs) {
		const content = CONTENTS[spec.content_idx];
		const data_put = await backend.data.put(data_key_of(spec), content.bytes);
		if (!data_put.ok) throw new Error(`seed data.put failed: ${data_put.error.kind}`);
		const meta: SnapshotMeta = {
			store_id: spec.store_id,
			version: spec.version,
			parents: spec.parents,
			created_at: spec.created_at,
			content_hash: `hash-${String(spec.content_idx)}`,
			content_type: "application/octet-stream",
			size_bytes: content.bytes.byteLength,
			data_key: data_key_of(spec),
			...(spec.entity_key === undefined ? {} : { entity_key: spec.entity_key }),
		};
		const meta_put = await backend.metadata.put(meta);
		if (!meta_put.ok) throw new Error(`seed metadata.put failed: ${meta_put.error.kind}`);
	}
	if (!backend.observations) throw new Error("seed: backend has no observations client");
	for (const obs of run.observations) {
		const put = await backend.observations.put(note_type, {
			id: obs.id,
			source: obs.source,
			content: {},
			...(obs.derived_from === undefined ? {} : { derived_from: [obs.derived_from] }),
		});
		if (!put.ok) throw new Error(`seed observations.put failed (${obs.id}): ${put.error.kind}`);
	}
}

type Expected = {
	survivors: Set<string>;
	deleted_by_store: Map<string, Spec[]>;
	kept_by_store: Map<string, number>;
	obs_deleted_ids: string[];
	blob_plan: Map<string, { bytes: number; store: string }>;
	real_deleted_keys: string[];
	real_bytes: number;
};

/**
 * One non-iterating gc pass: which versions survive and which observations
 * cascade, treating every observation present as protecting. Retention iterates each selected store's newest-first listing
 * (derived from seed order: `created_at` desc, later seed index first on
 * ties — the documented listing contract) keeping the first `keep_latest`
 * per entity group plus everything at/after `keep_newer_than`; then the
 * protect hook (candidates only), observation pointers, all non-selected
 * stores, and the parents fixpoint.
 */
const single_pass = (run: RunSpec): { survivors: Set<string>; obs_deleted_ids: string[] } => {
	const { specs, observations, policy } = run;
	const by_id = new Map(specs.map((spec) => [vkey(spec), spec]));
	const selected = new Set(policy.selected);
	const listing_for = listing_of(specs);

	const survivors = new Set<string>();
	for (const store_id of policy.selected) {
		const seen = new Map<string, number>();
		for (const spec of listing_for(store_id)) {
			const group = entity_group(spec);
			const position = seen.get(group) ?? 0;
			seen.set(group, position + 1);
			const id = vkey(spec);
			const retained = position < policy.keep_latest;
			const newer =
				policy.keep_newer_than !== undefined && spec.created_at.getTime() >= policy.keep_newer_than.getTime();
			if (retained || newer) survivors.add(id);
		}
	}
	for (const store_id of policy.selected) {
		for (const spec of listing_for(store_id)) {
			if (!survivors.has(vkey(spec)) && policy.protect_versions.includes(spec.version)) survivors.add(vkey(spec));
		}
	}
	const pointers_of = (obs: ObsSeed): Pointer[] =>
		policy.obs_policy === "protect"
			? [obs.source, ...(obs.derived_from === undefined ? [] : [obs.derived_from])]
			: obs.derived_from === undefined
				? []
				: [obs.derived_from];
	for (const obs of observations) {
		for (const pointer of pointers_of(obs)) {
			if (by_id.has(vkey(pointer))) survivors.add(vkey(pointer));
		}
	}
	for (const spec of specs) {
		if (!selected.has(spec.store_id)) survivors.add(vkey(spec));
	}
	const queue = [...survivors];
	while (queue.length > 0) {
		const id = queue.pop();
		if (id === undefined) break;
		const spec = by_id.get(id);
		if (spec === undefined) continue;
		for (const parent of spec.parents) {
			const pid = vkey(parent);
			if (by_id.has(pid) && !survivors.has(pid)) {
				survivors.add(pid);
				queue.push(pid);
			}
		}
	}

	const obs_deleted_ids =
		policy.obs_policy === "cascade"
			? observations
					.filter((obs) => {
						const sid = vkey(obs.source);
						const source = by_id.get(sid);
						return source !== undefined && selected.has(source.store_id) && !survivors.has(sid);
					})
					.map((obs) => obs.id)
			: [];
	return { survivors, obs_deleted_ids };
};

/** Newest-first per store: `created_at` desc, later seed index first on ties — the documented listing contract. */
const listing_of = (specs: Spec[]) => {
	const indexed = specs.map((spec, index) => ({ spec, index }));
	return (store_id: string): Spec[] =>
		indexed
			.filter((entry) => entry.spec.store_id === store_id)
			.toSorted((a, b) => {
				const by_date = b.spec.created_at.getTime() - a.spec.created_at.getTime();
				return by_date !== 0 ? by_date : b.index - a.index;
			})
			.map((entry) => entry.spec);
};

/** The end state of repeating `single_pass` on what is left until it deletes nothing. */
const settle = (run: RunSpec): { survivors: Set<string>; obs_deleted_ids: string[] } => {
	const pass = single_pass(run);
	const specs = run.specs.filter((spec) => pass.survivors.has(vkey(spec)));
	const observations = run.observations.filter((obs) => !pass.obs_deleted_ids.includes(obs.id));
	if (specs.length === run.specs.length && observations.length === run.observations.length) return pass;
	const rest = settle({ ...run, specs, observations });
	return { survivors: rest.survivors, obs_deleted_ids: [...pass.obs_deleted_ids, ...rest.obs_deleted_ids] };
};

/** The independently computed outcome: what ONE gc() run should delete and free. */
const expected_outcome = (run: RunSpec): Expected => {
	const { specs, policy } = run;
	const { survivors, obs_deleted_ids } = settle(run);
	const listing_for = listing_of(specs);

	const deleted_by_store = new Map<string, Spec[]>();
	const kept_by_store = new Map<string, number>();
	for (const store_id of policy.selected) {
		const listed = listing_for(store_id);
		const deleted = listed.filter((spec) => !survivors.has(vkey(spec)));
		deleted_by_store.set(store_id, deleted);
		kept_by_store.set(store_id, listed.length - deleted.length);
	}

	const blob_plan = new Map<string, { bytes: number; store: string }>();
	for (const store_id of policy.selected) {
		for (const spec of deleted_by_store.get(store_id) ?? []) {
			const key = data_key_of(spec);
			if (!blob_plan.has(key)) {
				blob_plan.set(key, { bytes: CONTENTS[spec.content_idx].bytes.byteLength, store: store_id });
			}
		}
	}
	const referenced_by_survivors = new Set(specs.filter((spec) => survivors.has(vkey(spec))).map(data_key_of));
	const real_deleted_keys = [...blob_plan.keys()].filter((key) => !referenced_by_survivors.has(key));
	return {
		survivors,
		deleted_by_store,
		kept_by_store,
		obs_deleted_ids,
		blob_plan,
		real_deleted_keys,
		real_bytes: real_deleted_keys.reduce((sum, key) => sum + (blob_plan.get(key)?.bytes ?? 0), 0),
	};
};

const gc_opts = (policy: Policy, tracker: ErrorTracker): GcOpts => ({
	stores: policy.selected as [string, ...string[]],
	tracker,
	keep_latest: policy.keep_latest,
	...(policy.keep_newer_than !== undefined && { keep_newer_than: policy.keep_newer_than }),
	protect: (meta: SnapshotMeta) => policy.protect_versions.includes(meta.version),
	observations: policy.obs_policy,
});

type GcResult = Awaited<ReturnType<typeof gc>>;

const describe_error = (result: GcResult): string =>
	result.ok
		? "ok"
		: "message" in result.error
			? `${result.error.kind}: ${String(result.error.message)}`
			: result.error.kind;

const make_memory = (on_event: EventHandler): Backend => create_memory_backend({ on_event });

const make_cloudflare = (on_event: EventHandler): Backend =>
	create_cloudflare_backend({
		d1: create_fake_d1([corpus_snapshots, corpus_observations]),
		r2: create_fake_r2(),
		on_event,
	});

const per_store_blobs = (expected: Expected, keys: readonly string[]): Record<string, GcStoreStats> => {
	const blob_stats = new Map<string, { blobs: number; bytes: number }>();
	for (const key of keys) {
		const info = expected.blob_plan.get(key);
		if (info === undefined) continue;
		const current = blob_stats.get(info.store) ?? { blobs: 0, bytes: 0 };
		blob_stats.set(info.store, { blobs: current.blobs + 1, bytes: current.bytes + info.bytes });
	}
	const record: Record<string, GcStoreStats> = {};
	for (const store_id of expected.deleted_by_store.keys()) {
		record[store_id] = {
			versions_deleted: expected.deleted_by_store.get(store_id)?.length ?? 0,
			versions_kept: expected.kept_by_store.get(store_id) ?? 0,
			blobs_deleted: blob_stats.get(store_id)?.blobs ?? 0,
			bytes_freed: blob_stats.get(store_id)?.bytes ?? 0,
		};
	}
	return record;
};

const assert_summary_common = (
	summary: GcSummary,
	expected: Expected,
	run: RunSpec,
	per_store_keys: readonly string[],
): void => {
	const versions_deleted = [...expected.deleted_by_store.values()].reduce((total, list) => total + list.length, 0);
	const versions_kept = [...expected.kept_by_store.values()].reduce((total, kept) => total + kept, 0);
	if (summary.versions_deleted !== versions_deleted || summary.versions_kept !== versions_kept) {
		throw new Error(
			`summary totals diverge: got versions_deleted=${String(summary.versions_deleted)} versions_kept=${String(summary.versions_kept)}, expected ${String(versions_deleted)}/${String(versions_kept)}`,
		);
	}
	if (!Bun.deepEquals(summary.per_store, per_store_blobs(expected, per_store_keys))) {
		throw new Error(
			`per_store diverges: ${JSON.stringify(summary.per_store)} != ${JSON.stringify(per_store_blobs(expected, per_store_keys))}`,
		);
	}
	if (!Bun.deepEquals(summary.stores, run.policy.selected)) {
		throw new Error(`summary.stores ${JSON.stringify(summary.stores)} != ${JSON.stringify(run.policy.selected)}`);
	}
	if (run.policy.obs_policy === "cascade") {
		if (summary.observations_deleted !== expected.obs_deleted_ids.length) {
			throw new Error(
				`observations_deleted ${String(summary.observations_deleted)} != expected ${String(expected.obs_deleted_ids.length)}`,
			);
		}
	} else if ("observations_deleted" in summary) {
		throw new Error("observations_deleted present without observations: cascade");
	}
};

const assert_dry_summary = (summary: GcSummary, expected: Expected, run: RunSpec): void => {
	if (!summary.dry_run) throw new Error("dry summary has dry_run false");
	assert_summary_common(summary, expected, run, [...expected.blob_plan.keys()]);
	const plan_bytes = [...expected.blob_plan.values()].reduce((total, info) => total + info.bytes, 0);
	if (summary.blobs_deleted !== expected.blob_plan.size || summary.bytes_freed !== plan_bytes) {
		throw new Error(
			`dry blob totals diverge: got blobs=${String(summary.blobs_deleted)} bytes=${String(summary.bytes_freed)}, expected ${String(expected.blob_plan.size)}/${String(plan_bytes)}`,
		);
	}
};

const assert_real_summary = (summary: GcSummary, expected: Expected, run: RunSpec): void => {
	if (summary.dry_run) throw new Error("real summary has dry_run true");
	assert_summary_common(summary, expected, run, expected.real_deleted_keys);
	if (summary.blobs_deleted !== expected.real_deleted_keys.length || summary.bytes_freed !== expected.real_bytes) {
		throw new Error(
			`real blob totals diverge: got blobs=${String(summary.blobs_deleted)} bytes=${String(summary.bytes_freed)}, expected ${String(expected.real_deleted_keys.length)}/${String(expected.real_bytes)}`,
		);
	}
};

const surviving_versions = async (backend: Backend): Promise<Map<string, string[]>> => {
	const per_store = new Map<string, string[]>();
	for (const store_id of STORE_IDS) {
		const versions: string[] = [];
		for await (const meta of backend.metadata.list(store_id)) versions.push(meta.version);
		per_store.set(store_id, versions.toSorted());
	}
	return per_store;
};

const surviving_obs_ids = async (backend: Backend): Promise<string[]> => {
	if (!backend.observations) throw new Error("backend has no observations client");
	const ids: string[] = [];
	for await (const obs of backend.observations.query()) ids.push(obs.id);
	return ids.toSorted();
};

const assert_surviving_set = async (backend: Backend, run: RunSpec, expected: Expected): Promise<void> => {
	const actual = await surviving_versions(backend);
	for (const store_id of STORE_IDS) {
		const wanted = run.specs
			.filter((spec) => spec.store_id === store_id && expected.survivors.has(vkey(spec)))
			.map((spec) => spec.version)
			.toSorted();
		const got = actual.get(store_id) ?? [];
		if (!Bun.deepEquals(got, wanted)) {
			throw new Error(
				`surviving versions for "${store_id}": ${JSON.stringify(got)} != expected ${JSON.stringify(wanted)}`,
			);
		}
	}
};

const assert_no_dangling = async (backend: Backend, run: RunSpec, expected: Expected): Promise<void> => {
	for (const store_id of STORE_IDS) {
		for await (const meta of backend.metadata.list(store_id)) {
			if (!expected.survivors.has(vkey(meta))) continue;
			if (!(await backend.data.exists(meta.data_key))) {
				throw new Error(`dangling survivor ${meta.store_id}/${meta.version}: blob ${meta.data_key} missing`);
			}
		}
	}
};

const assert_obs_rows = async (backend: Backend, run: RunSpec, expected: Expected): Promise<void> => {
	const actual = await surviving_obs_ids(backend);
	const deleted = new Set(expected.obs_deleted_ids);
	const wanted = run.observations
		.map((obs) => obs.id)
		.filter((id) => !deleted.has(id))
		.toSorted();
	if (!Bun.deepEquals(actual, wanted)) {
		throw new Error(`surviving observation ids ${JSON.stringify(actual)} != expected ${JSON.stringify(wanted)}`);
	}
};

type RunResult = {
	backend: Backend;
	expected: Expected;
	dry: GcSummary;
	summary: GcSummary;
	versions: Map<string, string[]>;
	obs_ids: string[];
	tracker: ErrorTracker;
};

/** Seeds a fresh backend, runs dry + real gc, and asserts every summary/state law. */
const execute = async (make: (on_event: EventHandler) => Backend, run: RunSpec): Promise<RunResult> => {
	const { on_event, tracker } = with_error_tracking();
	const backend = make(on_event);
	await seed(backend, run);
	const expected = expected_outcome(run);
	const opts = gc_opts(run.policy, tracker);

	const dry = await gc(backend, { ...opts, dry_run: true });
	if (!dry.ok) throw new Error(`dry gc failed — ${describe_error(dry)}`);
	assert_dry_summary(dry.value, expected, run);

	const real = await gc(backend, { ...opts });
	if (!real.ok) throw new Error(`real gc failed — ${describe_error(real)}`);
	assert_real_summary(real.value, expected, run);

	await assert_surviving_set(backend, run, expected);
	await assert_no_dangling(backend, run, expected);
	await assert_obs_rows(backend, run, expected);

	return {
		backend,
		expected,
		dry: dry.value,
		summary: real.value,
		versions: await surviving_versions(backend),
		obs_ids: await surviving_obs_ids(backend),
		tracker,
	};
};

/** Chain-dense histories: one store, cascade, many observations that all carry provenance. */
const chain_arb = fc.record({
	specs: fc.uniqueArray(
		spec_arb.map((spec) => ({ ...spec, store_id: "s1", entity_key: undefined })),
		{ selector: (s) => s.version, minLength: 2, maxLength: 5 },
	),
	links: fc.constant([] as RawRun["links"]),
	obs: fc.array(fc.record({ spec_idx: fc.nat({ max: 4 }), derived_idx: fc.nat({ max: 4 }) }), {
		minLength: 2,
		maxLength: 8,
	}),
	policy: fc.constant<RawRun["policy"]>({
		selected: ["s1"],
		keep_latest: 1,
		keep_newer_than: undefined,
		obs_policy: "cascade",
		protect_versions: [],
	}),
});

const second_run_deletes_nothing = fc.asyncProperty(run_arb, async (raw) => {
	const run = build_run(raw);
	const done = await execute(make_memory, run);
	const second = await gc(done.backend, gc_opts(run.policy, done.tracker));
	if (!second.ok) throw new Error(`second gc failed — ${describe_error(second)}`);
	if (second.value.versions_deleted !== 0 || second.value.blobs_deleted !== 0) {
		throw new Error(
			`second run not idempotent: versions_deleted=${String(second.value.versions_deleted)} blobs_deleted=${String(second.value.blobs_deleted)}`,
		);
	}
	if (run.policy.obs_policy === "cascade" && second.value.observations_deleted !== 0) {
		throw new Error(`second run cascaded observations again: ${String(second.value.observations_deleted)}`);
	}
	if (second.value.versions_kept !== done.summary.versions_kept) {
		throw new Error(
			`second run versions_kept ${String(second.value.versions_kept)} != first run ${String(done.summary.versions_kept)}`,
		);
	}
	await assert_surviving_set(done.backend, run, done.expected);
	await assert_no_dangling(done.backend, run, done.expected);
});

describe("property: gc() laws", () => {
	const fc_options = { numRuns: 50, endOnFailure: true } as const;

	test("law 1: a second run with the same options deletes nothing (idempotent)", async () => {
		await fc.assert(second_run_deletes_nothing, fc_options);
	});

	test("law 1 regression: a cascaded observation's derived_from no longer needs a second run", async () => {
		await fc.assert(second_run_deletes_nothing, { ...fc_options, seed: 667805678, path: "45" });
	});

	test("law 6: one run reaches the end state of repeating single passes until nothing changes", async () => {
		await fc.assert(
			fc.asyncProperty(chain_arb, async (raw) => {
				await execute(make_memory, build_run(raw));
			}),
			fc_options,
		);
	});

	test("law 2: policy-kept/protected/observation-protected/parent versions survive; groups keep min(keep_latest, size)", async () => {
		await fc.assert(
			fc.asyncProperty(run_arb, async (raw) => {
				const run = build_run(raw);
				const done = await execute(make_memory, run);
				for (const store_id of run.policy.selected) {
					const group_sizes = new Map<string, number>();
					const group_of = new Map<string, string>();
					for (const spec of run.specs.filter((candidate) => candidate.store_id === store_id)) {
						const group = entity_group(spec);
						group_sizes.set(group, (group_sizes.get(group) ?? 0) + 1);
						group_of.set(spec.version, group);
					}
					const kept_per_group = new Map<string, number>();
					for (const version of done.versions.get(store_id) ?? []) {
						const group = group_of.get(version);
						if (group === undefined) throw new Error(`survivor ${version} has no spec in "${store_id}"`);
						kept_per_group.set(group, (kept_per_group.get(group) ?? 0) + 1);
					}
					for (const [group, size] of group_sizes) {
						const floor = Math.min(run.policy.keep_latest, size);
						const kept = kept_per_group.get(group) ?? 0;
						if (kept < floor) {
							throw new Error(
								`group ${JSON.stringify(group)} in "${store_id}": kept ${String(kept)} < floor ${String(floor)}`,
							);
						}
					}
				}
			}),
			fc_options,
		);
	});

	test("law 3: no surviving meta points at a missing blob", async () => {
		await fc.assert(
			fc.asyncProperty(run_arb, async (raw) => {
				const run = build_run(raw);
				const done = await execute(make_memory, run);
				await assert_no_dangling(done.backend, run, done.expected);
			}),
			fc_options,
		);
	});

	test("law 4: dry-run parity — metadata fields equal, blob counts plan-time vs rescan-verified", async () => {
		await fc.assert(
			fc.asyncProperty(run_arb, async (raw) => {
				const run = build_run(raw);
				const done = await execute(make_memory, run);
				if (done.dry.versions_deleted !== done.summary.versions_deleted) {
					throw new Error("dry and real summaries disagree on versions_deleted");
				}
				if (done.dry.versions_kept !== done.summary.versions_kept) {
					throw new Error("dry and real summaries disagree on versions_kept");
				}
				if (done.dry.blobs_deleted < done.summary.blobs_deleted) {
					throw new Error("dry blob plan is below the real (rescan-verified) count");
				}
				if (done.dry.bytes_freed < done.summary.bytes_freed) {
					throw new Error("dry bytes plan is below the real (rescan-verified) total");
				}
				if ((done.dry.observations_deleted ?? 0) !== (done.summary.observations_deleted ?? 0)) {
					throw new Error("dry and real summaries disagree on observations_deleted");
				}
			}),
			fc_options,
		);
	});

	test("law 5: memory and cloudflare-fake agree on summaries, surviving sets and observation rows", async () => {
		await fc.assert(
			fc.asyncProperty(run_arb, async (raw) => {
				const run = build_run(raw);
				const memory = await execute(make_memory, run);
				const cloudflare = await execute(make_cloudflare, run);
				if (!Bun.deepEquals(memory.summary, cloudflare.summary)) {
					throw new Error(
						`summaries diverge:\n  memory:     ${JSON.stringify(memory.summary)}\n  cloudflare: ${JSON.stringify(cloudflare.summary)}`,
					);
				}
				for (const store_id of STORE_IDS) {
					if (!Bun.deepEquals(memory.versions.get(store_id), cloudflare.versions.get(store_id))) {
						throw new Error(
							`surviving versions for "${store_id}" diverge:\n  memory:     ${JSON.stringify(memory.versions.get(store_id))}\n  cloudflare: ${JSON.stringify(cloudflare.versions.get(store_id))}`,
						);
					}
				}
				if (!Bun.deepEquals(memory.obs_ids, cloudflare.obs_ids)) {
					throw new Error(
						`surviving observation ids diverge:\n  memory:     ${JSON.stringify(memory.obs_ids)}\n  cloudflare: ${JSON.stringify(cloudflare.obs_ids)}`,
					);
				}
			}),
			fc_options,
		);
	});
});
