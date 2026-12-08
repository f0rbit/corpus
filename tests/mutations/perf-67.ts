import type { MutationManifest } from "./types.js";

// Guards the file-backend metadata cache, copy()'s batched path and Store.get_by_meta.
// These behaviours are new, so the base tests can't kill them: `old_tests` only lists suites that exist at the base.
export const manifest = {
	cluster: "perf-67",
	old_tests: ["tests/integration/copy.test.ts"],
	new_tests: [
		"tests/integration/file-meta-cache.test.ts",
		"tests/integration/copy.test.ts",
		"tests/integration/store-get-by-meta.test.ts",
		"tests/property/copy-laws.test.ts",
	],
	mutations: [
		{
			id: "perf-67/meta-cache-always-hit",
			file: "backend/file.ts",
			find: "if (cached && stamp && same_stamp(stamp, cached.stamp)) return cached.versions;",
			replace: "if (cached) return cached.versions;",
			guards: "the file meta cache is validated against the stat stamp on every read (cross-instance writes seen)",
		},
		{
			id: "perf-67/meta-cache-never-hit",
			file: "backend/file.ts",
			find: "if (cached && stamp && same_stamp(stamp, cached.stamp)) return cached.versions;",
			replace: "if (cached && stamp && !same_stamp(stamp, stamp)) return cached.versions;",
			guards: "repeated gets are served from the cache without re-reading _meta.json",
		},
		{
			id: "perf-67/copy-batch-probe-removed",
			file: "copy.ts",
			find: "if (dest_versions.size === 0 && first_meta !== undefined) {",
			replace: "if (false && first_meta !== undefined) {",
			guards: "an empty-looking failed dest listing is caught by the metadata.get probe",
		},
		{
			id: "perf-67/get-by-meta-store-id-check-removed",
			file: "corpus.ts",
			find: "if (meta.store_id !== id) {",
			replace: "if (false) {",
			guards: "get_by_meta rejects a meta belonging to another store",
		},
	],
} satisfies MutationManifest;
