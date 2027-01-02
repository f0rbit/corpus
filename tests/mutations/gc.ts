import type { MutationManifest } from "./types.js";

// Brand-new behaviour (gc() + the put dedup self-heal, issue #73): run with `--base HEAD` once the lib
// code is committed — old and new run the same tests, every mutant must be KILLED.
// The safety-critical subset is mirrored in tests/mutations/guards.ts.
const tests = [
	"tests/integration/gc.test.ts",
	"tests/integration/gc-safety.test.ts",
	"tests/property/gc-laws.test.ts",
	"tests/integration/put-dedup-heal.test.ts",
];

const commit_to_blobs = `const committed = await commit_metadata(backend, planned.value, validated.value, emit_progress);
	if (!committed.ok) return err(committed.error);

	const referenced = await rescan_refcounts(backend, opts.tracker);
	if (!referenced.ok) return err(referenced.error);

	const deleted_keys = await delete_blobs(backend, planned.value, referenced.value, validated.value.concurrency);
	if (!deleted_keys.ok) return err(deleted_keys.error);`;

export const manifest = {
	cluster: "gc",
	old_tests: tests,
	new_tests: tests,
	mutations: [
		{
			id: "gc/parent-fixpoint-dropped",
			file: "gc.ts",
			find: "if (scan_state.by_id.has(pid) && !survivors.has(pid)) {",
			replace: "if (false) {",
			guards: "a parent named by a survivor survives transitively (the parents fixpoint)",
		},
		{
			id: "gc/rescan-uses-plan-time-refcounts",
			file: "gc.ts",
			find: "const referenced = await rescan_refcounts(backend, opts.tracker);\n\tif (!referenced.ok) return err(referenced.error);",
			replace:
				"const referenced = ok(new Set<string>([...scan_state.value.metas_by_store.values()].flat().filter((m) => !(planned.value.deleted_by_store.get(m.store_id) ?? []).includes(m)).map((m) => m.data_key)));",
			guards:
				"the post-commit rescan sees survivors written after the plan (a blob a new version now references is kept)",
		},
		{
			id: "gc/scan-ignores-tracker",
			file: "gc.ts",
			find: "const metas_by_store = await list_all_metas(backend, tracker);\n\tif (!metas_by_store.ok) return err(metas_by_store.error);\n\n\tconst by_id",
			replace:
				"const metas_by_store = await list_all_metas(backend, { errors: [] });\n\tif (!metas_by_store.ok) return err(metas_by_store.error);\n\n\tconst by_id",
			guards: "a tracked listing error during the initial scan aborts gc before anything is deleted",
		},
		{
			id: "gc/rescan-ignores-tracker",
			file: "gc.ts",
			find: "const metas_by_store = await list_all_metas(backend, tracker);\n\tif (!metas_by_store.ok) return err(metas_by_store.error);\n\n\tconst referenced",
			replace:
				"const metas_by_store = await list_all_metas(backend, { errors: [] });\n\tif (!metas_by_store.ok) return err(metas_by_store.error);\n\n\tconst referenced",
			guards: "a tracked listing error during the rescan aborts gc before the first blob delete",
		},
		{
			id: "gc/observation-scan-ignores-tracker",
			file: "gc.ts",
			find: "const rows = await collect_listing(tracker, observations_client.query());",
			replace: "const rows = await collect_listing(undefined, observations_client.query());",
			guards: "a failed observation listing aborts gc (an unseen observation pointer would unprotect a version)",
		},
		{
			id: "gc/blobs-before-metadata",
			file: "gc.ts",
			find: commit_to_blobs,
			replace: `const deleted_keys = await delete_blobs(backend, planned.value, new Set<string>(), validated.value.concurrency);
	if (!deleted_keys.ok) return err(deleted_keys.error);

	const committed = await commit_metadata(backend, planned.value, validated.value, emit_progress);
	if (!committed.ok) return err(committed.error);`,
			guards: "metadata commits before any blob delete (a failed metadata commit leaves every blob in place)",
		},
		{
			id: "gc/keep-latest-off-by-one",
			file: "gc.ts",
			find: "if (position < opts.keep_latest || newer)",
			replace: "if (position <= opts.keep_latest || newer)",
			guards: "keep_latest: N keeps exactly N versions per entity group",
		},
		{
			id: "gc/unkeyed-merged-with-keyed",
			file: "gc.ts",
			find: "const group = entity_group(meta);",
			replace: 'const group = "";',
			guards: "keyed and unkeyed versions are separate retention groups (keep-N per entity)",
		},
		{
			id: "gc/cascade-ignores-derived-from-protection",
			file: "gc.ts",
			find: ": (obs.derived_from ?? [])));",
			replace: ": []));",
			guards: "observations: cascade still protects versions named in a surviving observation's derived_from",
		},
		{
			id: "gc/cascade-single-pass",
			file: "gc.ts",
			find: "if (doomed.length === dropped.size) return",
			replace: "if (true) return",
			guards: "one run releases the derived_from protection of every observation it deletes",
		},
		{
			id: "gc/cascade-obs-grouped-by-source",
			file: "gc.ts",
			find: "const first = [obs.source, ...(obs.derived_from ?? [])].reduce(",
			replace: "const first = [obs.source].reduce(",
			guards: "an observation is removed before any version it names through derived_from",
		},
		{
			id: "gc/file-obs-renamed-after-meta",
			file: "backend/file.ts",
			find: "= removals_only\n",
			replace: "= false\n",
			guards: "a file-backend partial commit never leaves an observation pointing at removed metadata",
		},
		{
			id: "gc/file-mixed-batch-reordered",
			file: "backend/file.ts",
			find: "= ops.every(",
			replace: "= ops.some(",
			guards: "only a delete-only batch renames observations before metadata",
		},
		{
			id: "gc/cascade-obs-delete-separate-chunk",
			file: "gc.ts",
			find: "const commit = await apply_batch(chunk_ops(plan, store_id, chunk));\n\t\t\t\tif (!commit.ok) return err(commit.error);",
			replace:
				'const ops = chunk_ops(plan, store_id, chunk);\n\t\t\t\tconst first = await apply_batch(ops.filter((o) => o.type === "meta_delete"));\n\t\t\t\tif (!first.ok) return err(first.error);\n\t\t\t\tconst commit = await apply_batch(ops.filter((o) => o.type !== "meta_delete"));\n\t\t\t\tif (!commit.ok) return err(commit.error);',
			guards: "a version's meta_delete and its cascaded observation_delete commit atomically in one apply_batch chunk",
		},
		{
			id: "gc/dry-run-commits-metadata",
			file: "gc.ts",
			find: "if (validated.value.dry_run) {",
			replace:
				"if (validated.value.dry_run && (await commit_metadata(backend, planned.value, validated.value, emit_progress), true)) {",
			guards: "dry_run makes no mutating call",
		},
		{
			id: "gc/observations-deleted-always-present",
			file: "gc.ts",
			find: '...(observations === "cascade" && {',
			replace: "...(true && {",
			guards: "observations_deleted is present only with observations: cascade (byte-stable default summary)",
		},
		{
			id: "gc/protect-throw-swallowed",
			file: "gc.ts",
			find: "if (!verdict.ok) return err(verdict.error);\n\t\t\t\tif (verdict.value) hook_kept.add(id);",
			replace: "if (!verdict.ok) continue;\n\t\t\t\tif (verdict.value) hook_kept.add(id);",
			guards:
				"a throwing protect hook aborts gc with storage_error and deletes nothing (never treated as 'not protected')",
		},
		{
			id: "gc/put-self-heal-exists-check-removed",
			file: "corpus.ts",
			find: "const blob_exists = await backend.data.exists(data_key);",
			replace: "const blob_exists = true;",
			guards: "a deduplicating put re-uploads a missing shared blob (the gc race repair path)",
		},
		{
			id: "gc/tx-self-heal-exists-check-removed",
			file: "corpus.ts",
			find: "const blob_exists = await b.data.exists(data_key);",
			replace: "const blob_exists = true;",
			guards: "a deduplicating tx.put re-uploads a missing shared blob (tx mirror of the self-heal)",
		},
		{
			id: "gc/healed-key-compensated-away",
			file: "corpus.ts",
			find: "if (healed_keys.has(op.data_key)) return ok(undefined);",
			replace: "",
			guards: "an aborted sequential-fallback tx never deletes a data key the self-heal re-uploaded",
		},
	],
} satisfies MutationManifest;
