/**
 * Bundle entry (Bun/Node only — uses node:fs). Import from '@f0rbit/corpus/bundle'.
 * Never re-exported from index.ts or cloudflare.ts.
 */

export {
	bundle_manifest_schema,
	BUNDLE_FORMAT,
	BUNDLE_FORMAT_VERSION,
	MANIFEST_FILE,
	type RawBundleManifest,
	type BundleManifest,
} from "./bundle/manifest.js";

export type {
	BundleRef,
	VerifiedBundle,
	BuiltBundle,
	ApplySummary,
	StoreApplyStats,
	BundleStoreSpec,
} from "./bundle/types.js";

export { build_bundle, type BuildBundleOpts } from "./bundle/build.js";
export { open_bundle, type OpenBundleOpts } from "./bundle/open.js";
export { apply_bundle, type ApplyBundleOpts } from "./bundle/apply.js";
