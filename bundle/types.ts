import type { Backend, ContentType } from "../types.js";
import type { BundleManifest } from "./manifest.js";

/**
 * Module-private brand proving a bundle has passed full verification.
 * Runtime code cannot fabricate a `VerifiedBundle` — only `open_bundle`
 * (which performed every AD-3 check) produces one.
 */
declare const verified_brand: unique symbol;

/**
 * A `bundle_id` — time-sortable (`<yyyymmddThhmmssZ>-<8 hex>`), usable as a
 * spool directory name, and matched by `bundle_id_schema`.
 * @category Bundle
 * @group Bundle Types
 */
export type BundleRef = string & { readonly __brand: "BundleRef" };

/**
 * A bundle that passed every `open_bundle` verification step (manifest,
 * store sets, snapshot invariants, blob hashes, observations). Carries its
 * own backend rooted at the bundle directory, ready for `apply_bundle`.
 * @category Bundle
 * @group Bundle Types
 */
export type VerifiedBundle<M> = {
	readonly root: string;
	readonly manifest: BundleManifest<M>;
	readonly backend: Backend;
	readonly [verified_brand]: true;
};

/**
 * A bundle that finished building but has not been verified. Exactly the
 * shape `build_bundle` returns — consumers can trust the digest fields
 * because they were computed over the staging backend, not because the
 * bundle was verified.
 * @category Bundle
 * @group Bundle Types
 */
export type BuiltBundle<M> = {
	readonly root: string;
	readonly manifest: BundleManifest<M>;
};

/**
 * Per-store copy counts reported by `apply_bundle`. Snapshots are copied
 * idempotently (skip on data-key presence); observations skip on identical
 * canonical rows.
 * @category Bundle
 * @group Bundle Types
 */
export type StoreApplyStats = {
	versions_copied: number;
	versions_skipped: number;
	/**
	 * Versions rejected by the apply's `filter`. Present ONLY when a filter
	 * was supplied to `apply_bundle`; absent (not `undefined`) otherwise.
	 */
	versions_filtered?: number;
	observations_copied: number;
	observations_skipped: number;
};

/**
 * Whole-bundle apply outcome. `data_objects_copied` / `bytes_copied` span
 * every store; `bytes_copied` counts literal stored bytes (post-encode).
 * @category Bundle
 * @group Bundle Types
 */
export type ApplySummary = {
	bundle_id: string;
	stores: Record<string, StoreApplyStats>;
	data_objects_copied: number;
	bytes_copied: number;
};

/**
 * The slice of a `StoreDefinition` bundle verification needs: an allowlist
 * id plus a codec for content-type checks and decode validation. Any
 * `StoreDefinition<Id, T>` is assignable — the value type is deliberately
 * erased, because verification only proves the stored bytes decode.
 * @category Bundle
 * @group Bundle Types
 */
export type BundleStoreSpec = {
	readonly id: string;
	readonly codec: {
		readonly content_type: ContentType;
		readonly decode: (bytes: Uint8Array) => Promise<unknown>;
	};
};
