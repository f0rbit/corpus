/**
 * Bundle entry (Bun/Node only — uses node:fs). Import from '@f0rbit/corpus/bundle'.
 * Never re-exported from index.ts or cloudflare.ts.
 */

export {
	bundle_manifest_schema,
	BUNDLE_FORMAT,
	BUNDLE_FORMAT_VERSION,
	MANIFEST_FILE,
	read_manifest,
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

export { create_memory_transport, type MemoryTransport } from "./bundle/memory-transport.js";

export {
	to_bundle_ref,
	compare_pending,
	type BundleTransport,
	type BundleOutcome,
	type PendingRef,
} from "./bundle/transport.js";

export { create_local_spool_transport, recover_spool, prune_spool, ack_record_schema } from "./bundle/spool.js";

export { drain, type DrainOpts, type DrainSummary } from "./bundle/drain.js";

export {
	ed25519_signer,
	ed25519_verifier,
	import_ed25519_public_key,
	import_ed25519_private_key,
	ED25519_ALG,
	type BundleSigner,
	type BundleVerifier,
	type BundleSignature,
} from "./bundle/sign.js";
