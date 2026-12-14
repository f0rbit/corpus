/**
 * @module Bundle/Apply
 * @description `apply_bundle` — copy a verified bundle's snapshots and
 * observations into a destination backend through `copy()`.
 *
 * Selection is the sorted union of the manifest's store keys and
 * `observations.source_stores` (the annotation-only case: a store whose
 * observations are bundled without any of its snapshots), narrowed to the
 * caller's `opts.stores` subset when given — every requested id must be in
 * the available set, else `invalid_config`. The observation pass is
 * requested from `copy()` iff the manifest carries observations that touch
 * a selected store, so a snapshot-only bundle still applies to a
 * destination without `apply_batch` (e.g. the remote backend). An optional
 * `opts.filter` forwards to `copy()` unchanged (see {@link CopyFilter});
 * a filter throw/rejection surfaces as `copy()`'s `storage_error`
 * (`operation: "copy.filter"`) — transient for a drain, which stops and
 * retries the bundle instead of acking it rejected.
 *
 * `store_done` progress events fold into the per-store
 * {@link StoreApplyStats} of the returned {@link ApplySummary}; every event
 * is forwarded to the caller's `on_progress` unchanged.
 *
 * @example
 * ```ts
 * const bundle = await open_bundle(dir, { meta_schema: MetaSchema })
 * if (!bundle.ok) return bundle
 * const applied = await apply_bundle(bundle.value, dest_backend)
 * if (applied.ok) console.log(`copied ${applied.value.bytes_copied} bytes`)
 * ```
 */

import type { Backend, CorpusError, Result } from "../types.js";
import { err, ok } from "../types.js";
import { copy, type CopyFilter, type CopyProgressEvent } from "../copy.js";
import type { ApplySummary, StoreApplyStats, VerifiedBundle } from "./types.js";

/**
 * Options for {@link apply_bundle}. `stores` selects a subset of the
 * bundle's stores (manifest keys ∪ `observations.source_stores`); the
 * remaining knobs forward to `copy()` and are only sent when defined.
 * @category Bundle
 * @group Bundle Types
 */
export type ApplyBundleOpts = {
	/** Subset of the bundle's stores to apply. Must all be in the bundle. */
	stores?: readonly string[];
	/** Max concurrent version-level transfers per store. Default 4. */
	concurrency?: number;
	/** Force the per-version commit path (`false`) even when `dest.apply_batch` exists. Default true. */
	batch?: boolean;
	/** Versions per `apply_batch` chunk. Default 100. */
	batch_size?: number;
	/**
	 * Per-candidate copy predicate forwarded to `copy()` (see
	 * {@link CopyFilter}). When set, `StoreApplyStats.versions_filtered` is
	 * populated per store; a filter throw/rejection surfaces as `copy()`'s
	 * `storage_error` (`operation: "copy.filter"`), which stops a
	 * {@link drain} with no ack — the bundle stays pending.
	 */
	filter?: CopyFilter;
	/** Receives every `copy()` progress event, unchanged. */
	on_progress?: (event: CopyProgressEvent) => void;
};

const zero_stats = (with_filter: boolean): StoreApplyStats => ({
	versions_copied: 0,
	versions_skipped: 0,
	...(with_filter && { versions_filtered: 0 }),
	observations_copied: 0,
	observations_skipped: 0,
});

/**
 * Apply a verified bundle into `dest` (AD-8): `copy()` from the bundle's
 * own backend over the bundle's store set — the sorted union of manifest
 * store keys and `observations.source_stores`, or the caller's
 * `opts.stores` subset (each id must be in that set, else `invalid_config`
 * naming the stray store). `observations: true` is passed to `copy()` iff
 * the manifest carries observations whose source stores intersect the
 * selection, so snapshot-only bundles keep applying to destinations
 * without `apply_batch`. Every `store_done` event folds into the summary's
 * per-store stats; a selected store that produces no `store_done` (only
 * possible if a listing failed silently — the bundle backend was fully
 * verified at open time) reports zeros. All other `copy()` progress events
 * forward to `opts.on_progress` unchanged.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const bundle = await open_bundle(inbox_dir, { meta_schema: MetaSchema })
 * if (!bundle.ok) return bundle
 * const applied = await apply_bundle(bundle.value, prod_backend, { stores: ["docs"] })
 * ```
 */
export async function apply_bundle(
	bundle: VerifiedBundle<unknown>,
	dest: Backend,
	opts: ApplyBundleOpts = {},
): Promise<Result<ApplySummary, CorpusError>> {
	const manifest = bundle.manifest;
	const available = [...new Set([...Object.keys(manifest.stores), ...manifest.observations.source_stores])].toSorted();
	if (opts.stores) {
		const known = new Set(available);
		const stray = opts.stores.find((store_id) => !known.has(store_id));
		if (stray !== undefined) {
			return err({
				kind: "invalid_config",
				message: `apply_bundle: store ${JSON.stringify(stray)} is not in the bundle (available: ${available.join(", ")})`,
			});
		}
	}
	const selected = opts.stores ? [...new Set(opts.stores)].toSorted() : available;
	const want_observations =
		manifest.observations.count > 0 &&
		manifest.observations.source_stores.some((store_id) => selected.includes(store_id));

	const stats = new Map<string, StoreApplyStats>();
	const with_filter = opts.filter !== undefined;
	const on_progress = (event: CopyProgressEvent): void => {
		if (event.type === "store_done") {
			stats.set(event.store_id, {
				versions_copied: event.versions_copied,
				versions_skipped: event.versions_skipped,
				...(with_filter && { versions_filtered: event.versions_filtered ?? 0 }),
				observations_copied: event.observations?.copied ?? 0,
				observations_skipped: event.observations?.skipped ?? 0,
			});
		}
		opts.on_progress?.(event);
	};

	const summary = await copy(bundle.backend, dest, {
		stores: [...selected],
		...(want_observations && { observations: true }),
		...(opts.concurrency !== undefined && { concurrency: opts.concurrency }),
		...(opts.batch !== undefined && { batch: opts.batch }),
		...(opts.batch_size !== undefined && { batch_size: opts.batch_size }),
		...(with_filter && { filter: opts.filter }),
		on_progress,
	});
	if (!summary.ok) return summary;

	for (const store_id of selected) {
		if (!stats.has(store_id)) stats.set(store_id, zero_stats(with_filter));
	}
	return ok({
		bundle_id: manifest.bundle_id,
		stores: Object.fromEntries(stats),
		data_objects_copied: summary.value.data_objects_copied,
		bytes_copied: summary.value.bytes_copied,
	});
}
