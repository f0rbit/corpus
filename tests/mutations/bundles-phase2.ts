import type { MutationManifest } from "./types.js";

// Brand-new behaviour (bundle/ build, open, apply): there is no old side at the pre-feature base, so run with
// `--base HEAD` once the lib code is committed — old and new then run the same tests and every mutant must be
// KILLED on both sides.
const tests = [
	"tests/unit/bundle-manifest.test.ts",
	"tests/integration/bundle-build.test.ts",
	"tests/integration/bundle-open.test.ts",
	"tests/integration/bundle-apply.test.ts",
];

export const manifest = {
	cluster: "bundles-phase2",
	old_tests: tests,
	new_tests: tests,
	mutations: [
		{
			id: "bundles2/digest-omits-tags",
			file: "meta-json.ts",
			find: "...(meta.tags ? { tags: meta.tags } : {}),",
			replace: "",
			guards: "the snapshot digest covers tags (tampering with tags is a digest_mismatch)",
		},
		{
			id: "bundles2/data-key-invariant-removed",
			file: "bundle/manifest.ts",
			find: "if (meta.data_key !== `${store_id}/${meta.content_hash}`) {",
			replace: "if (false) {",
			guards: "every snapshot carries the default data_key layout (data_key_invalid)",
		},
		{
			id: "bundles2/store-mismatch-removed",
			file: "bundle/manifest.ts",
			find: "if (meta.store_id !== store_id) {",
			replace: "if (false) {",
			guards: "a snapshot listed under one store may not claim another (store_mismatch)",
		},
		{
			id: "bundles2/blob-hash-check-removed",
			file: "bundle/open.ts",
			find: "if (hash !== work.meta.content_hash) {",
			replace: "if (false) {",
			guards: "open_bundle re-hashes every blob (blob_hash_mismatch)",
		},
		{
			id: "bundles2/undeclared-store-check-removed",
			file: "bundle/open.ts",
			find: "if (!manifest_ids.has(store_id)) {",
			replace: "if (false) {",
			guards: "a store on disk but absent from the manifest rejects (undeclared_store)",
		},
		{
			id: "bundles2/missing-store-check-removed",
			file: "bundle/open.ts",
			find: "if (!on_disk.has(store_id)) {",
			replace: "if (false) {",
			guards: "a manifest store absent on disk rejects (missing_store)",
		},
		{
			id: "bundles2/observation-digest-check-removed",
			file: "bundle/open.ts",
			find: "if (section.digest !== manifest.observations.digest) {",
			replace: "if (false) {",
			guards: "tampered observation rows reject (observation_digest_mismatch)",
		},
		{
			id: "bundles2/staging-cleanup-removed",
			file: "bundle/build.ts",
			find: "if (!fill_outcome.ok) return fail(fill_outcome.error);",
			replace: "if (!fill_outcome.ok) return err(fill_outcome.error);",
			guards: "a failed fill removes the .building staging directory",
		},
		{
			id: "bundles2/manifest-strict-object-loosened",
			file: "bundle/manifest.ts",
			find: "export const bundle_manifest_schema = z.strictObject({",
			replace: "export const bundle_manifest_schema = z.object({",
			guards: "unknown top-level manifest keys are rejected (manifest_invalid)",
		},
		{
			id: "bundles2/apply-stray-store-check-removed",
			file: "bundle/apply.ts",
			find: "if (stray !== undefined) {",
			replace: "if (false) {",
			guards: "apply_bundle rejects a requested store the bundle does not contain",
		},
		{
			id: "bundles2/apply-observations-flag-forced-off",
			file: "bundle/apply.ts",
			find: "...(want_observations && { observations: true }),",
			replace: "",
			guards: "apply_bundle copies bundled observations when the manifest carries them",
		},
	],
} satisfies MutationManifest;
