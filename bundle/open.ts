/**
 * @module Bundle/Open
 * @description `open_bundle` — full AD-3 verification of an on-disk bundle
 * directory. Reads only; the first failing check rejects the bundle and
 * nothing is ever written to the bundle root.
 */

import type { Backend, CorpusError, Result, SchemaLike, SnapshotMeta } from "../types.js";
import { define_store, err, ok } from "../types.js";
import type { ObservationRow, ObservationTypeDef } from "../observations/index.js";
import { try_catch, try_catch_async } from "../result.js";
import { parallel_map } from "../concurrency.js";
import { binary_codec, compute_hash } from "../utils.js";
import type { ErrorTracker } from "../listing.js";
import { collect_listing, with_error_tracking } from "../listing.js";
import { create_file_backend } from "../backend/file.js";
import { storage_error } from "../backend/errors.js";
import { create_store } from "../corpus.js";
import {
	MANIFEST_FILE,
	bundle_rejected,
	check_observation_ids,
	check_snapshot_invariants,
	compute_observations_section,
	compute_store_section,
	parse_manifest,
	type RawBundleManifest,
} from "./manifest.js";
import type { BundleStoreSpec, VerifiedBundle } from "./types.js";

/**
 * Options for {@link open_bundle}. `meta_schema` is required (D8) and
 * validates the manifest's `meta` at open time. `stores` and
 * `observation_types` are optional allowlists that additionally pin store
 * codecs and observation content shapes. A `verifier` slot lands in phase 4
 * (AD-3 step 2).
 * @category Bundle
 * @group Bundle
 */
export type OpenBundleOpts<M> = {
	meta_schema: SchemaLike<M>;
	stores?: readonly BundleStoreSpec[];
	observation_types?: readonly ObservationTypeDef<unknown>[];
	concurrency?: number;
};

/**
 * The default blob-read concurrency (bounded `parallel_map`, AD-3 step 5).
 */
const DEFAULT_CONCURRENCY = 4;

const to_message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * Read and JSON-parse the raw manifest document. A missing
 * `manifest.json` is `manifest_missing`; an unreadable or non-JSON document
 * is `manifest_invalid`.
 */
const read_raw_manifest = async (root: string): Promise<Result<unknown, CorpusError>> => {
	const file = Bun.file(`${root}/${MANIFEST_FILE}`);
	const exists = await try_catch_async(() => file.exists(), storage_error("bundle.manifest.exists"));
	if (!exists.ok) return exists;
	if (!exists.value) {
		return err(bundle_rejected("manifest_missing", `no ${MANIFEST_FILE} at ${root}`));
	}
	const text = await try_catch_async(
		() => file.text(),
		(cause) => bundle_rejected("manifest_invalid", `unreadable ${MANIFEST_FILE}: ${to_message(cause)}`),
	);
	if (!text.ok) return text;
	return try_catch<unknown, CorpusError>(
		() => JSON.parse(text.value),
		(cause) => bundle_rejected("manifest_invalid", `malformed ${MANIFEST_FILE}: ${to_message(cause)}`),
	);
};

/**
 * AD-3 step 3: on-disk store set must equal the manifest's store set, and
 * with an allowlist, every manifest store and every
 * `observations.source_stores` entry must be a listed spec id.
 */
const verify_store_sets = async (
	backend: Backend,
	manifest: RawBundleManifest,
	tracker: ErrorTracker,
	specs?: readonly BundleStoreSpec[],
): Promise<Result<void, CorpusError>> => {
	if (!backend.metadata.list_stores) {
		return err({
			kind: "invalid_config",
			message: "bundle backend does not implement metadata.list_stores — verification requires store enumeration",
		});
	}
	const listed = await collect_listing(tracker, backend.metadata.list_stores());
	if (!listed.ok) return listed;
	const on_disk = new Set(listed.value);
	const manifest_ids = new Set(Object.keys(manifest.stores));
	for (const store_id of [...on_disk].toSorted()) {
		if (!manifest_ids.has(store_id)) {
			return err(
				bundle_rejected("undeclared_store", `store ${store_id} exists on disk but is not in the manifest`, {
					store_id,
				}),
			);
		}
	}
	for (const store_id of [...manifest_ids].toSorted()) {
		if (!on_disk.has(store_id)) {
			return err(
				bundle_rejected("missing_store", `manifest lists store ${store_id}, which is not on disk`, { store_id }),
			);
		}
	}
	if (!specs) return ok(undefined);
	const spec_ids = new Set(specs.map((spec) => spec.id));
	const allowed = [...manifest_ids, ...manifest.observations.source_stores].toSorted();
	for (const store_id of allowed) {
		if (!spec_ids.has(store_id)) {
			return err(bundle_rejected("undeclared_store", `store ${store_id} is not in the store allowlist`, { store_id }));
		}
	}
	return ok(undefined);
};

/** One verified store: its id and the metas the digest was computed over. */
type VerifiedStore = { store_id: string; metas: SnapshotMeta[] };

/**
 * AD-3 step 4: per store (sorted), one `metadata.list` through
 * `compute_store_section`; snapshot invariants first, then count and
 * digest against the manifest.
 */
const verify_store_sections = async (
	backend: Backend,
	manifest: RawBundleManifest,
	tracker: ErrorTracker,
): Promise<Result<VerifiedStore[], CorpusError>> => {
	const verified: VerifiedStore[] = [];
	const entries = Object.entries(manifest.stores).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [store_id, recorded] of entries) {
		const section = await compute_store_section(backend, store_id, tracker);
		if (!section.ok) return section;
		const invariants = check_snapshot_invariants(store_id, section.value.metas);
		if (!invariants.ok) return invariants;
		if (section.value.snapshot_count !== recorded.snapshot_count) {
			return err(
				bundle_rejected(
					"count_mismatch",
					`store ${store_id}: manifest lists ${String(recorded.snapshot_count)} snapshots, found ${String(section.value.snapshot_count)}`,
					{ store_id },
				),
			);
		}
		if (section.value.digest !== recorded.digest) {
			return err(
				bundle_rejected(
					"digest_mismatch",
					`store ${store_id}: snapshot digest ${section.value.digest} does not match manifest digest ${recorded.digest}`,
					{ store_id },
				),
			);
		}
		verified.push({ store_id, metas: section.value.metas });
	}
	return ok(verified);
};

/** One blob to re-hash: the listed meta plus the optional store spec. */
type BlobWork = { store_id: string; meta: SnapshotMeta; spec: BundleStoreSpec | undefined };

/**
 * A `not_found` from the data layer is a corrupted/incomplete bundle
 * (`blob_missing`); any other failure (storage_error, …) propagates
 * unchanged so a transient disk error never ack-rejects a bundle.
 */
const as_blob_missing = (error: CorpusError, at: { store_id: string; version: string }): CorpusError =>
	error.kind === "not_found"
		? bundle_rejected("blob_missing", `blob missing for ${at.store_id}/${at.version}`, at)
		: error;

/**
 * AD-3 step 5 for one snapshot: read the stored bytes once through
 * `get_handle_by_meta`, re-hash them (D3), and — when a spec exists — check
 * the declared content type and that the codec decodes the bytes.
 */
const check_blob = async (backend: Backend, work: BlobWork): Promise<Result<void, CorpusError>> => {
	const at = { store_id: work.store_id, version: work.meta.version };
	const store = create_store(backend, define_store(work.store_id, binary_codec()));
	const handle = await store.get_handle_by_meta(work.meta);
	if (!handle.ok) return err(as_blob_missing(handle.error, at));
	const bytes = await handle.value.handle.bytes();
	if (!bytes.ok) return err(as_blob_missing(bytes.error, at));
	const hash = await compute_hash(bytes.value);
	if (hash !== work.meta.content_hash) {
		return err(
			bundle_rejected(
				"blob_hash_mismatch",
				`blob for ${work.store_id}/${work.meta.version} hashes to ${hash}, manifest content_hash is ${work.meta.content_hash}`,
				at,
			),
		);
	}
	const spec = work.spec;
	if (spec) {
		if (work.meta.content_type !== spec.codec.content_type) {
			return err(
				bundle_rejected(
					"decode_failed",
					`snapshot ${work.meta.version} in ${work.store_id} has content_type ${work.meta.content_type}, spec expects ${spec.codec.content_type}`,
					at,
				),
			);
		}
		const decoded = await try_catch_async(
			() => spec.codec.decode(bytes.value),
			(cause) =>
				bundle_rejected(
					"decode_failed",
					`codec decode failed for ${work.store_id}/${work.meta.version}: ${to_message(cause)}`,
					at,
				),
		);
		if (!decoded.ok) return err(decoded.error);
	}
	return ok(undefined);
};

/**
 * AD-3 step 5 across every verified snapshot: bounded `parallel_map` with an
 * abort flag — the first rejection stops new work (copy.ts's pattern).
 */
const verify_blobs = async (
	backend: Backend,
	stores: VerifiedStore[],
	opts: Pick<OpenBundleOpts<never>, "stores" | "concurrency">,
): Promise<Result<void, CorpusError>> => {
	const specs = opts.stores ? new Map(opts.stores.map((spec) => [spec.id, spec] as const)) : undefined;
	const work: BlobWork[] = stores.flatMap((store) =>
		store.metas.map((meta) => ({ store_id: store.store_id, meta, spec: specs?.get(store.store_id) })),
	);
	let aborted: CorpusError | undefined;
	await parallel_map(
		work,
		async (item) => {
			if (aborted) return;
			const result = await check_blob(backend, item);
			if (!result.ok) aborted = result.error;
		},
		opts.concurrency ?? DEFAULT_CONCURRENCY,
	);
	return aborted ? err(aborted) : ok(undefined);
};

/**
 * AD-3 step 6 for one observation row: with an allowlist, the row's type
 * must be listed and its content must pass that type's schema.
 */
const check_observation_content = (
	row: ObservationRow,
	type_def: ObservationTypeDef<unknown> | undefined,
): CorpusError | undefined => {
	const at = { store_id: row.source_store_id };
	if (!type_def) {
		return bundle_rejected(
			"observation_invalid",
			`observation ${row.id} has type ${row.type}, not listed in observation_types`,
			at,
		);
	}
	const content = try_catch<unknown, CorpusError>(
		() => JSON.parse(row.content),
		(cause) =>
			bundle_rejected(
				"observation_invalid",
				`observation ${row.id} content is not valid JSON: ${to_message(cause)}`,
				at,
			),
	);
	if (!content.ok) return content.error;
	const parsed = type_def.schema.safeParse(content.value);
	if (!parsed.success) {
		return bundle_rejected(
			"observation_invalid",
			`observation ${row.id} content does not pass the schema for ${row.type}: ${parsed.error.message}`,
			at,
		);
	}
	return undefined;
};

/**
 * AD-3 step 6: observations through one `observations.query()` — row ids,
 * source-store membership, optional type allowlist + content validation,
 * then count and digest against the manifest.
 */
const verify_observations = async (
	backend: Backend,
	manifest: RawBundleManifest,
	tracker: ErrorTracker,
	type_defs?: readonly ObservationTypeDef<unknown>[],
): Promise<Result<void, CorpusError>> => {
	const wrapped = await try_catch_async(
		() => compute_observations_section(backend, tracker),
		// The only throw path from here is a hostile row whose `content` is not
		// JSON (`row_to_observation` parses it) — a bundled-observation defect.
		(cause) =>
			bundle_rejected("observation_invalid", `bundled observation rows could not be read: ${to_message(cause)}`),
	);
	if (!wrapped.ok) return wrapped;
	const computed = wrapped.value;
	if (!computed.ok) return computed;
	const { section, rows } = computed.value;
	const ids = check_observation_ids(rows);
	if (!ids.ok) return ids;
	const source_stores = new Set(manifest.observations.source_stores);
	for (const row of rows) {
		if (!source_stores.has(row.source_store_id)) {
			return err(
				bundle_rejected(
					"observation_source_invalid",
					`observation ${row.id} sources store ${row.source_store_id}, which is not in the manifest's source_stores`,
					{ store_id: row.source_store_id },
				),
			);
		}
	}
	if (type_defs) {
		const by_name = new Map(type_defs.map((type_def) => [type_def.name, type_def] as const));
		for (const row of rows) {
			const rejected = check_observation_content(row, by_name.get(row.type));
			if (rejected) return err(rejected);
		}
	}
	if (section.count !== manifest.observations.count) {
		return err(
			bundle_rejected(
				"observation_count_mismatch",
				`manifest lists ${String(manifest.observations.count)} observations, found ${String(section.count)}`,
			),
		);
	}
	if (section.digest !== manifest.observations.digest) {
		return err(
			bundle_rejected(
				"observation_digest_mismatch",
				`observation digest ${section.digest} does not match manifest digest ${manifest.observations.digest}`,
			),
		);
	}
	return ok(undefined);
};

/**
 * Verify an on-disk bundle directory and return a `VerifiedBundle` carrying
 * a file backend rooted at `root`, ready for `apply_bundle`. Every AD-3
 * check runs before anything is written (nothing ever is); the first
 * failing check rejects the bundle with a `bundle_rejected` error whose
 * `reason` is one of `BUNDLE_REJECT_REASONS`. `signature_*` reasons are
 * reserved for phase 4's verifier.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const bundle = await open_bundle(dir, { meta_schema: MetaSchema })
 * if (!bundle.ok) {
 *   console.error(`bundle rejected: ${bundle.error.reason}`)
 *   return bundle
 * }
 * // bundle.value.manifest.meta is typed; bundle.value.backend is verified
 * ```
 */
export const open_bundle = async <M>(
	root: string,
	opts: OpenBundleOpts<M>,
): Promise<Result<VerifiedBundle<M>, CorpusError>> => {
	const raw = await read_raw_manifest(root);
	if (!raw.ok) return raw;
	const manifest = parse_manifest(raw.value);
	if (!manifest.ok) return manifest;
	const meta = opts.meta_schema.safeParse(manifest.value.meta);
	if (!meta.success) return err(bundle_rejected("meta_invalid", meta.error.message));

	const { on_event, tracker } = with_error_tracking();
	const backend = create_file_backend({ base_path: root, on_event });

	const store_sets = await verify_store_sets(backend, manifest.value, tracker, opts.stores);
	if (!store_sets.ok) return store_sets;

	const sections = await verify_store_sections(backend, manifest.value, tracker);
	if (!sections.ok) return sections;

	const blobs = await verify_blobs(backend, sections.value, opts);
	if (!blobs.ok) return blobs;

	const observations = await verify_observations(backend, manifest.value, tracker, opts.observation_types);
	if (!observations.ok) return observations;

	// The verified_brand symbol is module-private to bundle/types.ts; this is the single
	// sanctioned mint — every AD-3 check above has run on these exact bytes. The local
	// binding keeps the assertion non-literal (consistent-type-assertions).
	const verified = { root, manifest: { ...manifest.value, meta: meta.data }, backend };
	return ok(verified as VerifiedBundle<M>);
};
