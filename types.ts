/**
 * @module Types
 * @description Type definitions for the corpus library.
 */

import type {
	SnapshotPointer,
	Observation,
	ObservationMeta,
	ObservationTypeDef,
	ObservationPutOpts,
	ObservationQueryOpts,
} from "./observations/types.js";
import type { ObservationRow } from "./observations/schema.js";

/**
 * Error types that can occur during Corpus operations.
 * @category Types
 * @group Error Types
 *
 * Uses discriminated unions for type-safe error handling via the `kind` field:
 * - `not_found` - Requested snapshot or data does not exist
 * - `already_exists` - Attempted to create a snapshot that already exists
 * - `storage_error` - Backend storage operation failed (includes cause and operation name)
 * - `decode_error` - Failed to decode data using the store's codec
 * - `encode_error` - Failed to encode data using the store's codec
 * - `hash_mismatch` - Content hash verification failed (data corruption)
 * - `invalid_config` - Configuration error during setup
 *
 * @example
 * ```ts
 * const result = await store.get('nonexistent')
 * if (!result.ok) {
 *   switch (result.error.kind) {
 *     case 'not_found':
 *       console.log(`Version ${result.error.version} not found`)
 *       break
 *     case 'storage_error':
 *       console.log(`Storage failed during ${result.error.operation}:`, result.error.cause)
 *       break
 *   }
 * }
 * ```
 */
/**
 * Exhaustive list of reasons a bundle can be rejected during verification
 * or apply. The single source for {@link BundleRejectReason}.
 */
export const BUNDLE_REJECT_REASONS = [
	"manifest_missing",
	"manifest_invalid",
	"unsupported_format",
	"meta_invalid",
	"undeclared_store",
	"missing_store",
	"store_mismatch",
	"data_key_invalid",
	"count_mismatch",
	"digest_mismatch",
	"blob_missing",
	"blob_hash_mismatch",
	"decode_failed",
	"observation_invalid",
	"observation_source_invalid",
	"observation_count_mismatch",
	"observation_digest_mismatch",
	"signature_missing",
	"signature_invalid",
] as const;

export type BundleRejectReason = (typeof BUNDLE_REJECT_REASONS)[number];

export type CorpusError =
	| { kind: "not_found"; store_id: string; version: string; message?: string }
	| { kind: "already_exists"; store_id: string; version: string }
	| { kind: "storage_error"; cause: Error; operation: string }
	| { kind: "decode_error"; cause: Error }
	| { kind: "encode_error"; cause: Error }
	| { kind: "hash_mismatch"; expected: string; actual: string }
	| { kind: "invalid_config"; message: string }
	| { kind: "validation_error"; cause: Error; message: string }
	| { kind: "observation_not_found"; id: string }
	| { kind: "transaction_aborted"; reason: "returned_err" | "threw" | "apply_batch_failed"; cause?: Error }
	| { kind: "partial_commit"; ops_completed: number; ops_failed: number; cause: Error }
	| { kind: "concurrent_modification"; store_id: string; version: string }
	| {
			kind: "bundle_rejected";
			reason: BundleRejectReason;
			message: string;
			store_id?: string;
			version?: string;
	  }
	| { kind: "bundle_not_found"; ref: string };

/**
 * A discriminated union representing either success or failure.
 * @category Types
 * @group Result Types
 */
export type Result<T, E = CorpusError> = { ok: true; value: T } | { ok: false; error: E };

/**
 * Creates a successful Result containing a value.
 *
 * @category Core
 * @group Result Helpers
 * @param value - The success value to wrap
 * @returns A Result with `ok: true` and the value
 *
 * @example
 * ```ts
 * function divide(a: number, b: number): Result<number, string> {
 *   if (b === 0) return err('Division by zero')
 *   return ok(a / b)
 * }
 *
 * const result = divide(10, 2)
 * if (result.ok) {
 *   console.log(result.value) // 5
 * }
 * ```
 */
export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });

/**
 * Creates a failed Result containing an error.
 *
 * @category Core
 * @group Result Helpers
 * @param error - The error to wrap
 * @returns A Result with `ok: false` and the error
 *
 * @example
 * ```ts
 * function parsePositive(s: string): Result<number, string> {
 *   const n = parseInt(s, 10)
 *   if (isNaN(n)) return err('Not a number')
 *   if (n <= 0) return err('Must be positive')
 *   return ok(n)
 * }
 * ```
 */
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export type CorpusEvent =
	| { type: "meta_get"; store_id: string; version: string; found: boolean }
	| { type: "meta_put"; store_id: string; version: string }
	| { type: "meta_delete"; store_id: string; version: string }
	| { type: "meta_list"; store_id: string; count: number }
	| { type: "data_get"; store_id: string; version: string; found: boolean }
	| { type: "data_put"; store_id: string; version: string; size_bytes: number; deduplicated: boolean }
	| { type: "data_delete"; store_id: string; version: string }
	| { type: "snapshot_put"; store_id: string; version: string; content_hash: string; deduplicated: boolean }
	| { type: "snapshot_get"; store_id: string; version: string; found: boolean }
	| { type: "error"; error: CorpusError };

export type EventHandler = (event: CorpusEvent) => void;

export type ContentType =
	| "application/json"
	| "text/plain"
	| "text/xml"
	| "image/png"
	| "image/jpeg"
	| "application/octet-stream"
	| (string & {});

export type ParentRef = {
	store_id: string;
	version: string;
	role?: string;
};

/**
 * Metadata about a stored snapshot (without the actual data).
 *
 * Key fields:
 * - `store_id` - Which store this snapshot belongs to
 * - `version` - Unique, time-sortable identifier for this snapshot
 * - `content_hash` - SHA-256 hash of the encoded data (enables deduplication)
 * - `data_key` - Key to retrieve the actual data from the backend
 * - `parents` - Links to parent snapshots for building data lineage graphs
 * - `tags` - Optional labels for filtering and organization
 *
 * @category Types
 * @group Snapshot Types
 * @example
 * ```ts
 * const result = await store.put(data, {
 *   parents: [{ store_id: 'source', version: 'abc123' }],
 *   tags: ['draft', 'reviewed']
 * })
 *
 * if (result.ok) {
 *   const meta = result.value
 *   console.log(`Stored ${meta.size_bytes} bytes as version ${meta.version}`)
 * }
 * ```
 */
export type SnapshotMeta = {
	store_id: string;
	version: string;
	parents: ParentRef[];
	created_at: Date;
	invoked_at?: Date;
	content_hash: string;
	content_type: ContentType;
	size_bytes: number;
	data_key: string;
	tags?: string[];
	/** Optional entity this snapshot is about (e.g. one page in a shared crawl store). Unkeyed snapshots omit it. */
	entity_key?: string;
};

export type Snapshot<T = unknown> = {
	meta: SnapshotMeta;
	data: T;
};

/**
 * Value types that can be chunked across a `ReadableStream`.
 *
 * Streaming reads/writes are only meaningful for byte- or text-shaped payloads;
 * structured `T` (e.g. `User`) cannot be streamed without a chunked decoder
 * (NDJSON, etc.) which is out of scope for the v1 streaming API.
 *
 * @category Types
 * @group Codec Types
 */
export type StreamableValue = string | Uint8Array;

/**
 * Lazy handle returned by `Store.get_handle` / `Store.get_latest_handle`.
 *
 * - `value()` decodes the stored bytes through the codec into the typed value.
 * - `bytes()` returns the literal stored bytes (post-encode, pre-decode — i.e.
 *   the actual R2 / file payload, including any wrapper layers like gzip).
 * - `stream()` yields decoded chunks and is only present at the type level when
 *   `T extends StreamableValue`. The runtime impl is also gated on the codec
 *   exposing `decode_stream`.
 *
 * @category Types
 * @group Snapshot Types
 */
export type SnapshotHandle<T> = {
	value: () => Promise<Result<T, CorpusError>>;
	bytes: () => Promise<Result<Uint8Array, CorpusError>>;
	stream: T extends StreamableValue ? () => Promise<Result<ReadableStream<T>, CorpusError>> : never;
};

/** @internal */
export type DataHandle = {
	stream: () => ReadableStream<Uint8Array>;
	bytes: () => Promise<Uint8Array>;
};

/** @internal */
export type MetadataClient = {
	get: (store_id: string, version: string) => Promise<Result<SnapshotMeta, CorpusError>>;
	put: (meta: SnapshotMeta) => Promise<Result<void, CorpusError>>;
	delete: (store_id: string, version: string) => Promise<Result<void, CorpusError>>;
	list: (store_id: string, opts?: ListOpts) => AsyncIterable<SnapshotMeta>;
	get_latest: (store_id: string, opts?: LatestOpts) => Promise<Result<SnapshotMeta, CorpusError>>;
	get_children: (parent_store_id: string, parent_version: string) => AsyncIterable<SnapshotMeta>;
	/**
	 * Find any version of the store with this content hash. Searches the WHOLE
	 * history, so it is for deduplication, not change detection (an old
	 * version matching does not mean the latest matches). To skip no-op
	 * writes use `store.put(data, { if_changed: true })`.
	 */
	find_by_hash: (store_id: string, content_hash: string) => Promise<SnapshotMeta | null>;
	/**
	 * Enumerate every distinct store id known to this backend. Optional —
	 * added for the `corpus` CLI's `stores` command and un-filtered `copy()`,
	 * which both need enumeration but must not force every custom backend to
	 * implement it. Built-in backends (memory, file, cloudflare, layered) all
	 * implement it; callers that need enumeration and find it absent should
	 * surface an actionable `invalid_config` error rather than silently
	 * treating the result as empty.
	 */
	list_stores?: () => AsyncIterable<string>;
};

/** @internal */
export type DataClient = {
	get: (data_key: string) => Promise<Result<DataHandle, CorpusError>>;
	put: (data_key: string, data: ReadableStream<Uint8Array> | Uint8Array) => Promise<Result<void, CorpusError>>;
	delete: (data_key: string) => Promise<Result<void, CorpusError>>;
	exists: (data_key: string) => Promise<boolean>;
};

export type ListOpts = {
	limit?: number;
	cursor?: string;
	before?: Date;
	after?: Date;
	tags?: string[];
	/** Exact match on `entity_key`. Unkeyed snapshots never match. */
	entity_key?: string;
};

/** Options for `get_latest`: scope the lookup to one entity's snapshots. */
export type LatestOpts = {
	entity_key?: string;
};

/**
 * Wire format for atomic batches submitted to `Backend.apply_batch`.
 *
 * Built by the transaction handle in `corpus.ts` from the buffered ops in a
 * `corpus.transaction()` body, then handed off to backends that support
 * native atomic application (D1's `db.batch()`, in-memory snapshot+rollback,
 * file staged-rename). Backends without `apply_batch` get a sequential
 * fallback in `corpus.transaction()` instead.
 *
 * @category Types
 * @group Transaction Types
 */
export type BatchOp =
	| { type: "meta_put"; meta: SnapshotMeta }
	| { type: "meta_delete"; store_id: string; version: string }
	| { type: "data_put"; data_key: string; bytes: Uint8Array }
	| { type: "observation_put"; row: ObservationRow }
	| { type: "observation_delete"; id: string };

/**
 * Interface that storage backends implement.
 *
 * A Backend provides two clients:
 * - `metadata` - For storing/retrieving snapshot metadata (versions, hashes, etc.)
 * - `data` - For storing/retrieving the actual binary content
 *
 * Built-in backends:
 * - `create_memory_backend()` - In-memory, ephemeral storage
 * - `create_file_backend()` - Local filesystem persistence
 * - `create_cloudflare_backend()` - Cloudflare D1 + R2
 * - `create_layered_backend()` - Combines multiple backends
 *
 * @category Types
 * @group Backend Types
 */
export type Backend = {
	metadata: MetadataClient;
	data: DataClient;
	observations?: ObservationsClient;
	on_event?: EventHandler;
	/**
	 * Apply ops atomically. If absent, `corpus.transaction()` falls back to
	 * sequential best-effort with compensating deletes. Backends with native
	 * batch support (D1's `db.batch`, in-memory snapshot+rollback, file
	 * staged-rename) implement this for real atomicity.
	 */
	apply_batch?: (ops: BatchOp[]) => Promise<Result<void, CorpusError>>;
};

/**
 * Serialization interface for encoding/decoding store data.
 *
 * A Codec converts between typed values and binary data:
 * - `encode` - Converts a value to bytes for storage
 * - `decode` - Converts bytes back to a typed value
 * - `content_type` - MIME type stored in metadata
 *
 * Built-in codecs:
 * - `json_codec(schema)` - JSON with Zod validation on decode
 * - `text_codec()` - Plain UTF-8 text
 * - `binary_codec()` - Raw binary pass-through
 *
 * @category Types
 * @group Codec Types
 * @example
 * ```ts
 * // Custom codec for MessagePack
 * const msgpack_codec = <T>(schema: ZodSchema<T>): Codec<T> => ({
 *   content_type: 'application/msgpack',
 *   encode: (value) => encode(value),
 *   decode: (bytes) => schema.parse(decode(bytes))
 * })
 * ```
 */
export type Codec<T> = {
	content_type: ContentType;
	encode: (value: T) => Promise<Uint8Array>;
	decode: (bytes: Uint8Array) => Promise<T>;
	/** Optional: chunked encode. If absent, callers can fall back to `encode` + a one-chunk stream. */
	encode_stream?: (value: T) => ReadableStream<Uint8Array>;
	/** Optional: chunked decode. Absence means the codec is non-streaming on read. */
	decode_stream?: (bytes: ReadableStream<Uint8Array>) => ReadableStream<T>;
};

/**
 * A codec layer that transforms bytes → bytes (gzip, encrypt, base64, …).
 * Used as the parameter type for `compose` layers — the head defines `T`,
 * subsequent layers are byte transformers.
 *
 * @category Types
 * @group Codec Types
 */
export type BytesCodec = Codec<Uint8Array>;

/**
 * Structural type for schema validators (Zod, Valibot, or custom).
 *
 * Any object with a `parse(data: unknown) => T` method satisfies this interface.
 * Used by `json_codec()` to validate data on decode without importing a specific library.
 *
 * @category Types
 * @group Codec Types
 * @example
 * ```ts
 * import { z } from 'zod'
 *
 * // Zod schemas satisfy Parser<T>
 * const UserSchema = z.object({ name: z.string() })
 * const codec = json_codec(UserSchema) // works!
 *
 * // Custom parsers work too
 * const myParser: Parser<number> = {
 *   parse: (data) => {
 *     if (typeof data !== 'number') throw new Error('Expected number')
 *     return data
 *   }
 * }
 * ```
 */
export type Parser<T> = { parse: (data: unknown) => T };

/**
 * Structured shape of a `safeParse` result as corpus consumes it — defined
 * structurally so zod 3 and zod 4 safeParse results are both assignable
 * (the full safeParse result types carry extra optional fields, which this
 * shape ignores).
 *
 * @category Types
 * @group Codec Types
 */
export type ParseResult<T> = { success: true; data: T } | { success: false; error: { message: string } };

/**
 * Structural type for schema validators that also validate via `safeParse` —
 * the public-API supertype for consumer-supplied schemas (`define_observation_type`,
 * the testing registry, `testing.arb`). Accepts zod 3 AND zod 4 schemas without
 * importing a zod generation into corpus's emitted `.d.ts` files.
 *
 * Library-owned schemas in corpus always use the zod `v4` subpath (same shape
 * under any installed zod), so passing either generation side by side works.
 *
 * @category Types
 * @group Codec Types
 *
 * @example
 * ```ts
 * import { z as z3 } from 'zod/v3'
 * import { z as z4 } from 'zod/v4'
 * import { define_observation_type } from '@f0rbit/corpus'
 *
 * // Both generations satisfy SchemaLike<T>
 * const from_v3 = define_observation_type('legacy', z3.object({ name: z3.string() }))
 * const from_v4 = define_observation_type('current', z4.object({ name: z4.string() }))
 * ```
 */
export type SchemaLike<T = unknown> = {
	parse: (data: unknown) => T;
	safeParse: (data: unknown) => ParseResult<T>;
};

/**
 * A typed store for managing versioned data snapshots.
 *
 * Stores provide the main API for reading and writing data:
 * - `put(data, opts?)` - Store a snapshot, returns metadata with version
 * - `get(version)` - Retrieve a specific snapshot by version
 * - `get_by_meta(meta)` - Retrieve a snapshot whose metadata the caller
 *   already holds (no metadata read — linear list-then-read loops)
 * - `get_latest()` - Get the most recent snapshot
 * - `get_meta(version)` - Get just the metadata (without data)
 * - `list(opts?)` - Iterate over snapshot metadata with filtering
 * - `delete(version)` - Remove a snapshot's metadata
 *
 * Stores automatically deduplicate: storing the same content twice creates
 * two metadata entries pointing to the same underlying data.
 *
 * @category Types
 * @group Store Types
 */
export type Store<T> = {
	readonly id: string;
	readonly codec: Codec<T>;
	put: (data: T, opts?: PutOpts) => Promise<Result<PutResult, CorpusError>>;
	get: (version: string) => Promise<Result<Snapshot<T>, CorpusError>>;
	get_latest: (opts?: LatestOpts) => Promise<Result<Snapshot<T>, CorpusError>>;
	get_handle: (version: string) => Promise<Result<{ meta: SnapshotMeta; handle: SnapshotHandle<T> }, CorpusError>>;
	get_latest_handle: (
		opts?: LatestOpts,
	) => Promise<Result<{ meta: SnapshotMeta; handle: SnapshotHandle<T> }, CorpusError>>;
	/**
	 * Read a snapshot whose `SnapshotMeta` the caller already holds (e.g. from
	 * a `list()` pass) without re-reading metadata — data is fetched directly
	 * by `meta.data_key`, so list-then-read loops stay linear. The supplied
	 * meta is trusted verbatim: a version deleted since the listing still
	 * resolves if its blob survives (content-addressed), and a missing blob
	 * surfaces as the backend's data error. A `meta.store_id` that doesn't
	 * match this store is a `validation_error`, never a cross-store read.
	 */
	get_by_meta: (meta: SnapshotMeta) => Promise<Result<Snapshot<T>, CorpusError>>;
	/** `get_by_meta` for the streaming surface — same contract, lazy handle. */
	get_handle_by_meta: (
		meta: SnapshotMeta,
	) => Promise<Result<{ meta: SnapshotMeta; handle: SnapshotHandle<T> }, CorpusError>>;
	get_meta: (version: string) => Promise<Result<SnapshotMeta, CorpusError>>;
	list: (opts?: ListOpts) => AsyncIterable<SnapshotMeta>;
	delete: (version: string) => Promise<Result<void, CorpusError>>;
	put_stream: T extends StreamableValue
		? (stream: ReadableStream<T>, opts?: PutOpts) => Promise<Result<PutResult, CorpusError>>
		: never;
};

export type PutOpts = {
	parents?: ParentRef[];
	invoked_at?: Date;
	tags?: string[];
	/**
	 * Skip the write when the content equals the store's LATEST snapshot.
	 *
	 * The new content hash is compared against the latest version only (not the
	 * whole history), so reverting B → A still writes a new version. When
	 * unchanged, nothing is written (no data or metadata put, and no
	 * `data_put` / `snapshot_put` events) and the existing latest meta is
	 * returned with `unchanged: true`. An empty store always writes.
	 *
	 * Inside `corpus.transaction`, the comparison uses the transaction-visible
	 * latest (in-tx puts and deletes included).
	 *
	 * @example
	 * ```ts
	 * const first = await store.put(config, { if_changed: true })
	 * const second = await store.put(config, { if_changed: true })
	 * if (second.ok && second.value.unchanged) {
	 *   // second.value.version === first.value.version
	 * }
	 * ```
	 */
	if_changed?: boolean;
	/**
	 * Entity this snapshot is about. Persisted on the snapshot meta; with
	 * `if_changed` the comparison is against that entity's latest snapshot.
	 */
	entity_key?: string;
};

/**
 * Result of a store `put`: the snapshot meta plus write-outcome flags.
 * - `deduplicated`: the data blob already existed (any version, any time), so no data was written.
 * - `unchanged`: `if_changed` was set and the content matched the latest snapshot; nothing was written
 *   and the meta is that of the existing latest version.
 */
export type PutResult = SnapshotMeta & { deduplicated: boolean; unchanged: boolean };

/**
 * Context passed to data_key_fn for generating custom storage paths.
 * @internal
 */
export type DataKeyContext = {
	store_id: string;
	version: string;
	content_hash: string;
	tags?: string[];
};

export type StoreDefinition<Id extends string, T> = {
	id: Id;
	codec: Codec<T>;
	description?: string;
	/** Custom function to generate data_key (storage path). If not provided, uses `store_id/content_hash`. */
	data_key_fn?: (ctx: DataKeyContext) => string;
};

export type DefineStoreOpts = {
	description?: string;
	/** Custom function to generate data_key (storage path). If not provided, uses `store_id/content_hash`. */
	data_key_fn?: (ctx: DataKeyContext) => string;
};

/**
 * Helper to define a type-safe store definition.
 *
 * The `id` becomes the key in `corpus.stores`, providing type-safe access
 * to the store after building the corpus.
 *
 * @category Core
 * @group Helpers
 * @param id - Unique identifier for the store (becomes the key in corpus.stores)
 * @param codec - Serialization codec for the store's data type
 * @param opts - Optional configuration (description, custom data_key_fn)
 * @returns A StoreDefinition to pass to `create_corpus().with_store()`
 *
 * @example
 * ```ts
 * import { z } from 'zod'
 *
 * const PostSchema = z.object({
 *   title: z.string(),
 *   body: z.string(),
 *   published: z.boolean()
 * })
 *
 * const posts = define_store('posts', json_codec(PostSchema), { description: 'Blog posts' })
 *
 * // With custom path generation based on tags
 * const hansard = define_store('hansard', text_codec(), {
 *   data_key_fn: (ctx) => {
 *     const date = ctx.tags?.find(t => t.startsWith('date:'))?.slice(5) ?? 'unknown'
 *     return `australia-house/raw/${date}/${ctx.version}`
 *   }
 * })
 *
 * const corpus = create_corpus()
 *   .with_backend(backend)
 *   .with_store(posts)
 *   .build()
 *
 * // Type-safe: corpus.stores.posts expects Post type
 * await corpus.stores.posts.put({ title: 'Hello', body: '...', published: true })
 * ```
 */
export function define_store<Id extends string, T>(
	id: Id,
	codec: Codec<T>,
	opts?: DefineStoreOpts | string,
): StoreDefinition<Id, T> {
	// Support old signature: define_store(id, codec, description)
	if (typeof opts === "string") {
		return { id, codec, description: opts };
	}
	return { id, codec, description: opts?.description, data_key_fn: opts?.data_key_fn };
}

/**
 * Builder state before a backend is configured. Has no `build` — call `with_backend()` first.
 * Every step returns a new, independent builder.
 * @internal
 */
export type CorpusBuilder<Stores extends Record<string, Store<any>> = {}> = {
	with_backend: (backend: Backend) => CorpusBuilderWithBackend<Stores>;
	with_store: <Id extends string, T>(
		definition: StoreDefinition<Id, T>,
	) => CorpusBuilder<Stores & Record<Id, Store<T>>>;
	with_observations: (types: ObservationTypeDef<unknown>[]) => CorpusBuilder<Stores>;
};

/**
 * Builder state once a backend is configured; adds `build`.
 * @internal
 */
export type CorpusBuilderWithBackend<Stores extends Record<string, Store<any>> = {}> = {
	with_backend: (backend: Backend) => CorpusBuilderWithBackend<Stores>;
	with_store: <Id extends string, T>(
		definition: StoreDefinition<Id, T>,
	) => CorpusBuilderWithBackend<Stores & Record<Id, Store<T>>>;
	with_observations: (types: ObservationTypeDef<unknown>[]) => CorpusBuilderWithBackend<Stores>;
	build: () => Corpus<Stores>;
};

/**
 * Result of a successful `corpus.transaction()`.
 *
 * `commits` lists every metadata snapshot written, in `tx.put` order.
 * `observations` lists every observation written, in `tx.observe` order.
 * `value` is whatever the body returned via `ok(...)`.
 *
 * @category Types
 * @group Transaction Types
 */
export type TransactionResult<R> = {
	value: R;
	commits: SnapshotMeta[];
	observations: Observation[];
};

/**
 * Buffered handle passed to a `corpus.transaction()` callback.
 *
 * Mutating methods (`put`, `delete`, `observe`, `observation_delete`) append
 * to an internal op buffer rather than touching the backend directly. `get`
 * checks the buffer first for read-your-writes, then falls through to the
 * live backend. Ops are submitted to the backend on body return — atomically
 * via `Backend.apply_batch` if available, otherwise sequentially with
 * compensating deletes.
 *
 * The handle is single-use: returning from the body locks it.
 *
 * @category Types
 * @group Transaction Types
 */
export type TransactionHandle = {
	put: <T>(store: Store<T>, data: T, opts?: PutOpts) => Promise<Result<PutResult, CorpusError>>;
	get: <T>(store: Store<T>, version: string) => Promise<Result<Snapshot<T>, CorpusError>>;
	get_latest: <T>(store: Store<T>, opts?: LatestOpts) => Promise<Result<Snapshot<T>, CorpusError>>;
	delete: <T>(store: Store<T>, version: string) => Promise<Result<void, CorpusError>>;
	observe: <T>(
		type: ObservationTypeDef<T>,
		opts: ObservationPutOpts<T>,
	) => Promise<Result<Observation<T>, CorpusError>>;
	observation_delete: (id: string) => Promise<Result<void, CorpusError>>;
};

export type Corpus<Stores extends Record<string, Store<any>> = Record<string, Store<any>>> = {
	stores: Stores;
	metadata: MetadataClient;
	data: DataClient;
	observations?: ObservationsClient;
	create_pointer: (
		store_id: string,
		version: string,
		path?: string,
		span?: { start: number; end: number },
	) => SnapshotPointer;
	resolve_pointer: <T>(pointer: SnapshotPointer) => Promise<Result<T, CorpusError>>;
	is_superseded: (pointer: SnapshotPointer) => Promise<boolean>;
	/**
	 * Run `body` as a single transaction. Mutations against `tx` are buffered
	 * and committed atomically (when the backend supports `apply_batch`) or
	 * sequentially with best-effort rollback.
	 *
	 * The body must return a `Result` — returning `err()` aborts the
	 * transaction. Throws are caught and wrapped as `transaction_aborted`.
	 * Nested calls to `corpus.transaction()` return `invalid_config`.
	 */
	transaction: <R>(
		body: (tx: TransactionHandle) => Promise<Result<R, CorpusError>>,
	) => Promise<Result<TransactionResult<R>, CorpusError>>;
};

/**
 * Client interface for managing observations.
 *
 * Observations are structured facts that point back to specific locations
 * in versioned content. The ObservationsClient provides CRUD operations
 * with type-safe validation via ObservationTypeDef schemas.
 *
 * Key operations:
 * - `put` - Create a new observation with validated content
 * - `get` - Retrieve a single observation by ID
 * - `query` / `query_meta` - Filter observations with various criteria
 * - `delete` / `delete_by_source` - Remove observations
 * - `is_stale` - Check if source content has been superseded
 *
 * @category Types
 * @group Observation Types
 *
 * @example
 * ```ts
 * // Define observation type
 * const entity_mention = define_observation_type('entity_mention', EntitySchema)
 *
 * // Create observation
 * const result = await observations.put(entity_mention, {
 *   source: { store_id: 'hansard', version: 'abc123', path: '$.speeches[0]' },
 *   content: { entity: 'Climate Change', entity_type: 'topic' },
 *   confidence: 0.95
 * })
 *
 * // Query observations
 * for await (const obs of observations.query({ type: 'entity_mention' })) {
 *   console.log(obs.content)
 * }
 * ```
 */
export type StrictQueryOpts<O extends ObservationQueryOpts> = O &
	([Exclude<keyof O, keyof ObservationQueryOpts>] extends [never]
		? unknown
		: { [K in Exclude<keyof O, keyof ObservationQueryOpts>]: never });

export type ObservationsClient = {
	put: <T>(type: ObservationTypeDef<T>, opts: ObservationPutOpts<T>) => Promise<Result<Observation<T>, CorpusError>>;
	get: (id: string) => Promise<Result<Observation, CorpusError>>;
	query: <O extends ObservationQueryOpts>(opts?: StrictQueryOpts<O>) => AsyncIterable<Observation>;
	query_meta: <O extends ObservationQueryOpts>(opts?: StrictQueryOpts<O>) => AsyncIterable<ObservationMeta>;
	delete: (id: string) => Promise<Result<void, CorpusError>>;
	delete_by_source: (source: SnapshotPointer) => Promise<Result<number, CorpusError>>;
	is_stale: (pointer: SnapshotPointer) => Promise<boolean>;
};

/**
 * Immutable manifest describing a deployable version of a package.
 *
 * A `VersionSetManifest` is a content-addressed tuple of references to the
 * artifacts that make up a release: the worker bundle, optional static
 * assets, a D1 migration plan, Durable Object migrations, an environment
 * manifest, an infra plan, and an optional grants reference.
 *
 * Used by the `devpad/pipelines` deployment orchestrator to express a
 * deploy candidate without committing it to any backend or tag-naming
 * scheme — promotion to an environment is a separate snapshot referencing
 * the same content with new tags.
 *
 * The runtime Zod schema lives in `version-set.ts` and is the source of
 * truth — this type mirrors its shape. See `version_set_store` for the
 * store factory that codecs + indexes manifests.
 *
 * @category Types
 * @group Version Set Types
 */
export type VersionSetManifest = {
	package: string;
	git_sha: string;
	created_at: string;
	builds: {
		worker: {
			artifact_ref: string;
			size_bytes: number;
			compatibility_date: string;
			/** Corpus ref of the directory-bundle manifest blob (directory-bundle workers). */
			bundle_manifest_ref?: string;
		};
		assets?: {
			artifact_ref?: string;
			/** Corpus ref of the asset manifest blob. */
			manifest_ref?: string;
			version_affinity: "pinned" | "none";
		};
	};
	migrations: {
		d1_plan_ref?: string;
		do_migrations: Array<{
			class_name: string;
			tag: string;
			kind: "new_sqlite_classes" | "new_classes" | "renamed_classes" | "deleted_classes" | "transferred_classes";
		}>;
	};
	env_manifest_ref: string;
	infra_plan_ref: string;
	grants_ref?: string;
	/**
	 * Optional content-addressed reference to a compiled pipeline template
	 * blob — `pipeline-templates/<content_hash>`. Consumers (devpad's
	 * pipeline orchestrator) resolve this through `pipeline_template_store`
	 * to rehydrate the typed template snapshot.
	 *
	 * Optional for forward/backward compatibility — manifests written
	 * before this field existed continue to resolve via the consumer's
	 * built-in default template.
	 */
	template_ref?: string;
};

/**
 * Pointer to a stored `VersionSetManifest` snapshot.
 *
 * `version` is the corpus snapshot version, `package` is the partition key
 * the store uses (matches `manifest.package`). Returned from
 * `version_sets.lineage()` for each ancestor walked through the snapshot's
 * `parents` chain.
 *
 * @category Types
 * @group Version Set Types
 */
export type VersionSetRef = {
	package: string;
	version: string;
	content_hash: string;
};
