import type { Backend, BundleRejectReason, CorpusError, Result, SnapshotMeta } from "../types.js";
import { err, ok } from "../types.js";
import { canonical_json } from "../canonical-json.js";
import { serialize_meta } from "../meta-json.js";
import type { Observation, ObservationRow } from "../observations/index.js";
import { observation_to_row } from "../observations/storage.js";
import { observation_id_schema } from "../observations/utils.js";
import type { ErrorTracker } from "../listing.js";
import { collect_listing } from "../listing.js";
import { compute_hash } from "../utils.js";
import { try_catch_async, pipe } from "../result.js";
import { storage_error } from "../backend/errors.js";
import { z } from "zod/v4";

const to_message = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * The manifest file name inside every bundle root.
 * @category Bundle
 * @group Bundle
 */
export const MANIFEST_FILE = "manifest.json";

/**
 * Manifest `format` literal. Anything else is `unsupported_format` (AD-1).
 * @category Bundle
 * @group Bundle
 */
export const BUNDLE_FORMAT = "corpus-bundle";

/**
 * Manifest `format_version`. Bump only on a breaking manifest change;
 * consumers reject other values with `unsupported_format`.
 * @category Bundle
 * @group Bundle
 */
export const BUNDLE_FORMAT_VERSION = 1;

/**
 * `bundle_id`: 1–128 chars of `[A-Za-z0-9_-]` — no `/`, no `..`, safe as a
 * spool directory name. Defaults to `generate_bundle_id`'s time-sortable form.
 * @category Bundle
 * @group Bundle
 */
export const bundle_id_schema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/**
 * Store id as a manifest record key: no `/`, not starting with `_` or `.` —
 * rejects `_data`, `.hidden`, `a/b` and `..`.
 * @category Bundle
 * @group Bundle
 */
export const store_id_key_schema = z.string().regex(/^[^/_.][^/]{0,255}$/);

/**
 * A `sha256:<64 hex>` content digest as carried by manifest sections.
 * @category Bundle
 * @group Bundle
 */
export const digest_schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const store_section_schema = z.strictObject({
	snapshot_count: z.number().int().min(0),
	digest: digest_schema,
});

/**
 * AD-1 manifest schema. Strict at the top level and in every sub-object —
 * unknown keys fail as `manifest_invalid`. `meta` is `z.unknown()` here;
 * the app's `SchemaLike<M>` validates it at build AND open time.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const parsed = bundle_manifest_schema.safeParse(JSON.parse(text))
 * if (!parsed.success) return bundle_rejected("manifest_invalid", parsed.error.message)
 * ```
 */
export const bundle_manifest_schema = z.strictObject({
	format: z.literal(BUNDLE_FORMAT),
	format_version: z.literal(BUNDLE_FORMAT_VERSION),
	bundle_id: bundle_id_schema,
	created_at: z.iso.datetime(),
	stores: z.record(store_id_key_schema, store_section_schema),
	observations: z.strictObject({
		count: z.number().int().min(0),
		digest: digest_schema,
		source_stores: z.array(store_id_key_schema),
	}),
	meta: z.unknown(),
	signature: z.strictObject({ alg: z.string().min(1), key_id: z.string().min(1), value: z.string().min(1) }).optional(),
});

/**
 * The manifest as the schema emits it — `meta` unvalidated.
 * @category Bundle
 * @group Bundle Types
 */
export type RawBundleManifest = z.infer<typeof bundle_manifest_schema>;

/**
 * A manifest whose `meta` has been validated against the app's
 * `SchemaLike<M>` (at build and open time).
 * @category Bundle
 * @group Bundle Types
 */
export type BundleManifest<M> = Omit<RawBundleManifest, "meta"> & { meta: M };

/**
 * One store's section of a computed manifest, plus the metas the digest
 * covers (reused by verification instead of re-listing).
 * @category Bundle
 * @group Bundle Types
 */
export type StoreSection = {
	readonly snapshot_count: number;
	readonly digest: string;
	readonly metas: SnapshotMeta[];
};

/**
 * The `observations` section of a manifest.
 * @category Bundle
 * @group Bundle Types
 */
export type ObservationsSection = {
	readonly count: number;
	readonly digest: string;
	readonly source_stores: string[];
};

/**
 * Computed observation content: the manifest section, the full sorted row
 * list the digest covers, and the client observations behind those rows.
 * @category Bundle
 * @group Bundle Types
 */
export type ObservationsContent = {
	readonly section: ObservationsSection;
	readonly rows: ObservationRow[];
	readonly observations: Observation[];
};

/**
 * Everything a manifest needs except `bundle_id`, `created_at`, `meta` and
 * `signature`.
 * @category Bundle
 * @group Bundle Types
 */
export type ManifestContent = {
	readonly stores: Record<string, { snapshot_count: number; digest: string }>;
	readonly observations: ObservationsSection;
};

/**
 * Build a `bundle_rejected` {@link CorpusError}. Optional `store_id` /
 * `version` keys appear only when valued.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * return err(bundle_rejected("store_mismatch", "snapshot v1 claims store other", {
 *   store_id: "s",
 *   version: meta.version,
 * }))
 * ```
 */
export const bundle_rejected = (
	reason: BundleRejectReason,
	message: string,
	at?: { store_id?: string; version?: string },
): CorpusError => ({
	kind: "bundle_rejected",
	reason,
	message,
	...(at?.store_id !== undefined && { store_id: at.store_id }),
	...(at?.version !== undefined && { version: at.version }),
});

/**
 * Parse a raw manifest document. A plain object carrying a foreign `format`
 * or a numeric `format_version` other than 1 fails as `unsupported_format`
 * (the forward-compatibility channel); every other schema failure — unknown
 * keys, bad `bundle_id`, missing sections, malformed digests — is
 * `manifest_invalid` with the Zod message.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const parsed = parse_manifest(JSON.parse(await Bun.file(path).text()))
 * if (!parsed.ok) return err(parsed.error)
 * ```
 */
export const parse_manifest = (raw: unknown): Result<RawBundleManifest, CorpusError> => {
	if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
		if ("format" in raw && raw.format !== BUNDLE_FORMAT) {
			return err(bundle_rejected("unsupported_format", `unsupported bundle format (expected "${BUNDLE_FORMAT}")`));
		}
		if (
			"format_version" in raw &&
			typeof raw.format_version === "number" &&
			raw.format_version !== BUNDLE_FORMAT_VERSION
		) {
			return err(
				bundle_rejected(
					"unsupported_format",
					`unsupported bundle format_version (expected ${String(BUNDLE_FORMAT_VERSION)})`,
				),
			);
		}
	}
	const parsed = bundle_manifest_schema.safeParse(raw);
	return parsed.success ? ok(parsed.data) : err(bundle_rejected("manifest_invalid", parsed.error.message));
};

/**
 * Read and parse `manifest.json` at `root`: the raw `JSON.parse` document
 * flows straight into `parse_manifest` (schema/format checks). A missing
 * file is `manifest_missing`; an unreadable or malformed document is
 * `manifest_invalid` with the underlying cause in the message. Transports
 * use this to read the `bundle_id` off an incoming bundle; `open_bundle`
 * uses it as step 1.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const manifest = await read_manifest(bundle_root)
 * if (!manifest.ok) return manifest
 * console.log(manifest.value.bundle_id)
 * ```
 */
export const read_manifest = async (root: string): Promise<Result<RawBundleManifest, CorpusError>> => {
	const file = Bun.file(`${root}/${MANIFEST_FILE}`);
	const exists = await try_catch_async(() => file.exists(), storage_error("bundle.manifest.exists"));
	if (!exists.ok) return exists;
	if (!exists.value) {
		return err(bundle_rejected("manifest_missing", `no ${MANIFEST_FILE} at ${root}`));
	}
	return pipe(
		try_catch_async<unknown, CorpusError>(
			async () => {
				const parsed: unknown = JSON.parse(await file.text());
				return parsed;
			},
			(cause) => bundle_rejected("manifest_invalid", `unreadable or malformed ${MANIFEST_FILE}: ${to_message(cause)}`),
		),
	)
		.flat_map(parse_manifest)
		.result();
};

/**
 * SHA-256 of UTF-8 `text`, prefixed `sha256:` — the digest format every
 * manifest section uses.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const digest = await sha256_text("[]") // digest of an empty section
 * ```
 */
export const sha256_text = async (text: string): Promise<string> =>
	"sha256:" + (await compute_hash(new TextEncoder().encode(text)));

const by_version = (a: SnapshotMeta, b: SnapshotMeta): number =>
	a.version < b.version ? -1 : a.version > b.version ? 1 : 0;

const by_observation_id = (a: Observation, b: Observation): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Per AD-3 step 4: every listed snapshot must claim the store it is listed
 * under (`store_mismatch`) and carry the default data-key layout
 * `store_id/content_hash` (`data_key_invalid`, AD-4). First failure wins.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const checked = check_snapshot_invariants(store_id, metas)
 * if (!checked.ok) return err(checked.error)
 * ```
 */
export const check_snapshot_invariants = (
	store_id: string,
	metas: readonly SnapshotMeta[],
): Result<void, CorpusError> => {
	for (const meta of metas) {
		if (meta.store_id !== store_id) {
			return err(
				bundle_rejected(
					"store_mismatch",
					`snapshot ${meta.version} claims store ${meta.store_id}, listed under ${store_id}`,
					{ store_id, version: meta.version },
				),
			);
		}
		if (meta.data_key !== `${store_id}/${meta.content_hash}`) {
			return err(
				bundle_rejected(
					"data_key_invalid",
					`snapshot ${meta.version} has data_key ${meta.data_key}, expected ${store_id}/${meta.content_hash}`,
					{ store_id, version: meta.version },
				),
			);
		}
	}
	return ok(undefined);
};

/**
 * Per AD-3 step 6: raw-row writes bypass `observations.put`'s id check, so
 * every bundled row id must pass `observation_id_schema`
 * (`observation_invalid`).
 * @category Bundle
 * @group Bundle
 */
export const check_observation_ids = (rows: readonly ObservationRow[]): Result<void, CorpusError> => {
	for (const row of rows) {
		const parsed = observation_id_schema.safeParse(row.id);
		if (!parsed.success) {
			return err(
				bundle_rejected(
					"observation_invalid",
					`observation id ${JSON.stringify(row.id)} does not match observation_id_schema`,
					{ store_id: row.source_store_id },
				),
			);
		}
	}
	return ok(undefined);
};

/**
 * Compute one store's manifest section: one `metadata.list` through
 * `collect_listing` (listing failures surface instead of silently
 * shortening the digest), metas sorted by version in code-unit order,
 * digest = `sha256_text(canonical_json(metas.map(serialize_meta)))`.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const section = await compute_store_section(backend, "posts", tracker)
 * if (!section.ok) return err(section.error)
 * ```
 */
export const compute_store_section = async (
	backend: Backend,
	store_id: string,
	tracker?: ErrorTracker,
): Promise<Result<StoreSection, CorpusError>> => {
	const listed = await collect_listing(tracker, backend.metadata.list(store_id));
	if (!listed.ok) return listed;
	const metas = listed.value.toSorted(by_version);
	const canonical = canonical_json(metas.map(serialize_meta));
	if (!canonical.ok) return canonical;
	return ok({ snapshot_count: metas.length, digest: await sha256_text(canonical.value), metas });
};

/**
 * Compute the manifest's `observations` section: one `observations.query()`
 * of the backend through `collect_listing`, rows via `observation_to_row`
 * sorted by id, digest = `sha256_text(canonical_json(rows))`,
 * `source_stores` = sorted unique `row.source_store_id`. A backend without
 * an observations client yields the empty section (count 0, digest of
 * `"[]"`, no source stores). The query runs without `limit`, so no default
 * truncation applies.
 * @category Bundle
 * @group Bundle
 */
export const compute_observations_section = async (
	backend: Backend,
	tracker?: ErrorTracker,
): Promise<Result<ObservationsContent, CorpusError>> => {
	if (!backend.observations) {
		return ok({
			section: { count: 0, digest: await sha256_text("[]"), source_stores: [] },
			rows: [],
			observations: [],
		});
	}
	const listed = await collect_listing(tracker, backend.observations.query());
	if (!listed.ok) return listed;
	const observations = listed.value.toSorted(by_observation_id);
	const rows = observations.map(observation_to_row);
	const canonical = canonical_json(rows);
	if (!canonical.ok) return canonical;
	const source_stores = [...new Set(rows.map((row) => row.source_store_id))].toSorted();
	return ok({
		section: { count: rows.length, digest: await sha256_text(canonical.value), source_stores },
		rows,
		observations,
	});
};

/**
 * Compute the whole manifest content: every store via
 * `compute_store_section`, then the observations section. Requires
 * `metadata.list_stores` — a backend without enumeration fails with an
 * actionable `invalid_config` instead of an "empty" manifest.
 * @category Bundle
 * @group Bundle
 */
export const compute_manifest_content = async (
	backend: Backend,
	tracker?: ErrorTracker,
): Promise<Result<ManifestContent, CorpusError>> => {
	if (!backend.metadata.list_stores) {
		return err({
			kind: "invalid_config",
			message: "backend does not implement metadata.list_stores — bundle manifests require store enumeration",
		});
	}
	const listed = await collect_listing(tracker, backend.metadata.list_stores());
	if (!listed.ok) return listed;
	const stores: Record<string, { snapshot_count: number; digest: string }> = {};
	for (const store_id of listed.value) {
		const section = await compute_store_section(backend, store_id, tracker);
		if (!section.ok) return section;
		stores[store_id] = { snapshot_count: section.value.snapshot_count, digest: section.value.digest };
	}
	const observations = await compute_observations_section(backend, tracker);
	if (!observations.ok) return observations;
	return ok({ stores, observations: observations.value.section });
};

/**
 * The signing payload (AD-1): canonical JSON of the manifest with
 * `signature` stripped, UTF-8 encoded. Deterministic across key order in
 * the source manifest because `canonical_json` sorts recursively.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const payload = signing_payload(manifest)
 * const signature = await signer.sign(payload.value)
 * ```
 */
export const signing_payload = (manifest: RawBundleManifest): Result<Uint8Array, CorpusError> => {
	const stripped: Record<string, unknown> = { ...manifest };
	delete stripped.signature;
	const canonical = canonical_json(stripped);
	if (!canonical.ok) return canonical;
	return ok(new TextEncoder().encode(canonical.value));
};

/**
 * The injected-clock default (AD-6). The bundle module's only ambient
 * effect site besides `generate_bundle_id`'s random suffix.
 * @category Bundle
 * @group Bundle
 */
export const system_clock = (): Date => new Date();

/**
 * A time-sortable default `bundle_id` (AD-1): UTC
 * `<yyyymmddThhmmssZ>-<8 hex>` from the given instant plus
 * `crypto.getRandomValues` — ids from different seconds sort by time.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const bundle_id = generate_bundle_id(clock()) // "20260101T000000Z-1a2b3c4d"
 * ```
 */
export const generate_bundle_id = (now: Date): string => {
	const stamp = now
		.toISOString()
		.replaceAll("-", "")
		.replaceAll(":", "")
		.replace(/\.\d{3}Z$/, "Z");
	const random = crypto.getRandomValues(new Uint8Array(4));
	const suffix = Array.from(random)
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	return `${stamp}-${suffix}`;
};
