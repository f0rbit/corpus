/**
 * Fails-when-violated tests for the replication laws
 * (`testing/law.apply_idempotent` / `apply_commutative` / `replay_rebuilds`),
 * plus passing in-memory fakes and numRuns accounting. No fs — destinations
 * are `{ log }` / `Map` fakes; the real-bundle instantiation lives in
 * tests/property/bundle-laws.test.ts.
 */

import { test, expect } from "bun:test";
import { ok, err } from "../../types.js";
import * as testing from "../../testing/index.js";
import type { ReplicationLawOpts } from "../../testing/laws/replication.js";
import { testing as barrel_testing } from "../../index.js";

const failure_text = async (run: () => Promise<unknown>): Promise<string> => {
	const outcome = await run().then(
		() => undefined,
		(e: unknown) => e,
	);
	if (!(outcome instanceof Error)) throw new Error("expected the law to fail, but it passed");
	const cause = outcome.cause instanceof Error ? outcome.cause.message : "";
	return `${outcome.message}\n${cause}`;
};

// ---------------------------------------------------------------------------
// Passing fakes: set-union apply — idempotent, commutative, replay-safe.
// ---------------------------------------------------------------------------

type UnionDest = { seen: Map<string, true> };

const union_law_opts = (): ReplicationLawOpts<string, string, UnionDest, string[]> => ({
	build: async (spec) => spec,
	fresh: async () => ({ seen: new Map() }),
	apply: async (dest, item) => {
		dest.seen.set(item, true);
		return ok(undefined);
	},
	observe: async (dest) => [...dest.seen.keys()].toSorted(),
});

test("apply_idempotent: set-union apply passes", async () => {
	await testing.law.apply_idempotent(testing.fc.string({ minLength: 1 }), { ...union_law_opts(), numRuns: 10 });
});

test("apply_commutative: set-union apply passes over overlapping and disjoint pairs", async () => {
	await testing.law.apply_commutative(
		testing.fc.tuple(testing.fc.string({ minLength: 1 }), testing.fc.string({ minLength: 1 })),
		{ ...union_law_opts(), numRuns: 10 },
	);
});

test("replay_rebuilds: set-union apply passes", async () => {
	await testing.law.replay_rebuilds(testing.fc.array(testing.fc.string({ minLength: 1 }), { maxLength: 4 }), {
		...union_law_opts(),
		numRuns: 10,
	});
});

test("laws are reachable through the main barrel's testing namespace", async () => {
	await barrel_testing.law.apply_idempotent(testing.fc.string({ minLength: 1 }), { ...union_law_opts(), numRuns: 2 });
});

// ---------------------------------------------------------------------------
// apply_idempotent violations + error surface + numRuns.
// ---------------------------------------------------------------------------

test("law fails when violated: apply_idempotent with a counter-appending apply", async () => {
	const opts: ReplicationLawOpts<string, string, { log: string[] }, string[]> = {
		build: async (spec) => spec,
		fresh: async () => ({ log: [] }),
		apply: async (dest, item) => {
			dest.log.push(`apply:${item}`);
			return ok(undefined);
		},
		observe: async (dest) => [...dest.log],
	};
	const text = await failure_text(() => testing.law.apply_idempotent(testing.fc.string({ minLength: 1 }), opts));
	expect(text).toContain("apply_idempotent");
	expect(text).toContain("after first apply");
	expect(text).toContain("after second apply");
});

test("apply_idempotent: apply returning err throws naming the law with the error JSON", async () => {
	const opts: ReplicationLawOpts<string, string, { log: string[] }, string[]> = {
		build: async (spec) => spec,
		fresh: async () => ({ log: [] }),
		apply: async () => err({ kind: "storage_error", message: "disk offline" }),
		observe: async (dest) => [...dest.log],
	};
	const text = await failure_text(() => testing.law.apply_idempotent(testing.fc.string({ minLength: 1 }), opts));
	expect(text).toContain("apply_idempotent: apply failed:");
	expect(text).toContain('"storage_error"');
	expect(text).toContain("disk offline");
});

test("apply_idempotent: numRuns drives the apply count", async () => {
	const counter = { calls: 0 };
	const opts: ReplicationLawOpts<string, string, UnionDest, string[]> = {
		...union_law_opts(),
		apply: async (dest, item) => {
			counter.calls += 1;
			dest.seen.set(item, true);
			return ok(undefined);
		},
	};
	await testing.law.apply_idempotent(testing.fc.string({ minLength: 1 }), { ...opts, numRuns: 3 });
	expect(counter.calls).toBe(6);
});

// ---------------------------------------------------------------------------
// apply_commutative violations + error surface + numRuns.
// ---------------------------------------------------------------------------

type LwwDest = { map: Map<string, number> };
type KV = { key: string; value: number };

const lww_law_opts = (): ReplicationLawOpts<KV, KV, LwwDest, [string, number][]> => ({
	build: async (spec) => spec,
	fresh: async () => ({ map: new Map() }),
	apply: async (dest, item) => {
		dest.map.set(item.key, item.value);
		return ok(undefined);
	},
	observe: async (dest) => [...dest.map.entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
});

// Forced-overlap pair: both specs write key "k", so the second apply always
// overwrites the first — exactly the case the disjoint-pairs contract excludes
// and last-writer-wins destinations get wrong.
const overlapping_pairs = testing.fc.nat({ max: 1000 }).map(
	(v) =>
		[
			{ key: "k", value: v },
			{ key: "k", value: v + 1 },
		] as const,
);

test("law fails when violated: apply_commutative with last-writer-wins on overlapping keys", async () => {
	const text = await failure_text(() => testing.law.apply_commutative(overlapping_pairs, lww_law_opts()));
	expect(text).toContain("apply_commutative");
	expect(text).toContain("a then b");
	expect(text).toContain("b then a");
});

test("apply_commutative: apply returning err throws naming the law with the error JSON", async () => {
	const opts: ReplicationLawOpts<KV, KV, LwwDest, [string, number][]> = {
		...lww_law_opts(),
		apply: async () => err({ kind: "storage_error", message: "read-only destination" }),
	};
	const text = await failure_text(() => testing.law.apply_commutative(overlapping_pairs, opts));
	expect(text).toContain("apply_commutative: apply failed:");
	expect(text).toContain('"storage_error"');
});

test("apply_commutative: numRuns drives the fresh-destination count", async () => {
	const counter = { fresh: 0 };
	// Key-union with a constant value is order-independent, so the law passes
	// and only the fresh() counter is under test.
	const opts: ReplicationLawOpts<KV, KV, LwwDest, [string, number][]> = {
		...lww_law_opts(),
		fresh: async () => {
			counter.fresh += 1;
			return { map: new Map() };
		},
		apply: async (dest, item) => {
			dest.map.set(item.key, 0);
			return ok(undefined);
		},
	};
	await testing.law.apply_commutative(overlapping_pairs, { ...opts, numRuns: 2 });
	expect(counter.fresh).toBe(4);
});

// ---------------------------------------------------------------------------
// replay_rebuilds violations + error surface + numRuns.
// ---------------------------------------------------------------------------

// An apply that DROPS an item it has already seen once (toggle semantics): a
// re-applied item is removed instead of skipped, so a live destination with
// retries diverges from a fresh replay.
const toggle_law_opts = (): ReplicationLawOpts<string, string, { seen: Map<string, boolean> }, string[]> => ({
	build: async (spec) => spec,
	fresh: async () => ({ seen: new Map() }),
	apply: async (dest, item) => {
		if (dest.seen.has(item)) dest.seen.delete(item);
		else dest.seen.set(item, true);
		return ok(undefined);
	},
	observe: async (dest) => [...dest.seen.keys()].toSorted(),
});

test("law fails when violated: replay_rebuilds with a drop-on-reapply apply", async () => {
	const opts = toggle_law_opts();
	const text = await failure_text(() =>
		testing.law.replay_rebuilds(testing.fc.array(testing.fc.string({ minLength: 1 }), { maxLength: 4 }), {
			...opts,
			numRuns: 100,
		}),
	);
	expect(text).toContain("replay_rebuilds");
	expect(text).toContain("live:");
	expect(text).toContain("replay:");
});

test("replay_rebuilds: apply returning err throws naming the law with the error JSON", async () => {
	const opts: ReplicationLawOpts<string, string, { seen: Map<string, boolean> }, string[]> = {
		...toggle_law_opts(),
		apply: async () => err({ kind: "storage_error", message: "apply unavailable" }),
	};
	const text = await failure_text(() =>
		testing.law.replay_rebuilds(testing.fc.array(testing.fc.string({ minLength: 1 }), { maxLength: 4 }), opts),
	);
	expect(text).toContain("replay_rebuilds: apply failed:");
	expect(text).toContain('"storage_error"');
});

test("replay_rebuilds: numRuns drives the fresh-destination count", async () => {
	const counter = { fresh: 0 };
	// Set-union apply is replay-safe, so the law passes and only the fresh()
	// counter is under test.
	const opts: ReplicationLawOpts<string, string, { seen: Map<string, boolean> }, string[]> = {
		...toggle_law_opts(),
		fresh: async () => {
			counter.fresh += 1;
			return { seen: new Map() };
		},
		apply: async (dest, item) => {
			dest.seen.set(item, true);
			return ok(undefined);
		},
	};
	await testing.law.replay_rebuilds(testing.fc.array(testing.fc.string({ minLength: 1 }), { maxLength: 4 }), {
		...opts,
		numRuns: 3,
	});
	expect(counter.fresh).toBe(6);
});
