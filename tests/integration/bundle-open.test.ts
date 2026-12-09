/**
 * `open_bundle` verification: a clean fixture verifies, and a table-driven
 * corruption matrix asserts the exact `bundle_rejected` reason (plus
 * store_id/version where applicable) for every reject reason except the two
 * phase-4 signature reasons. Each case builds a fresh fixture bundle and
 * corrupts it on disk through node:fs.
 */

import { chmod, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { open_bundle } from "../../bundle/open.js";
import type { BundleRejectReason } from "../../types.js";
import type { BundleStoreSpec } from "../../bundle/types.js";
import { create_file_backend } from "../../backend/file.js";
import { create_store } from "../../corpus.js";
import { define_store } from "../../types.js";
import { binary_codec } from "../../utils.js";
import { define_observation_type, type ObservationTypeDef } from "../../observations/types.js";
import {
	data_path,
	edit_json,
	flip_byte,
	manifest_path,
	observations_path,
	store_meta_path,
	write_fixture_bundle,
	type FixtureBundle,
	type FixtureOpts,
	type FixtureSnapshotInfo,
} from "../support/bundle-fixture.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const bytes_of = (text: string): Uint8Array => new TextEncoder().encode(text);

type FixtureMeta = { project: string };
const META_SCHEMA = z.object({ project: z.string() });
const NOTE_TYPE = define_observation_type("note", z.object({ text: z.string() }));

const POSTS_SPEC: BundleStoreSpec = {
	id: "posts",
	codec: {
		content_type: "application/octet-stream",
		decode: async (bytes) => z.object({ title: z.string() }).parse(JSON.parse(new TextDecoder().decode(bytes))),
	},
};
const IMAGES_SPEC: BundleStoreSpec = {
	id: "images",
	codec: { content_type: "application/octet-stream", decode: async (bytes) => bytes },
};

const DEFAULT_FIXTURE: FixtureOpts = {
	meta: { project: "fixture" },
	snapshots: [
		{ store_id: "posts", value: bytes_of(JSON.stringify({ title: "post-1" })) },
		{ store_id: "posts", value: bytes_of(JSON.stringify({ title: "post-2" })) },
		{ store_id: "images", value: new Uint8Array([1, 2, 3, 4]) },
	],
	observations: [{ id: "obs_o1", type: "note", content: { text: "hi" }, source_index: 0 }],
};

type StoredMeta = { store_id: string; version: string; data_key: string; tags?: string[]; created_at?: string };
type StoredMetaDoc = Array<[string, StoredMeta]>;
type StoredObsRow = { id: string; type: string; source_store_id: string; content: string; confidence: number | null };
type ManifestDoc = {
	format_version: number;
	stores: Record<string, { snapshot_count: number; digest: string }>;
	observations: { count: number; digest: string; source_stores: string[] };
	meta: unknown;
};

const snapshots_of = (bundle: FixtureBundle, store_id: string): FixtureSnapshotInfo[] =>
	bundle.snapshots.filter((snapshot) => snapshot.store_id === store_id);

const posts_first = (bundle: FixtureBundle): FixtureSnapshotInfo => {
	const found = snapshots_of(bundle, "posts")[0];
	if (!found) throw new Error("fixture has no posts snapshot");
	return found;
};

/** The posts version verification reads FIRST: metas are sorted by version. */
const posts_sorted_first_version = (bundle: FixtureBundle): string => {
	const versions = snapshots_of(bundle, "posts").map((snapshot) => snapshot.version);
	const sorted = versions.toSorted();
	const found = sorted[0];
	if (!found) throw new Error("fixture has no posts snapshot");
	return found;
};

const images_snapshot = (bundle: FixtureBundle): FixtureSnapshotInfo => {
	const found = snapshots_of(bundle, "images")[0];
	if (!found) throw new Error("fixture has no images snapshot");
	return found;
};

/** Add a snapshot to a store the manifest does not declare, via a second file backend. */
const add_extra_store = async (dir: string, store_id: string): Promise<void> => {
	const backend = create_file_backend({ base_path: dir });
	const store = create_store(backend, define_store(store_id, binary_codec()));
	await store.put(bytes_of("extra"));
};

type RejectOpts = {
	stores?: readonly BundleStoreSpec[];
	observation_types?: readonly ObservationTypeDef<unknown>[];
	concurrency?: number;
};

const expect_rejected = async (
	dir: string,
	reason: BundleRejectReason,
	opts: RejectOpts,
	at?: { store_id?: string; version?: string },
): Promise<void> => {
	const result = await open_bundle(dir, {
		meta_schema: META_SCHEMA,
		...(opts.stores && { stores: opts.stores }),
		...(opts.observation_types && { observation_types: opts.observation_types }),
		...(opts.concurrency && { concurrency: opts.concurrency }),
	});
	expect(result.ok).toBe(false);
	if (result.ok) throw new Error(`expected ${reason}, bundle verified`);
	if (result.error.kind !== "bundle_rejected") throw new Error(`expected bundle_rejected, got ${result.error.kind}`);
	expect(result.error.reason).toBe(reason);
	if (at?.store_id) expect(result.error.store_id).toBe(at.store_id);
	if (at?.version) expect(result.error.version).toBe(at.version);
};

/**
 * Bundled-content corruption (corrupt `_observations.json`, a row the
 * observations client cannot decode, a corrupt store `_meta.json`) is
 * classified by `open_bundle` into a `bundle_rejected` reason so `drain`
 * acks the bundle; only genuine filesystem errors (errno-style codes)
 * surface as `storage_error` and stay transient.
 */
const expect_storage_error = async (dir: string, opts: RejectOpts & { operation?: string } = {}): Promise<void> => {
	const result = await open_bundle(dir, {
		meta_schema: META_SCHEMA,
		...(opts.stores && { stores: opts.stores }),
		...(opts.observation_types && { observation_types: opts.observation_types }),
	});
	expect(result.ok).toBe(false);
	if (result.ok) throw new Error("expected storage_error, bundle verified");
	expect(result.error.kind).toBe("storage_error");
	if (result.error.kind === "storage_error" && opts.operation) {
		expect(result.error.operation).toBe(opts.operation);
	}
};

const open_ok = async (dir: string, opts: RejectOpts = {}) => {
	const result = await open_bundle(dir, {
		meta_schema: META_SCHEMA,
		...(opts.stores && { stores: opts.stores }),
		...(opts.observation_types && { observation_types: opts.observation_types }),
	});
	if (!result.ok) throw new Error(`expected verification, got ${result.error.kind}`);
	return result.value;
};

/** Recursively snapshot every file's relative path + bytes for the no-write test. */
const snapshot_tree = async (dir: string): Promise<Array<{ path: string; bytes: Uint8Array }>> => {
	const files: Array<{ path: string; bytes: Uint8Array }> = [];
	const walk = async (prefix: string): Promise<void> => {
		const entries = await readdir(join(dir, prefix), { withFileTypes: true });
		for (const entry of entries.toSorted((a, b) => a.name.localeCompare(b.name))) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) await walk(rel);
			else files.push({ path: rel, bytes: await readFile(join(dir, rel)) });
		}
	};
	await walk("");
	return files;
};

describe("open_bundle", () => {
	test("a clean fixture verifies and manifest.meta is typed M", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			const bundle = await open_ok(dir);
			const meta: FixtureMeta = bundle.manifest.meta;
			expect(meta.project).toBe("fixture");
			expect(bundle.root).toBe(dir);
			expect(bundle.manifest.bundle_id).toBe("fixture-1");
			expect(bundle.manifest.stores.posts!.snapshot_count).toBe(2);
			expect(bundle.manifest.observations.count).toBe(1);
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test("a clean fixture verifies with specs and observation types", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			const bundle = await open_ok(dir, { stores: [POSTS_SPEC, IMAGES_SPEC], observation_types: [NOTE_TYPE] });
			expect(bundle.manifest.stores.images!.snapshot_count).toBe(1);
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test("a dangling observation source (snapshot not in the bundle) still verifies", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, {
				...DEFAULT_FIXTURE,
				observations: [{ id: "obs_o2", type: "note", content: { text: "hi" }, source_store_id: "external" }],
			});
			await open_ok(dir);
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test("corrupt _observations.json with a zero-count manifest is a rejection, not inert", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, { ...DEFAULT_FIXTURE, observations: [] });
			await writeFile(observations_path(dir), "{junk");
			await expect_rejected(dir, "observation_digest_mismatch", {});
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test("opening never modifies the bundle directory", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			const bundle = await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			await flip_byte(data_path(dir, "posts", posts_first(bundle).content_hash), 0);
			const before = await snapshot_tree(dir);
			await expect_rejected(dir, "blob_hash_mismatch", {});
			const after = await snapshot_tree(dir);
			expect(after).toEqual(before);
		} finally {
			await remove_tmp_dir(dir);
		}
	});
});

type MatrixReason = Exclude<BundleRejectReason, "signature_missing" | "signature_invalid">;

type Variant = {
	name: string;
	fixture?: FixtureOpts;
	corrupt?: (dir: string, bundle: FixtureBundle) => Promise<void>;
	stores?: readonly BundleStoreSpec[];
	observation_types?: readonly ObservationTypeDef<unknown>[];
	concurrency?: number;
	at_store?: string;
	at_version?: (bundle: FixtureBundle) => string;
};

/** Rewrite one snapshot's `_meta.json` record (the doc is keyed by version). */
const edit_snapshot_meta = (
	store_id: string,
	pick: (bundle: FixtureBundle) => FixtureSnapshotInfo,
	fn: (meta: StoredMeta) => void,
) => {
	return async (dir: string, bundle: FixtureBundle): Promise<void> => {
		await edit_json(store_meta_path(dir, store_id), (raw) => {
			const entries = raw as StoredMetaDoc;
			const target = entries.find(([, meta]) => meta.version === pick(bundle).version) ?? entries[0];
			if (target) fn(target[1]);
			return entries;
		});
	};
};

/** Rewrite one observation row. */
const edit_observation_row = (fn: (row: StoredObsRow) => void) => {
	return async (dir: string): Promise<void> => {
		await edit_json(observations_path(dir), (raw) => {
			const rows = raw as StoredObsRow[];
			fn(rows[0]!);
			return rows;
		});
	};
};

/** Rewrite the manifest document. */
const edit_manifest = (fn: (doc: ManifestDoc) => unknown) => {
	return async (dir: string): Promise<void> => {
		await edit_json(manifest_path(dir), (raw) => fn(raw as ManifestDoc));
	};
};

const CASES: Record<MatrixReason, Variant[]> = {
	manifest_missing: [
		{
			name: "manifest.json deleted",
			corrupt: async (dir) => {
				await unlink(manifest_path(dir));
			},
		},
	],
	manifest_invalid: [
		{
			name: "not JSON",
			corrupt: async (dir) => {
				await writeFile(manifest_path(dir), "{not json");
			},
		},
		{
			name: "extra top-level key (strict schema)",
			corrupt: edit_manifest((doc) => ({ ...doc, extra: true })),
		},
	],
	unsupported_format: [
		{
			name: "format_version 2",
			corrupt: edit_manifest((doc) => {
				doc.format_version = 2;
				return doc;
			}),
		},
	],
	meta_invalid: [
		{
			name: "meta fails the caller's schema",
			corrupt: edit_manifest((doc) => ({ ...doc, meta: { project: 42 } })),
		},
	],
	undeclared_store: [
		{
			name: "extra store dir with a snapshot",
			corrupt: (dir) => add_extra_store(dir, "extra"),
			at_store: "extra",
		},
		{
			name: "allowlist missing a manifest store",
			stores: [POSTS_SPEC],
			at_store: "images",
		},
		{
			name: "observation source store not in the allowlist",
			fixture: {
				...DEFAULT_FIXTURE,
				observations: [{ id: "obs_o3", type: "note", content: { text: "hi" }, source_store_id: "external" }],
			},
			stores: [POSTS_SPEC, IMAGES_SPEC],
			at_store: "external",
		},
	],
	missing_store: [
		{
			name: "manifest lists a ghost store",
			corrupt: edit_manifest((doc) => ({
				...doc,
				stores: { ...doc.stores, ghost: { snapshot_count: 0, digest: doc.stores.posts!.digest } },
			})),
			at_store: "ghost",
		},
	],
	store_mismatch: [
		{
			name: "meta claims another store",
			corrupt: edit_snapshot_meta("posts", posts_first, (meta) => {
				meta.store_id = "other";
			}),
			at_store: "posts",
			at_version: (bundle) => posts_first(bundle).version,
		},
	],
	data_key_invalid: [
		{
			name: "meta carries a custom data key",
			corrupt: edit_snapshot_meta("posts", posts_first, (meta) => {
				meta.data_key = "posts/custom";
			}),
			at_store: "posts",
			at_version: (bundle) => posts_first(bundle).version,
		},
	],
	count_mismatch: [
		{
			name: "manifest count +1",
			corrupt: edit_manifest((doc) => {
				doc.stores.posts!.snapshot_count += 1;
				return doc;
			}),
			at_store: "posts",
		},
	],
	digest_mismatch: [
		{
			name: "edited tag in _meta.json",
			corrupt: edit_snapshot_meta("posts", posts_first, (meta) => {
				meta.tags = ["edited"];
			}),
			at_store: "posts",
		},
		{
			name: "unparsable created_at in _meta.json",
			corrupt: edit_snapshot_meta("posts", posts_first, (meta) => {
				meta.created_at = "not-a-date";
			}),
			at_store: "posts",
		},
	],
	blob_missing: [
		{
			name: "data blob deleted",
			corrupt: async (dir, bundle) => {
				const images = images_snapshot(bundle);
				await unlink(data_path(dir, "images", images.content_hash));
			},
			concurrency: 1,
			at_store: "images",
			at_version: (bundle) => images_snapshot(bundle).version,
		},
		{
			name: "data blob replaced by a directory",
			corrupt: async (dir, bundle) => {
				const path = data_path(dir, "images", images_snapshot(bundle).content_hash);
				await rm(path);
				await mkdir(path);
			},
			concurrency: 1,
			at_store: "images",
			at_version: (bundle) => images_snapshot(bundle).version,
		},
	],
	blob_hash_mismatch: [
		{
			name: "flipped byte in a data blob",
			corrupt: (dir, bundle) => flip_byte(data_path(dir, "posts", posts_first(bundle).content_hash), 0),
			at_store: "posts",
			at_version: (bundle) => posts_first(bundle).version,
		},
	],
	decode_failed: [
		{
			name: "spec content_type mismatch",
			stores: [{ id: "posts", codec: { content_type: "application/json", decode: async () => null } }, IMAGES_SPEC],
			concurrency: 1,
			at_store: "posts",
			at_version: posts_sorted_first_version,
		},
		{
			name: "spec schema rejects the content",
			stores: [
				{
					id: "posts",
					codec: {
						content_type: "application/octet-stream",
						decode: async (bytes) => z.object({ title: z.number() }).parse(JSON.parse(new TextDecoder().decode(bytes))),
					},
				},
				IMAGES_SPEC,
			],
			concurrency: 1,
			at_store: "posts",
			at_version: posts_sorted_first_version,
		},
	],
	observation_invalid: [
		{
			name: "unparsable row created_at",
			corrupt: edit_observation_row((row) => {
				Object.assign(row, { created_at: "garbage" });
			}),
		},
		{
			name: "raw row id not matching observation_id_schema",
			corrupt: edit_observation_row((row) => {
				row.id = "bad id";
			}),
			observation_types: [NOTE_TYPE],
			at_store: "posts",
		},
		{
			name: "type not listed in the allowlist",
			corrupt: edit_observation_row((row) => {
				row.type = "unlisted";
			}),
			observation_types: [NOTE_TYPE],
			at_store: "posts",
		},
		{
			name: "content fails the type schema",
			corrupt: edit_observation_row((row) => {
				row.content = JSON.stringify({ nope: true });
			}),
			observation_types: [NOTE_TYPE],
			at_store: "posts",
		},
	],
	observation_source_invalid: [
		{
			name: "source store dropped from source_stores",
			corrupt: edit_manifest((doc) => {
				doc.observations.source_stores = [];
				return doc;
			}),
			at_store: "posts",
		},
	],
	observation_count_mismatch: [
		{
			name: "manifest observation count +1",
			corrupt: edit_manifest((doc) => {
				doc.observations.count += 1;
				return doc;
			}),
		},
	],
	observation_digest_mismatch: [
		{
			name: "edited row confidence",
			corrupt: edit_observation_row((row) => {
				row.confidence = 0.9;
			}),
		},
		{
			name: "row id key lost (section cannot be canonicalised)",
			corrupt: edit_observation_row((row) => {
				Reflect.deleteProperty(row, "id");
			}),
		},
	],
};

describe("bundle corruption matrix", () => {
	test("covers every reject reason except the signature pair", () => {
		for (const [reason, variants] of Object.entries(CASES)) {
			expect(variants.length, `no corruption case for ${reason}`).toBeGreaterThan(0);
		}
	});

	for (const [reason, variants] of Object.entries(CASES) as [MatrixReason, Variant[]][]) {
		for (const variant of variants) {
			test(`${reason}: ${variant.name}`, async () => {
				const dir = await make_tmp_dir("bundle-open");
				try {
					const bundle = await write_fixture_bundle(dir, variant.fixture ?? DEFAULT_FIXTURE);
					await variant.corrupt?.(dir, bundle);
					const at =
						variant.at_store || variant.at_version
							? {
									...(variant.at_store && { store_id: variant.at_store }),
									...(variant.at_version && { version: variant.at_version(bundle) }),
								}
							: undefined;
					await expect_rejected(
						dir,
						reason,
						{
							...(variant.stores && { stores: variant.stores }),
							...(variant.observation_types && { observation_types: variant.observation_types }),
							...(variant.concurrency && { concurrency: variant.concurrency }),
						},
						at,
					);
				} finally {
					await remove_tmp_dir(dir);
				}
			});
		}
	}

	// Bundled-content corruption classifies as `bundle_rejected` (queue
	// advances); only genuine filesystem errors stay transient `storage_error`.
	test("a row whose content is not valid JSON is observation_invalid", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			await edit_observation_row((row) => {
				row.content = "{not json";
			})(dir);
			await expect_rejected(dir, "observation_invalid", {});
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test("corrupt _observations.json is observation_digest_mismatch, not a count mismatch", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			await writeFile(observations_path(dir), "{corrupt");
			await expect_rejected(dir, "observation_digest_mismatch", {});
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test("malformed store _meta.json is digest_mismatch for that store", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			await writeFile(store_meta_path(dir, "posts"), "{corrupt");
			await expect_rejected(dir, "digest_mismatch", {}, { store_id: "posts" });
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	// Root bypasses file permissions, so chmod 000 would not make the file
	// unreadable — skip there; on any normal user these exercise the
	// errno-code path staying transient.
	test.skipIf(process.getuid?.() === 0)("unreadable _meta.json (chmod 000) is a transient storage_error", async () => {
		const dir = await make_tmp_dir("bundle-open");
		try {
			await write_fixture_bundle(dir, DEFAULT_FIXTURE);
			await chmod(store_meta_path(dir, "posts"), 0o000);
			await expect_storage_error(dir, { operation: "metadata.list_stores" });
		} finally {
			await remove_tmp_dir(dir);
		}
	});

	test.skipIf(process.getuid?.() === 0)(
		"unreadable _observations.json (chmod 000) is a transient storage_error",
		async () => {
			const dir = await make_tmp_dir("bundle-open");
			try {
				await write_fixture_bundle(dir, DEFAULT_FIXTURE);
				await chmod(observations_path(dir), 0o000);
				await expect_storage_error(dir, { operation: "observations.query_rows" });
			} finally {
				await remove_tmp_dir(dir);
			}
		},
	);
});
