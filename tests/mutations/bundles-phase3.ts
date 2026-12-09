import type { MutationManifest } from "./types.js";

// Brand-new behaviour (bundle/ transport, spool, drain): there is no old side at the pre-feature base, so run
// with `--base HEAD` once the lib code is committed — old and new then run the same tests and every mutant must
// be KILLED on both sides.
const tests = [
	"tests/integration/bundle-transport-memory.test.ts",
	"tests/integration/bundle-transport-spool.test.ts",
	"tests/integration/bundle-spool.test.ts",
	"tests/integration/bundle-drain.test.ts",
	"tests/integration/bundle-open.test.ts",
];

export const manifest = {
	cluster: "bundles-phase3",
	old_tests: tests,
	new_tests: tests,
	mutations: [
		{
			id: "bundles3/drain-ignores-hook-failure",
			file: "bundle/drain.ts",
			find: "if (!hook.ok) return err(hook.error);",
			replace: "",
			guards: "drain never acks done when on_applied fails (the bundle stays pending for retry)",
		},
		{
			id: "bundles3/drain-ignores-apply-failure",
			file: "bundle/drain.ts",
			find: "if (!summary.ok) return err(summary.error);",
			replace: "",
			guards: "drain never acks done when apply_bundle fails",
		},
		{
			id: "bundles3/rejection-of-storage-error",
			file: "bundle/drain.ts",
			find: 'case "storage_error":',
			replace: 'case "storage_error":\n\t\t\treturn { reason: "blob_missing", message: error.message };',
			guards: "only bundle_rejected acks rejected; a transient storage_error stops the drain with no ack",
		},
		{
			id: "bundles3/list-pending-swallows-all-errors",
			file: "bundle/spool.ts",
			find: 'return is_errno(read.error, "ENOENT") ? ok([]) : err(storage_error("spool.list_pending")(read.error));',
			replace: "return ok([]);",
			guards: "list_pending maps only ENOENT to empty; other fs errors surface as storage_error",
		},
		{
			id: "bundles3/ack-not-idempotent",
			file: "bundle/spool.ts",
			find: 'if (settled.value !== "missing") return ok(undefined);',
			replace: 'if (settled.value !== "missing") return err({ kind: "bundle_not_found", ref });',
			guards: "re-acking a settled bundle is a no-op that keeps the first outcome",
		},
		{
			id: "bundles3/send-without-dereference",
			file: "bundle/spool.ts",
			find: "dereference: true",
			replace: "dereference: false",
			guards: "the inbox copy is self-contained (symlinks are materialised)",
		},
		{
			id: "bundles3/prune-wrong-direction",
			file: "bundle/spool.ts",
			find: "return ok(now_ms - Date.parse(parsed.value.data.acked_at) >= older_than_ms);",
			replace: "return ok(now_ms - Date.parse(parsed.value.data.acked_at) <= older_than_ms);",
			guards: "prune_spool deletes only entries at least older_than_ms old",
		},
		{
			id: "bundles3/prune-scans-rejected",
			file: "bundle/spool.ts",
			find: '() => readdir(join(opts.root, "done"), { withFileTypes: true }),',
			replace: '() => readdir(join(opts.root, "rejected"), { withFileTypes: true }),',
			guards: "prune_spool never touches rejected/",
		},
		{
			id: "bundles3/to-bundle-ref-skips-schema",
			file: "bundle/transport.ts",
			find: 'if (!parsed.success) return err({ kind: "bundle_not_found", ref: id });',
			replace: "",
			guards: "to_bundle_ref rejects ids that fail bundle_id_schema (path traversal)",
		},
		{
			id: "bundles3/blob-read-eacces-rejects",
			file: "bundle/open.ts",
			find: 'error.kind === "not_found"',
			replace: "true",
			guards: "a non-structural blob read failure (EACCES) is a retried storage_error, never an ack-rejection",
		},
	],
} satisfies MutationManifest;
