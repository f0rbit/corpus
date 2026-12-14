/**
 * Unit tests for `entity-group.ts` (plan filter-and-gc task 1.2, AD-1/AD-2):
 * the group key shared by copy()'s filter stage and the gc planner.
 *
 * Core invariants under test:
 * - A keyed snapshot's group is `k:<entity_key>`; an unkeyed snapshot's group
 *   is the "\u0000unkeyed" sentinel.
 * - The unkeyed group NEVER equals any keyed group — including lookalike
 *   entity keys ("u", "k:", "", the sentinel itself) — mirroring the 0.9
 *   exact-match rule ("an unkeyed record never matches a keyed filter").
 * - `latest_by_group` keeps the FIRST record seen per group, which under the
 *   newest-first + insertion-order listing contract is exactly the group's
 *   latest (no re-sort, no version-string comparison).
 */

import { describe, expect, it } from "bun:test";
import { entity_group, latest_by_group } from "../../entity-group.js";
import type { SnapshotMeta } from "../../types.js";

const UNKEYED = "\u0000unkeyed";

const meta = (overrides: Partial<SnapshotMeta> & Pick<SnapshotMeta, "store_id" | "version">): SnapshotMeta => ({
	parents: [],
	created_at: new Date("2024-01-01T00:00:00.000Z"),
	content_hash: `hash-${overrides.version}`,
	content_type: "application/octet-stream",
	size_bytes: 0,
	data_key: `data-${overrides.version}`,
	...overrides,
});

describe("entity_group", () => {
	it("keys a keyed snapshot as k:<entity_key>", () => {
		expect(entity_group({ entity_key: "user-42" })).toBe("k:user-42");
	});

	it("sends an unkeyed snapshot to the sentinel group", () => {
		expect(entity_group({})).toBe(UNKEYED);
		expect(entity_group({ entity_key: undefined })).toBe(UNKEYED);
	});

	it("the unkeyed group never equals any keyed group — including lookalike keys", () => {
		const unkeyed = entity_group({});
		for (const key of ["u", "k:", "", UNKEYED, `k:${UNKEYED}`, "unkeyed", "\u0000"]) {
			expect(entity_group({ entity_key: key })).not.toBe(unkeyed);
		}
	});

	it("distinct entity keys map to distinct groups", () => {
		expect(entity_group({ entity_key: "a" })).not.toBe(entity_group({ entity_key: "b" }));
	});
});

describe("latest_by_group", () => {
	it("keeps the first record seen per group (newest-first listing contract)", () => {
		// Input order is a NEWEST-FIRST listing: within k:e1, "second" was put
		// later (equal created_at, later insertion) so it is listed first.
		const newest_first = [
			meta({ store_id: "s", version: "second", entity_key: "e1", created_at: new Date("2024-01-02T00:00:00.000Z") }),
			meta({ store_id: "s", version: "unkeyed-newest" }),
			meta({ store_id: "s", version: "first", entity_key: "e1", created_at: new Date("2024-01-01T00:00:00.000Z") }),
			meta({ store_id: "s", version: "unkeyed-older" }),
			meta({ store_id: "s", version: "other", entity_key: "e2" }),
		];

		const latest = latest_by_group(newest_first);
		expect(latest.size).toBe(3);
		expect(latest.get("k:e1")?.version).toBe("second");
		expect(latest.get("k:e2")?.version).toBe("other");
		expect(latest.get(UNKEYED)?.version).toBe("unkeyed-newest");
	});

	it("keyed and unkeyed records never share a group", () => {
		const newest_first = [
			meta({ store_id: "s", version: "keyed", entity_key: "e1" }),
			meta({ store_id: "s", version: "unkeyed" }),
		];
		const latest = latest_by_group(newest_first);
		expect(latest.size).toBe(2);
		expect(latest.get("k:e1")?.version).toBe("keyed");
		expect(latest.get(UNKEYED)?.version).toBe("unkeyed");
	});

	it("accepts any iterable, not only arrays", () => {
		function* gen(): Generator<SnapshotMeta> {
			yield meta({ store_id: "s", version: "v1", entity_key: "e1" });
			yield meta({ store_id: "s", version: "v2", entity_key: "e1" });
		}
		const latest = latest_by_group(gen());
		expect(latest.get("k:e1")?.version).toBe("v1");
	});
});
