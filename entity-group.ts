/**
 * @module EntityGroup
 * @description Entity-group keying and latest-per-group resolution, shared
 * by `copy()`'s filter stage (AD-1/AD-2) and the gc planner.
 *
 * A "group" is one `entity_key`, or — for records without one — the store's
 * single unkeyed group. Keyed and unkeyed records never share a group,
 * mirroring the 0.9 exact-match rule ("an unkeyed record never matches a
 * keyed filter"): a retention decision made for the unkeyed group must never
 * be influenced by keyed versions or vice versa.
 *
 * "Latest per group" is resolved from a NEWEST-FIRST listing by
 * first-seen-wins — `metadata.list` is newest-first with an insertion-order
 * tie-break on every backend (equal `created_at` → the most recently PUT
 * snapshot is listed first), so the first record seen for a group IS the
 * group's latest. There is no re-sort and no version-string comparison
 * (`generate_version` output is base64url and NOT lexicographically
 * ordered).
 *
 * Workers-safe: imports only `./types.js` (types only, erased at runtime).
 *
 * @category Internal
 * @group Copy
 */

import type { SnapshotMeta } from "./types.js";

/** Sentinel for the unkeyed group — a real `entity_key` can never contain NUL. */
const UNKEYED_GROUP = "\u0000unkeyed";

/**
 * The group a snapshot belongs to: `k:<entity_key>` when keyed, the unkeyed
 * sentinel otherwise. Keyed and unkeyed results never collide.
 */
export function entity_group(meta: Pick<SnapshotMeta, "entity_key">): string {
	return meta.entity_key === undefined ? UNKEYED_GROUP : `k:${meta.entity_key}`;
}

/**
 * Latest snapshot per entity group, from a NEWEST-FIRST listing (the order
 * `metadata.list` yields). The first record seen for a group wins — which,
 * under the newest-first + insertion-order tie-break listing contract, is
 * exactly what `get_latest` would return for that group.
 */
export function latest_by_group(newest_first: Iterable<SnapshotMeta>): Map<string, SnapshotMeta> {
	const latest = new Map<string, SnapshotMeta>();
	for (const meta of newest_first) {
		const group = entity_group(meta);
		if (!latest.has(group)) latest.set(group, meta);
	}
	return latest;
}
