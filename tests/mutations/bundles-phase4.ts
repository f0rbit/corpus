import type { MutationManifest } from "./types.js";

// Brand-new behaviour (signing, replication laws, file-backend corruption, bundle classification): run with
// `--base HEAD` once the lib code is committed — old and new run the same tests, every mutant must be KILLED.
const tests = [
	"tests/integration/bundle-sign.test.ts",
	"tests/integration/bundle-open.test.ts",
	"tests/integration/bundle-drain-corruption.test.ts",
	"tests/integration/file-corruption.test.ts",
	"tests/integration/observations-corrupt-row.test.ts",
	"tests/unit/testing-laws-replication.test.ts",
	"tests/unit/snapshot-meta-dates.test.ts",
];

export const manifest = {
	cluster: "bundles-phase4",
	old_tests: tests,
	new_tests: tests,
	mutations: [
		{
			id: "bundles4/signature-check-skipped-when-present",
			file: "bundle/open.ts",
			find: "const verified = await opts.verifier.verify(payload.value, signature);\n\t\tif (!verified.ok) return verified;",
			replace: "",
			guards: "a signature that fails verification rejects the bundle",
		},
		{
			id: "bundles4/signature-missing-not-firing",
			file: "bundle/open.ts",
			find: 'return err(bundle_rejected("signature_missing", "verifier provided but manifest carries no signature"));',
			replace: "",
			guards: "a verifier with an unsigned manifest is signature_missing",
		},
		{
			id: "bundles4/signing-payload-includes-signature",
			file: "bundle/manifest.ts",
			find: "delete stripped.signature;",
			replace: "",
			guards: "the signed payload excludes the signature itself (sign/verify round-trips)",
		},
		{
			id: "bundles4/replay-rebuilds-skips-retries",
			file: "testing/laws/replication.ts",
			find: 'await apply_checked("replay_rebuilds", opts.apply, live, earlier);',
			replace: "",
			guards: "replay_rebuilds actually re-applies earlier items (a non-idempotent apply fails the law)",
		},
		{
			id: "bundles4/apply-commutative-same-order",
			file: "testing/laws/replication.ts",
			find: 'await apply_checked("apply_commutative", opts.apply, ba, b);\n\t\t\tawait apply_checked("apply_commutative", opts.apply, ba, a);',
			replace:
				'await apply_checked("apply_commutative", opts.apply, ba, a);\n\t\t\tawait apply_checked("apply_commutative", opts.apply, ba, b);',
			guards: "apply_commutative applies the second destination in the reverse order",
		},
		{
			id: "bundles4/file-meta-read-error-as-empty",
			file: "backend/file.ts",
			find: '(cause) => unreadable_file_error("store metadata", path, cause),\n\t\t);',
			replace: '() => new Error("x"),\n\t\t);\n\t\tif (!parsed.ok) return ok(new Map<string, SnapshotMeta>());',
			guards: "a corrupt/unreadable _meta.json is an error, never an empty store",
		},
		{
			id: "bundles4/file-put-overwrites-corrupt-meta",
			file: "backend/file.ts",
			find: "const store_meta = new Map(await read_store_meta_or_throw(meta.store_id));",
			replace: "const store_meta = new Map<string, SnapshotMeta>();",
			guards: "put never rewrites a corrupt _meta.json from an empty map",
		},
		{
			id: "bundles4/errno-classifier-always-true",
			file: "bundle/open.ts",
			find: 'if (error.kind !== "storage_error" || has_errno_code(error.cause)) return error;',
			replace: "return error;",
			guards: "parse/schema corruption is bundle_rejected, not a retried storage_error",
		},
		{
			id: "bundles4/errno-classifier-always-false",
			file: "bundle/open.ts",
			find: 'if (error.kind !== "storage_error" || has_errno_code(error.cause)) return error;',
			replace: 'if (error.kind !== "storage_error") return error;',
			guards: "genuine fs errors (EACCES) stay a retried storage_error",
		},
		{
			id: "bundles4/observation-decode-throw-restored",
			file: "observations/client.ts",
			find: "return try_catch(\n\t\t() => decode(row),",
			replace: "return ok(decode(row)) as never;\n\treturn try_catch(\n\t\t() => decode(row),",
			guards: "an undecodable observation row yields an error event/err, never a throw",
		},
		{
			id: "bundles4/observation-date-unchecked",
			file: "observations/storage.ts",
			find: "const row_date_schema = z.coerce.date();",
			replace: "const row_date_schema = z.any().transform((v: string) => new Date(v));",
			guards: "an observation row with an unparsable created_at/observed_at fails to decode",
		},
		{
			id: "bundles4/validation-error-unclassified",
			file: "bundle/open.ts",
			find: 'if (error.kind === "validation_error") {',
			replace: "if (false as boolean) {",
			guards: "a section that cannot be canonicalised is a rejection, not a leaked validation_error",
		},
		{
			id: "bundles4/date-refine-removed",
			file: "utils.ts",
			find: '.refine((v) => !Number.isNaN(new Date(v).getTime()), { message: "unparsable timestamp" });',
			replace: ";",
			guards: "unparsable created_at/invoked_at are rejected by the raw meta schema",
		},
	],
} satisfies MutationManifest;
