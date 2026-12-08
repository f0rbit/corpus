/**
 * Test-support fixture for the bundle suites: writes a valid bundle
 * directory (snapshots + observations + canonical manifest) through the
 * real file backend, and exposes on-disk corruption helpers. Deliberately
 * does NOT import `build_bundle` — fixtures are written directly so the
 * open/apply suites never depend on the build path.
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { create_file_backend } from "../../backend/file.js";
import { create_corpus, create_store } from "../../corpus.js";
import { define_store, err, ok, type CorpusError, type Result } from "../../types.js";
import type { SnapshotPointer } from "../../observations/types.js";
import { define_observation_type } from "../../observations/types.js";
import { binary_codec } from "../../utils.js";
import { canonical_json } from "../../canonical-json.js";
import {
	BUNDLE_FORMAT,
	BUNDLE_FORMAT_VERSION,
	MANIFEST_FILE,
	compute_manifest_content,
} from "../../bundle/manifest.js";

export type FixtureSnapshot = {
	store_id: string;
	value: Uint8Array;
	tags?: string[];
};

export type FixtureObservation = {
	id: string;
	type: string;
	content: unknown;
	/** Index into the fixture's snapshots; the observation points at that snapshot's store+version. */
	source_index?: number;
	/** Dangling source: the observation annotates a snapshot that is NOT in the bundle. */
	source_store_id?: string;
	confidence?: number;
};

export type FixtureOpts = {
	snapshots: readonly FixtureSnapshot[];
	observations?: readonly FixtureObservation[];
	/** Written into the manifest's `meta` verbatim; open-time schemas validate it. */
	meta?: unknown;
};

export type FixtureSnapshotInfo = { store_id: string; version: string; content_hash: string; data_key: string };

export type FixtureObservationInfo = {
	id: string;
	type: string;
	source_store_id: string;
	source_version: string;
};

export type FixtureBundle = {
	snapshots: FixtureSnapshotInfo[];
	observations: FixtureObservationInfo[];
};

const FIXED_CREATED_AT = "2026-01-01T00:00:00.000Z";
const FIXTURE_BUNDLE_ID = "fixture-1";

const message_of = (error: CorpusError): string => ("message" in error && error.message) || JSON.stringify(error);

const resolve_source = (
	observation: FixtureObservation,
	snapshots: readonly FixtureSnapshotInfo[],
): Result<SnapshotPointer, CorpusError> => {
	if (observation.source_index !== undefined) {
		const snapshot = snapshots[observation.source_index];
		return snapshot
			? ok({ store_id: snapshot.store_id, version: snapshot.version })
			: err({ kind: "invalid_config", message: `source_index ${String(observation.source_index)} out of range` });
	}
	if (observation.source_store_id !== undefined) {
		return ok({ store_id: observation.source_store_id, version: "not-in-bundle" });
	}
	return err({ kind: "invalid_config", message: "fixture observation needs source_index or source_store_id" });
};

/**
 * Write a complete, valid bundle into `dir`: every snapshot through one
 * `corpus.transaction` (`tx.put` + `tx.observe`, caller-supplied
 * observation ids), then the canonical-JSON manifest with fixed
 * `bundle_id`/`created_at`. Returns the versions and content hashes the
 * corruption cases need to locate files.
 * @category Bundle
 * @group Test Support
 *
 * @example
 * ```ts
 * const dir = await make_tmp_dir("bundle-open")
 * const bundle = await write_fixture_bundle(dir, { snapshots: [{ store_id: "posts", value: utf8("hi") }] })
 * await flip_byte(data_path(dir, "posts", bundle.snapshots[0].content_hash), 0)
 * ```
 */
export const write_fixture_bundle = async (dir: string, opts: FixtureOpts): Promise<FixtureBundle> => {
	const backend = create_file_backend({ base_path: dir });
	const store_ids = [...new Set(opts.snapshots.map((snapshot) => snapshot.store_id))];
	let builder = create_corpus().with_backend(backend);
	for (const store_id of store_ids) builder = builder.with_store(define_store(store_id, binary_codec()));
	const corpus = builder.build();
	const seeded = await corpus.transaction(async (tx) => {
		const snapshots: FixtureSnapshotInfo[] = [];
		const observations: FixtureObservationInfo[] = [];
		for (const snapshot of opts.snapshots) {
			const store = create_store(backend, define_store(snapshot.store_id, binary_codec()));
			const put = await tx.put(store, snapshot.value, { ...(snapshot.tags && { tags: snapshot.tags }) });
			if (!put.ok) return err(put.error);
			snapshots.push({
				store_id: snapshot.store_id,
				version: put.value.version,
				content_hash: put.value.content_hash,
				data_key: put.value.data_key,
			});
		}
		for (const observation of opts.observations ?? []) {
			const source = resolve_source(observation, snapshots);
			if (!source.ok) return source;
			const put = await tx.observe(define_observation_type(observation.type, z.unknown()), {
				id: observation.id,
				content: observation.content,
				source: source.value,
				...(observation.confidence !== undefined && { confidence: observation.confidence }),
			});
			if (!put.ok) return err(put.error);
			observations.push({
				id: observation.id,
				type: observation.type,
				source_store_id: source.value.store_id,
				source_version: source.value.version,
			});
		}
		return ok({ snapshots, observations });
	});
	if (!seeded.ok) throw new Error(`write_fixture_bundle: seeding failed: ${message_of(seeded.error)}`);

	const content = await compute_manifest_content(backend);
	if (!content.ok) throw new Error(`write_fixture_bundle: manifest computation failed: ${message_of(content.error)}`);
	const manifest = {
		format: BUNDLE_FORMAT,
		format_version: BUNDLE_FORMAT_VERSION,
		bundle_id: FIXTURE_BUNDLE_ID,
		created_at: FIXED_CREATED_AT,
		stores: content.value.stores,
		observations: content.value.observations,
		meta: opts.meta ?? {},
	};
	const canonical = canonical_json(manifest);
	if (!canonical.ok)
		throw new Error(`write_fixture_bundle: canonical_json rejected the manifest: ${message_of(canonical.error)}`);
	await write_text(manifest_path(dir), canonical.value);
	return seeded.value.value;
};

/**
 * The bundle's manifest file path.
 * @category Bundle
 * @group Test Support
 */
export const manifest_path = (dir: string): string => join(dir, MANIFEST_FILE);

/**
 * A store's `_meta.json` path (the file backend's per-store metadata file).
 * @category Bundle
 * @group Test Support
 */
export const store_meta_path = (dir: string, store_id: string): string => join(dir, store_id, "_meta.json");

/**
 * A snapshot's data blob path under the default `${store_id}/${content_hash}`
 * data-key layout (the file backend maps `/` → `_` inside `_data/`).
 * @category Bundle
 * @group Test Support
 */
export const data_path = (dir: string, store_id: string, content_hash: string): string =>
	join(dir, "_data", `${store_id}_${content_hash}.bin`);

/**
 * The file backend's observation row file path.
 * @category Bundle
 * @group Test Support
 */
export const observations_path = (dir: string): string => join(dir, "_observations.json");

/**
 * Write text through write-temp-then-rename so the file backend's per-instance
 * `_meta.json` cache (validated by mtime+size+ino) always sees a fresh stamp.
 * @category Bundle
 * @group Test Support
 */
export const write_text = async (path: string, text: string): Promise<void> => {
	await write_bytes(path, new TextEncoder().encode(text));
};

const write_bytes = async (path: string, bytes: Uint8Array): Promise<void> => {
	const tmp = `${path}.edit-tmp`;
	await writeFile(tmp, bytes);
	await rename(tmp, path);
};

/**
 * Parse the JSON document at `path`, apply `fn`, and write the result back
 * atomically (rename). `fn` receives the raw parsed value (`unknown`) and
 * narrows it itself.
 * @category Bundle
 * @group Test Support
 */
export const edit_json = async (path: string, fn: (doc: unknown) => unknown): Promise<void> => {
	const doc: unknown = JSON.parse(await readFile(path, "utf8"));
	await write_text(path, JSON.stringify(fn(doc)));
};

/**
 * Flip one byte of a binary file in place — corrupts stored bytes without
 * touching any metadata, so re-hashing must fail.
 * @category Bundle
 * @group Test Support
 */
export const flip_byte = async (path: string, offset: number): Promise<void> => {
	const bytes = await readFile(path);
	bytes[offset] = (bytes[offset] ?? 0) ^ 0xff;
	await write_bytes(path, bytes);
};
