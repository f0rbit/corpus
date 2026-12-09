import type { MutationManifest } from "./types.js";

// Brand-new behaviour (copy() observations/after/before, canonical_json): there is no meaningful old side at the
// pre-feature base, so run with `--base HEAD` once the lib code is committed — old and new then run the same tests
// and every mutant must be KILLED on both sides.
const tests = [
	"tests/integration/copy.test.ts",
	"tests/property/copy-laws.test.ts",
	"tests/unit/canonical-json.test.ts",
	"tests/property/observation-row-roundtrip.test.ts",
];

export const manifest = {
	cluster: "bundles-phase1",
	old_tests: tests,
	new_tests: tests,
	mutations: [
		{
			id: "bundles1/observation-identical-not-skipped",
			file: "copy.ts",
			find: "} else if (existing === canon.value) {",
			replace: "} else if (false) {",
			guards: "an observation already present with identical canonical content is skipped, not re-queued",
		},
		{
			id: "bundles1/observation-conflict-silently-skipped",
			file: "copy.ts",
			find: "} else if (existing === canon.value) {",
			replace: "} else if (true) {",
			guards: "an observation id present with DIFFERENT content aborts with validation_error",
		},
		{
			id: "bundles1/observations-summary-leaks-when-unset",
			file: "copy.ts",
			find: "...(want_observations && {",
			replace: "...(true && {",
			guards: "CopySummary carries no `observations` field unless opts.observations is true",
		},
		{
			id: "bundles1/store-done-observations-leaks-when-unset",
			file: "copy.ts",
			find: "...(observation_counts && { observations: observation_counts }),",
			replace: "observations: observation_counts ?? { copied: 0, skipped: 0 },",
			guards: "store_done events carry no `observations` field unless opts.observations is true",
		},
		{
			id: "bundles1/after-not-threaded-to-snapshots",
			file: "copy.ts",
			find: "...(opts.after !== undefined && { after: opts.after }),",
			replace: "",
			guards: "opts.after filters the source snapshot listing",
		},
		{
			id: "bundles1/before-not-threaded-to-snapshots",
			file: "copy.ts",
			find: "...(opts.before !== undefined && { before: opts.before }),",
			replace: "",
			guards: "opts.before filters the source snapshot listing",
		},
		{
			id: "bundles1/after-not-threaded-to-observations",
			file: "copy.ts",
			find: "...(opts.after !== undefined && { created_after: opts.after }),",
			replace: "",
			guards: "opts.after filters observations by created_at",
		},
		{
			id: "bundles1/before-not-threaded-to-observations",
			file: "copy.ts",
			find: "...(opts.before !== undefined && { created_before: opts.before }),",
			replace: "",
			guards: "opts.before filters observations by created_at",
		},
		{
			id: "bundles1/tags-version-filter-dropped",
			file: "copy.ts",
			find: "...(opts.tags !== undefined && opts.tags.length > 0 && { version_filter: metas.map((m) => m.version) }),",
			replace: "",
			guards: "with tags set, only observations of the selected versions are copied",
		},
		{
			id: "bundles1/dest-observations-precondition-dropped",
			file: "copy.ts",
			find: "if (!dest.apply_batch) {",
			replace: "if (false) {",
			guards: "observations: true without dest apply_batch is an invalid_config before any store is touched",
		},
		{
			id: "bundles1/canonical-json-keys-unsorted",
			file: "canonical-json.ts",
			find: "Object.entries(value).toSorted(by_key)",
			replace: "Object.entries(value)",
			guards: "canonical_json sorts object keys",
		},
		{
			id: "bundles1/canonical-json-nan-accepted",
			file: "canonical-json.ts",
			find: "return Number.isFinite(value)",
			replace: "return true",
			guards: "canonical_json rejects NaN/Infinity",
		},
		{
			id: "bundles1/canonical-json-class-instance-accepted",
			file: "canonical-json.ts",
			find: 'if (!is_plain_object(value)) return reject(path, "not a plain object");',
			replace: "",
			guards: "canonical_json rejects Date/Map/class instances",
		},
	],
} satisfies MutationManifest;
