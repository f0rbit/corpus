import type { MutationManifest } from "./types.js";

// Brand-new behaviour (the copy() filter stage, plan filter-and-gc task 1.2): run with
// `--base HEAD` once the lib code is committed — old and new run the same tests, every mutant
// must be KILLED (or dropped with a why-comment as equivalent).
//
// Each entry lists the test expected to kill it in `guards`. The killer tests live in
// tests/integration/copy-filter.test.ts (cases numbered as in the file), with
// tests/integration/bundle-filter.test.ts and tests/property/copy-filter-laws.test.ts
// providing additional coverage from the parallel filter briefs.
const tests = [
	"tests/integration/copy-filter.test.ts",
	"tests/unit/entity-group.test.ts",
	"tests/integration/bundle-filter.test.ts",
	"tests/property/copy-filter-laws.test.ts",
];

export const manifest = {
	cluster: "copy-filter",
	old_tests: tests,
	new_tests: tests,
	mutations: [
		{
			id: "copy-filter/existing-advancement-dropped",
			file: "copy.ts",
			find: "if (verdict.value) {\n\t\t\taccepted.push(meta);\n\t\t\tconst current = existing_by_group.get(group);\n\t\t\tif (current === undefined || meta.created_at >= current.created_at) existing_by_group.set(group, meta);\n\t\t} else {",
			replace: "if (verdict.value) {\n\t\t\taccepted.push(meta);\n\t\t} else {",
			guards:
				"copy-filter 'in-run duplicates collapse via skip_unchanged; existing advances': the A′ call must see the in-run accepted A as `existing` (and A′ must be filtered, not copied)",
		},
		{
			id: "copy-filter/oldest-first-reversed",
			file: "copy.ts",
			find: "for (let i = candidates.length - 1; i >= 0; i--) {",
			replace: "for (let i = 0; i < candidates.length; i++) {",
			guards:
				"copy-filter 'in-run duplicates...' (visit order A, A′, B — newest-first accepts A′ first and lands {A′, B} instead of {A, B}) and 'existing is the dest latest per entity' (call order)",
		},
		{
			id: "copy-filter/filtered-counted-as-skipped",
			file: "copy.ts",
			find: "if (filtered_versions !== undefined) versions_filtered_total += filtered_versions.length;",
			replace:
				"if (filtered_versions !== undefined) {\n\t\t\tversions_skipped += filtered_versions.length;\n\t\t\tversions_filtered_total += filtered_versions.length;\n\t\t}",
			guards:
				"copy-filter 'filtered versions transfer no blob' asserts versions_skipped === 0 while versions_filtered === 1 (filtered never folds into versions_skipped, AD-4)",
		},
		{
			id: "copy-filter/transfer-before-filter",
			file: "copy.ts",
			find: "await parallel_map(\n\t\taccepted,\n\t\tasync (meta) => {\n\t\t\tif (aborted) return;\n\t\t\tconst result = await transfer_data(meta.data_key, meta.size_bytes);",
			replace:
				"await parallel_map(\n\t\tcandidates,\n\t\tasync (meta) => {\n\t\t\tif (aborted) return;\n\t\t\tconst result = await transfer_data(meta.data_key, meta.size_bytes);",
			guards:
				"copy-filter 'filtered versions transfer no blob' (batched path): rejected candidates must not be transferred or committed — data_copied keys and dest blob presence",
		},
		{
			id: "copy-filter/keep-observations-of-filtered",
			file: "copy.ts",
			find: "if (filtered_versions !== undefined && filtered_versions.has(obs.source.version)) {\n\t\t\tfiltered++;\n\t\t\tcontinue;\n\t\t}\n\t\tconst row = observation_to_row(obs);",
			replace: "const row = observation_to_row(obs);",
			guards:
				"copy-filter 'observations of filtered versions are skipped': observations.filtered counts the dropped row and dest holds only obs-1 (AD-5)",
		},
		{
			id: "copy-filter/swallow-filter-throw-as-accept",
			file: "copy.ts",
			find: 'if (!verdict.ok) return err(storage_error("copy.filter")(verdict.error));\n\n\t\tif (verdict.value) {',
			replace: "if (!verdict.ok || verdict.value) {",
			guards:
				"copy-filter 'sync-throwing/rejecting filter aborts the store': a throw/reject is storage_error operation copy.filter with nothing transferred or committed (AD-6)",
		},
		{
			id: "copy-filter/filter-omitted-on-per-version-path",
			file: "copy.ts",
			find: "if (filter !== undefined && ctx !== undefined) {\n\t\tconst dest_metas: SnapshotMeta[] = [];",
			replace: "if (false) {\n\t\tconst dest_metas: SnapshotMeta[] = [];",
			guards:
				"copy-filter 'filtered versions transfer no blob' and 'in-run duplicates...' on the per-version (batch: false) path — the filter stage must run there too (AD-3)",
		},
		{
			id: "copy-filter/filter-omitted-on-batched-path",
			file: "copy.ts",
			find: "let accepted = candidates;\n\tlet filtered_versions: string[] | undefined;\n\tif (filter !== undefined && ctx !== undefined) {",
			replace: "let accepted = candidates;\n\tlet filtered_versions: string[] | undefined;\n\tif (false) {",
			guards:
				"copy-filter 'filtered versions transfer no blob' and 'in-run duplicates...' on the batched path — the filter stage must run there too (AD-3)",
		},
		{
			id: "copy-filter/filtered-skip-reason-dropped",
			file: "copy.ts",
			find: 'emit({ type: "version_skipped", store_id, version: meta.version, reason: "filtered" });',
			replace: 'emit({ type: "version_skipped", store_id, version: meta.version });',
			guards:
				"copy-filter 'filtered versions transfer no blob' asserts the exact skip event for v2 carries reason: \"filtered\" (AD-4 event shape)",
		},
		{
			id: "copy-filter/unkeyed-group-merged",
			file: "entity-group.ts",
			find: "return meta.entity_key === undefined ? UNKEYED_GROUP : `k:${meta.entity_key}`;",
			replace: "return UNKEYED_GROUP;",
			guards:
				"copy-filter 'existing is the dest latest per entity; unkeyed excluded' (keyed candidates must see the keyed dest latest, the unkeyed call the unkeyed one) and tests/unit/entity-group.test.ts (AD-1)",
		},
	],
} satisfies MutationManifest;
