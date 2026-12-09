import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create_file_backend } from "../backend/file.js";
import { storage_error, to_error } from "../backend/errors.js";
import { canonical_json } from "../canonical-json.js";
import { with_error_tracking } from "../listing.js";
import { try_catch, try_catch_async } from "../result.js";
import type { Backend, CorpusError, Result, SchemaLike } from "../types.js";
import { err, ok } from "../types.js";
import {
	BUNDLE_FORMAT,
	BUNDLE_FORMAT_VERSION,
	MANIFEST_FILE,
	bundle_id_schema,
	bundle_manifest_schema,
	bundle_rejected,
	check_observation_ids,
	check_snapshot_invariants,
	compute_manifest_content,
	compute_observations_section,
	compute_store_section,
	generate_bundle_id,
	system_clock,
} from "./manifest.js";
import type { RawBundleManifest } from "./manifest.js";
import { signing_payload } from "./manifest.js";
import type { BuiltBundle } from "./types.js";
import type { BundleSigner } from "./sign.js";

/**
 * Options for {@link build_bundle}.
 * @category Bundle
 * @group Bundle Types
 */
export type BuildBundleOpts<M, E> = {
	/** Final bundle directory. Must not exist; the staging tree is renamed onto it atomically. */
	root: string;
	/** App manifest schema. Validates `meta` at build AND open time (D8). */
	meta_schema: SchemaLike<M>;
	/** App-defined manifest payload. Must be JSON-safe — a `Date` or class instance fails the build. */
	meta: M;
	/**
	 * Populates the staging backend. Payload mode: build a corpus over
	 * `staging` and run every `tx.put` / `tx.observe` inside ONE
	 * `corpus.transaction` (exactly one `apply_batch`). Export mode:
	 * `copy(source, staging, { stores, after, observations: true })`.
	 */
	fill: (staging: Backend) => Promise<Result<unknown, E>>;
	/** Injected clock for `bundle_id` and `created_at`. Defaults to `system_clock`. */
	clock?: () => Date;
	/** Explicit bundle id; must match `bundle_id_schema`. Defaults to `generate_bundle_id(clock())`. */
	bundle_id?: string;
	/**
	 * Signs the manifest (AD-9) after schema validation: the signer
	 * receives `signing_payload(manifest)` (canonical JSON without
	 * `signature`); the returned signature is spliced in, the signed
	 * manifest is re-validated against `bundle_manifest_schema`, and that
	 * document is written canonically. A signer error fails the build with
	 * the ORIGINAL error (staging cleaned). Receivers verify with an
	 * `open_bundle` `verifier`.
	 */
	signer?: BundleSigner;
};

const meta_error = (cause: unknown, detail: string): CorpusError => ({
	kind: "validation_error",
	cause: to_error(cause),
	message: `build_bundle: meta: ${detail}`,
});

/**
 * AD-6 meta gate: `meta` must survive `canonical_json` (JSON-safe: no `Date`,
 * no class instance, no `undefined`) and then pass the app's
 * `meta_schema`. The parsed value becomes the manifest's `meta`.
 */
const parse_meta = <M>(meta_schema: SchemaLike<M>, meta: unknown): Result<M, CorpusError> => {
	const canonical = canonical_json(meta);
	if (!canonical.ok) {
		return canonical.error.kind === "validation_error"
			? err(meta_error(canonical.error.cause, canonical.error.message))
			: err(canonical.error);
	}
	// canonical_json guarantees JSON-valid text, so this closure fails only on
	// a schema rejection (ZodError) — both surface as `build_bundle: meta: …`.
	return try_catch(
		() => meta_schema.parse(JSON.parse(canonical.value)),
		(cause) => meta_error(cause, to_error(cause).message),
	);
};

const validate_bundle_id = (candidate: string): Result<string, CorpusError> => {
	const parsed = bundle_id_schema.safeParse(candidate);
	return parsed.success
		? ok(parsed.data)
		: err({
				kind: "invalid_config",
				message: `build_bundle: bundle_id ${JSON.stringify(candidate)} does not match bundle_id_schema`,
			});
};

/** `root` must not exist. A stat failure is treated as absent; a real
 * environment failure resurfaces at the mkdir/rename steps. */
const root_absent = async (root: string): Promise<Result<void, CorpusError>> => {
	const probed = await try_catch_async(() => stat(root), storage_error("build_bundle.stat_root"));
	if (probed.ok) {
		return err({ kind: "invalid_config", message: `build_bundle: root ${root} already exists` });
	}
	return ok(undefined);
};

/** Remove any stale `<root>.building`, then create a fresh staging dir. */
const stage = async (staging: string): Promise<Result<void, CorpusError>> => {
	const cleared = await try_catch_async(
		() => rm(staging, { recursive: true, force: true }),
		storage_error("build_bundle.clear_staging"),
	);
	if (!cleared.ok) return cleared;
	return try_catch_async(async () => {
		await mkdir(staging, { recursive: true });
	}, storage_error("build_bundle.mkdir_staging"));
};

/**
 * AD-9 signing: sign `signing_payload` of the schema-valid unsigned
 * manifest, splice the signature in, and re-validate the signed document
 * against `bundle_manifest_schema` so the written manifest is guaranteed
 * schema-valid.
 */
const signed_manifest = async (
	valid: RawBundleManifest,
	signer: BundleSigner,
): Promise<Result<RawBundleManifest, CorpusError>> => {
	const payload = signing_payload(valid);
	if (!payload.ok) return err(payload.error);
	const signature = await signer.sign(payload.value);
	if (!signature.ok) return err(signature.error);
	const revalidated = bundle_manifest_schema.safeParse({ ...valid, signature: signature.value });
	return revalidated.success
		? ok(revalidated.data)
		: err(bundle_rejected("manifest_invalid", revalidated.error.message));
};

/**
 * Build a bundle at `root` (AD-6). The build stages into `<root>.building`,
 * hands the staging backend to `fill`, derives the manifest content from the
 * staged backend, checks the bundle invariants (default data-key layout,
 * store claiming, observation ids), optionally signs the manifest (AD-9,
 * `signer`), writes `manifest.json`, and renames the
 * staging tree onto `root` — a failed build never leaves a half-written
 * bundle at `root`. Any failure after staging starts removes `.building` and
 * returns the ORIGINAL error; fs failures are `storage_error` with operation
 * `build_bundle.<step>`.
 *
 * `meta` must be JSON-safe and passes `meta_schema`; the parsed value is
 * what the manifest carries.
 *
 * @example
 * ```ts
 * const built = await build_bundle({
 *   root: "./out/bundle",
 *   meta_schema: z.object({ label: z.string() }),
 *   meta: { label: "nightly" },
 *   fill: (staging) =>
 *     copy(local_backend, staging, { stores: ["docs"], after: watermark, observations: true }),
 * })
 * if (built.ok) console.log(built.value.manifest.bundle_id)
 * ```
 */
export async function build_bundle<M, E>(
	opts: BuildBundleOpts<M, E>,
): Promise<Result<BuiltBundle<M>, CorpusError | E>> {
	const clock = opts.clock ?? system_clock;
	const bundle_id = opts.bundle_id === undefined ? ok(generate_bundle_id(clock())) : validate_bundle_id(opts.bundle_id);
	if (!bundle_id.ok) return err(bundle_id.error);

	const meta = parse_meta(opts.meta_schema, opts.meta);
	if (!meta.ok) return err(meta.error);

	const root_ok = await root_absent(opts.root);
	if (!root_ok.ok) return err(root_ok.error);

	const staging = `${opts.root}.building`;
	const staged = await stage(staging);
	if (!staged.ok) return err(staged.error);

	const fail = async (original: CorpusError | E): Promise<Result<BuiltBundle<M>, CorpusError | E>> => {
		const cleaned = await try_catch_async(
			() => rm(staging, { recursive: true, force: true }),
			storage_error("build_bundle.cleanup"),
		);
		// Inspected, never substituted: the caller's ORIGINAL error is the
		// contract. A cleanup failure is near-unreachable (rm force:true
		// swallows ENOENT) and harmless — the next build's step-3 rm clears
		// a stale staging dir.
		if (!cleaned.ok) {
			return err(original);
		}
		return err(original);
	};

	const { on_event, tracker } = with_error_tracking();
	const backend = create_file_backend({ base_path: staging, on_event });

	const fill_result = await try_catch_async(
		() => opts.fill(backend),
		(cause) => storage_error("build_bundle.fill")(cause),
	);
	const fill_outcome: Result<unknown, E | CorpusError> = fill_result.ok ? fill_result.value : err(fill_result.error);
	if (!fill_outcome.ok) return fail(fill_outcome.error);

	const content = await compute_manifest_content(backend, tracker);
	if (!content.ok) return fail(content.error);

	for (const store_id of Object.keys(content.value.stores)) {
		const section = await compute_store_section(backend, store_id, tracker);
		if (!section.ok) return fail(section.error);
		const invariants = check_snapshot_invariants(store_id, section.value.metas);
		if (!invariants.ok) return fail(invariants.error);
	}

	const observations = await compute_observations_section(backend, tracker);
	if (!observations.ok) return fail(observations.error);
	const ids = check_observation_ids(observations.value.rows);
	if (!ids.ok) return fail(ids.error);

	const manifest: RawBundleManifest = {
		format: BUNDLE_FORMAT,
		format_version: BUNDLE_FORMAT_VERSION,
		bundle_id: bundle_id.value,
		created_at: clock().toISOString(),
		stores: content.value.stores,
		observations: content.value.observations,
		meta: meta.value,
	};
	const valid = bundle_manifest_schema.safeParse(manifest);
	if (!valid.success) return fail(bundle_rejected("manifest_invalid", valid.error.message));

	const final_manifest = opts.signer ? await signed_manifest(valid.data, opts.signer) : ok(valid.data);
	if (!final_manifest.ok) return fail(final_manifest.error);

	const canonical = canonical_json(final_manifest.value);
	if (!canonical.ok) return fail(canonical.error);

	const written = await try_catch_async(
		() => writeFile(join(staging, MANIFEST_FILE), canonical.value, "utf8"),
		storage_error("build_bundle.write_manifest"),
	);
	if (!written.ok) return fail(written.error);

	const renamed = await try_catch_async(() => rename(staging, opts.root), storage_error("build_bundle.rename"));
	if (!renamed.ok) return fail(renamed.error);

	return ok({ root: opts.root, manifest: { ...final_manifest.value, meta: meta.value } });
}
