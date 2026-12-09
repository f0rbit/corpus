/**
 * @module testing/laws/replication
 * @description Replication laws for one-way, content-addressed apply: a
 * producer builds discrete items (bundles, snapshot batches, …) and a
 * consumer applies them into a destination that it can only observe, never
 * query back.
 *
 * Three laws, all generic over injected `{ build, fresh, apply, observe }`:
 *
 * - `apply_idempotent` — applying the same built item twice observes the
 *   same state as applying it once. Replication primitives that carry
 *   immutable, content-addressed items must be safe to re-deliver.
 * - `apply_commutative` — applying item a then item b observes the same
 *   state as b then a. Callers MUST generate disjoint pairs (no conflicting
 *   ids or keys across the two specs); the law documents this rather than
 *   policing it, because what "disjoint" means is domain-specific.
 * - `replay_rebuilds` — a live destination that receives every item plus
 *   generated re-applies of earlier items observes the same state as a
 *   fresh destination that replays each item exactly once in order. The
 *   law draws a random retry schedule itself, so callers only supply the
 *   item sequences.
 *
 * Every `apply` must return `ok`; an `err` throws with the JSON of the
 * error. Nothing here imports from `bundle/`, any backend, or `node:*` —
 * the main barrel re-exports `testing`, so the module stays Workers-safe
 * and consumer-injectable.
 *
 * Shrinking is disabled (`endOnFailure: true`): `apply`/`build` are
 * stateful and path-dependent, and generators may be `testing.compose`
 * instances whose `fc.gen()` shrinker does not reliably terminate.
 *
 * @example
 * ```ts
 * await testing.law.apply_idempotent(specs, {
 *   build: (spec) => build_bundle({ ...opts, fill: fill_with(spec) }),
 *   fresh: () => Promise.resolve(create_memory_backend()),
 *   apply: (dest, root) => open_then_apply(root, dest),
 *   observe: (dest) => snapshot_state(dest),
 *   numRuns: 8,
 * })
 * ```
 */

import fc from "fast-check";
import type { Result } from "../../types.js";
import { default_equals } from "./equality.js";

/** Module-local default run count, tuned for two-to-four fs-backed applies per run. */
const DEFAULT_NUM_RUNS = 25;

/**
 * Injected surface for the replication laws.
 *
 * - `build(spec)` produces one item (e.g. a bundle root) — called once per
 *   spec per property run; the same item object is re-applied, never rebuilt.
 * - `fresh()` produces an empty destination.
 * - `apply(dest, item)` applies one built item; MUST return `ok` (an `err`
 *   fails the law) and MUST be safe to call twice with the same item.
 * - `observe(dest)` reads the destination's full observable state; it must
 *   be order-independent (canonical sort) because apply order varies.
 * @category Testing
 * @group Laws
 */
export type ReplicationLawOpts<S, B, D, St> = {
	build: (spec: S) => Promise<B>;
	fresh: () => Promise<D>;
	apply: (dest: D, item: B) => Promise<Result<unknown, unknown>>;
	observe: (dest: D) => Promise<St>;
	/** Defaults to `Bun.deepEquals` under Bun; pass explicitly outside Bun. */
	equals?: (a: St, b: St) => boolean;
	/** Property run count; defaults to 25 (module-local). */
	numRuns?: number;
};

type ApplyFn<B, D> = (dest: D, item: B) => Promise<Result<unknown, unknown>>;

const apply_checked = async <B, D>(law: string, apply: ApplyFn<B, D>, dest: D, item: B): Promise<void> => {
	const applied = await apply(dest, item);
	if (!applied.ok) {
		throw new Error(`${law}: apply failed: ${JSON.stringify(applied.error)}`);
	}
};

/**
 * Assert that applying a built item a second time observes the same state
 * as applying it once, for every generated spec.
 * @category Testing
 * @group Laws
 *
 * @example
 * ```ts
 * await testing.law.apply_idempotent(fc.integer(), {
 *   build: async (n) => n,
 *   fresh: async () => ({ seen: new Set<number>() }),
 *   apply: async (dest, n) => (dest.seen.add(n), { ok: true, value: undefined }),
 *   observe: async (dest) => [...dest.seen].sort(),
 * })
 * ```
 *
 * @throws If a second apply changes the observed state, or an `apply` returns `err`.
 */
export async function apply_idempotent<S, B, D, St>(
	specs: fc.Arbitrary<S>,
	opts: ReplicationLawOpts<S, B, D, St>,
): Promise<void> {
	const num_runs = opts.numRuns ?? DEFAULT_NUM_RUNS;
	const equals = opts.equals ?? default_equals<St>("apply_idempotent");
	await fc.assert(
		fc.asyncProperty(specs, async (spec) => {
			const item = await opts.build(spec);
			const dest = await opts.fresh();
			await apply_checked("apply_idempotent", opts.apply, dest, item);
			const once = await opts.observe(dest);
			await apply_checked("apply_idempotent", opts.apply, dest, item);
			const twice = await opts.observe(dest);
			if (!equals(once, twice)) {
				throw new Error(
					`apply_idempotent: re-applying the same built item changed the destination\n  after first apply: ${JSON.stringify(once)}\n  after second apply: ${JSON.stringify(twice)}`,
				);
			}
		}),
		{ numRuns: num_runs, endOnFailure: true },
	);
}

/**
 * Assert that applying a then b observes the same state as b then a, for
 * every generated pair.
 *
 * Callers MUST give disjoint pairs: the two specs must not conflict on
 * anything the destination resolves by identity (ids, keys, …). Overlaps
 * make the law vacuous to assert — a last-writer-wins destination is
 * legitimately order-dependent for genuinely conflicting writes.
 * @category Testing
 * @group Laws
 *
 * @example
 * ```ts
 * // bundle ids carry per-build observation pools, so bundle pairs are disjoint
 * await testing.law.apply_commutative(fc.tuple(bundle_specs, bundle_specs), opts)
 * ```
 *
 * @throws If the two apply orders observe different states, or an `apply` returns `err`.
 */
export async function apply_commutative<S, B, D, St>(
	pairs: fc.Arbitrary<readonly [S, S]>,
	opts: ReplicationLawOpts<S, B, D, St>,
): Promise<void> {
	const num_runs = opts.numRuns ?? DEFAULT_NUM_RUNS;
	const equals = opts.equals ?? default_equals<St>("apply_commutative");
	await fc.assert(
		fc.asyncProperty(pairs, async ([a_spec, b_spec]) => {
			const a = await opts.build(a_spec);
			const b = await opts.build(b_spec);
			const ab = await opts.fresh();
			await apply_checked("apply_commutative", opts.apply, ab, a);
			await apply_checked("apply_commutative", opts.apply, ab, b);
			const ab_state = await opts.observe(ab);
			const ba = await opts.fresh();
			await apply_checked("apply_commutative", opts.apply, ba, b);
			await apply_checked("apply_commutative", opts.apply, ba, a);
			const ba_state = await opts.observe(ba);
			if (!equals(ab_state, ba_state)) {
				throw new Error(
					`apply_commutative: apply order changed the destination\n  a then b: ${JSON.stringify(ab_state)}\n  b then a: ${JSON.stringify(ba_state)}`,
				);
			}
		}),
		{ numRuns: num_runs, endOnFailure: true },
	);
}

/**
 * Assert that a live destination receiving every item plus generated
 * re-applies of earlier items observes the same state as a fresh
 * destination replaying each item exactly once in order.
 *
 * The law draws a retry schedule — up to 8 `[step, target]` pairs — and,
 * after applying item `i`, re-applies item `target % (i + 1)` for every
 * schedule entry whose `step % n === i` (`n` = sequence length; empty
 * sequences skip the schedule entirely). This models redelivery of
 * already-received items, the shape a transport retry produces.
 * @category Testing
 * @group Laws
 *
 * @example
 * ```ts
 * await testing.law.replay_rebuilds(fc.array(bundle_specs, { maxLength: 3 }), opts)
 * ```
 *
 * @throws If the live destination's observed state differs from the fresh
 * replay's, or an `apply` returns `err`.
 */
export async function replay_rebuilds<S, B, D, St>(
	sequences: fc.Arbitrary<readonly S[]>,
	opts: ReplicationLawOpts<S, B, D, St>,
): Promise<void> {
	const num_runs = opts.numRuns ?? DEFAULT_NUM_RUNS;
	const equals = opts.equals ?? default_equals<St>("replay_rebuilds");
	const schedule_arb = fc.array(fc.tuple(fc.nat(), fc.nat()), { maxLength: 8 });
	await fc.assert(
		fc.asyncProperty(sequences, schedule_arb, async (specs, schedule) => {
			const n = specs.length;
			const live = await opts.fresh();
			const built: B[] = [];
			for (const spec of specs) {
				const item = await opts.build(spec);
				built.push(item);
				const step_index = built.length - 1;
				await apply_checked("replay_rebuilds", opts.apply, live, item);
				// Entry-scan instead of items[target % (i + 1)] indexing: j is
				// always in range (j <= i < n), and this keeps the law free of
				// non-null assertions and unreachable guards.
				for (const [earlier_index, earlier] of built.entries()) {
					for (const [step, target] of schedule) {
						if (step % n === step_index && target % (step_index + 1) === earlier_index) {
							await apply_checked("replay_rebuilds", opts.apply, live, earlier);
						}
					}
				}
			}
			const live_state = await opts.observe(live);
			const replay = await opts.fresh();
			for (const item of built) {
				await apply_checked("replay_rebuilds", opts.apply, replay, item);
			}
			const replay_state = await opts.observe(replay);
			if (!equals(live_state, replay_state)) {
				throw new Error(
					`replay_rebuilds: a live destination that receives re-applies differs from a fresh replay\n  live: ${JSON.stringify(live_state)}\n  replay: ${JSON.stringify(replay_state)}`,
				);
			}
		}),
		{ numRuns: num_runs, endOnFailure: true },
	);
}
