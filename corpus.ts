/**
 * @module Core
 * @description Core corpus and store creation functions.
 */

import type {
	Backend,
	BatchOp,
	Corpus,
	CorpusBuilder,
	CorpusBuilderWithBackend,
	StoreDefinition,
	Store,
	Snapshot,
	SnapshotMeta,
	SnapshotHandle,
	Result,
	CorpusError,
	DataKeyContext,
	DataHandle,
	LatestOpts,
	PutOpts,
	PutResult,
	TransactionHandle,
	TransactionResult,
} from "./types.js";
import type { ObservationTypeDef, ObservationPutOpts, Observation, SnapshotPointer } from "./observations/types.js";
import { ok, err } from "./types.js";
import { try_catch, try_catch_async, pipe } from "./result.js";
import { storage_error } from "./backend/errors.js";
import { as_error, compute_hash, concat_bytes, generate_version, stream_to_bytes } from "./utils.js";
import { create_pointer, resolve_path, apply_span } from "./observations/utils.js";
import { resolve_observation_id } from "./observations/id.js";
import { create_observation_row } from "./observations/storage.js";

// Internal construction shapes for the public conditional types. `stream` /
// `put_stream` are `T extends StreamableValue ? fn : never` on the public
// side, which can never resolve inside generic `create_store<T>` — so we build
// against these and cast once at the boundary, gated on the same runtime
// condition (codec stream support) the conditional encodes.
type SnapshotHandleImpl<T> = Omit<SnapshotHandle<T>, "stream"> & {
	stream?: () => Promise<Result<ReadableStream<T>, CorpusError>>;
};

type StoreImpl<T> = Omit<Store<T>, "put_stream"> & {
	put_stream: (stream: ReadableStream<T>, opts?: PutOpts) => Promise<Result<PutResult, CorpusError>>;
};

function to_error(cause: unknown): Error {
	return cause instanceof Error ? cause : new Error(String(cause));
}

function encode_error(cause: unknown): CorpusError {
	return { kind: "encode_error", cause: to_error(cause) };
}

function decode_error(cause: unknown): CorpusError {
	return { kind: "decode_error", cause: to_error(cause) };
}

function entity_opts(entity_key: string | undefined): LatestOpts | undefined {
	return entity_key === undefined ? undefined : { entity_key };
}

/**
 * Creates a typed Store instance bound to a Backend.
 * @category Core
 * @group Builders
 *
 * Each store manages versioned snapshots of data with automatic deduplication:
 * when the same content is stored twice, only one copy of the data is kept
 * (identified by content hash), though separate metadata entries are created.
 *
 * Stores are typically created via `create_corpus().with_store()` rather than
 * directly, which provides type-safe access through `corpus.stores.<id>`.
 *
 * @param backend - The storage backend for persistence
 * @param definition - Store configuration including id and codec
 * @returns A Store instance for the specified type
 *
 * @example
 * ```ts
 * const backend = create_memory_backend()
 * const users = define_store('users', json_codec(UserSchema))
 * const store = create_store(backend, users)
 *
 * // Store a snapshot
 * const result = await store.put({ name: 'Alice', email: 'alice@example.com' })
 * if (result.ok) {
 *   console.log('Stored version:', result.value.version)
 * }
 *
 * // Storing identical content reuses the same data_key (deduplication)
 * const result2 = await store.put({ name: 'Alice', email: 'alice@example.com' })
 * // result.value.data_key === result2.value.data_key (same content hash)
 * ```
 */
export function create_store<T>(backend: Backend, definition: StoreDefinition<string, T>): Store<T> {
	const { id, codec, data_key_fn } = definition;

	function emit(event: Parameters<NonNullable<Backend["on_event"]>>[0]) {
		backend.on_event?.(event);
	}

	function make_data_key(ctx: DataKeyContext): string {
		if (data_key_fn) {
			return data_key_fn(ctx);
		}
		return `${ctx.store_id}/${ctx.content_hash}`;
	}

	async function do_put(bytes: Uint8Array, opts?: PutOpts): Promise<Result<PutResult, CorpusError>> {
		const version = generate_version();
		const content_hash = await compute_hash(bytes);
		const key_ctx: DataKeyContext = { store_id: id, version, content_hash, tags: opts?.tags };

		if (opts?.if_changed) {
			const latest = await backend.metadata.get_latest(id, entity_opts(opts.entity_key));
			if (latest.ok && latest.value.content_hash === content_hash) {
				return ok({ ...latest.value, deduplicated: true, unchanged: true });
			}
			if (!latest.ok && latest.error.kind !== "not_found") {
				emit({ type: "error", error: latest.error });
				return latest;
			}
		}

		// deduplication: reuse existing data_key if content already exists
		const existing = await backend.metadata.find_by_hash(id, content_hash);
		const deduplicated = existing !== null;
		const data_key = deduplicated ? existing.data_key : make_data_key(key_ctx);

		if (!deduplicated) {
			const data_result = await backend.data.put(data_key, bytes);
			if (!data_result.ok) {
				emit({ type: "error", error: data_result.error });
				return data_result;
			}
		} else {
			// Dedup self-heal (plan AD-9/AD-10): gc() deletes a blob after a
			// metadata rescan, so a dedup hit can land on a key whose blob is
			// already gone (or is about to be deleted under the AD-9 race).
			// Without this check the dangling version is permanent — every
			// later put of the same content dedups onto the missing key. The
			// NEXT put of that content repairs it here by re-uploading the
			// in-hand bytes under the same key. This must NOT be removed as
			// redundant: it is the only repair path for the gc race. `exists`
			// resolving false on a probe failure is acceptable — re-uploading
			// content-addressed bytes is harmless and idempotent.
			const blob_exists = await backend.data.exists(data_key);
			if (!blob_exists) {
				const heal_result = await backend.data.put(data_key, bytes);
				if (!heal_result.ok) {
					emit({ type: "error", error: heal_result.error });
					return heal_result;
				}
			}
		}

		emit({ type: "data_put", store_id: id, version, size_bytes: bytes.length, deduplicated });

		const meta: SnapshotMeta = {
			store_id: id,
			version,
			parents: opts?.parents ?? [],
			created_at: new Date(),
			invoked_at: opts?.invoked_at,
			content_hash,
			content_type: codec.content_type,
			size_bytes: bytes.length,
			data_key,
			tags: opts?.tags,
			...(opts?.entity_key === undefined ? {} : { entity_key: opts.entity_key }),
		};

		const meta_result = await backend.metadata.put(meta);
		if (!meta_result.ok) {
			emit({ type: "error", error: meta_result.error });
			return meta_result;
		}

		emit({ type: "snapshot_put", store_id: id, version, content_hash, deduplicated });
		return ok({ ...meta, deduplicated, unchanged: false });
	}

	function build_handle(data_handle: DataHandle): SnapshotHandle<T> {
		const read_bytes = async (): Promise<Result<Uint8Array, CorpusError>> => {
			const bytes = await try_catch_async(() => data_handle.bytes(), storage_error("data.bytes"));
			if (!bytes.ok) emit({ type: "error", error: bytes.error });
			return bytes;
		};
		const handle: SnapshotHandleImpl<T> = {
			async value(): Promise<Result<T, CorpusError>> {
				const bytes = await read_bytes();
				if (!bytes.ok) return bytes;
				const decoded = await try_catch_async(() => codec.decode(bytes.value), decode_error);
				if (!decoded.ok) emit({ type: "error", error: decoded.error });
				return decoded;
			},
			bytes: read_bytes,
		};

		if (codec.decode_stream) {
			const decode_stream = codec.decode_stream;
			handle.stream = async (): Promise<Result<ReadableStream<T>, CorpusError>> => {
				const stream = try_catch(() => decode_stream(data_handle.stream()), decode_error);
				if (!stream.ok) emit({ type: "error", error: stream.error });
				return stream;
			};
		}

		// invariant: `stream` is set iff the codec streams — the runtime mirror of
		// SnapshotHandle's `T extends StreamableValue` conditional
		return handle as SnapshotHandle<T>;
	}

	async function get_handle_impl(
		version: string,
	): Promise<Result<{ meta: SnapshotMeta; handle: SnapshotHandle<T> }, CorpusError>> {
		const meta_result = await backend.metadata.get(id, version);
		if (!meta_result.ok) {
			emit({ type: "snapshot_get", store_id: id, version, found: false });
			return meta_result;
		}

		const meta = meta_result.value;
		const data_result = await backend.data.get(meta.data_key);
		if (!data_result.ok) {
			emit({ type: "error", error: data_result.error });
			return data_result;
		}

		emit({ type: "snapshot_get", store_id: id, version, found: true });
		return ok({ meta, handle: build_handle(data_result.value) });
	}

	async function get_latest_handle_impl(
		opts?: LatestOpts,
	): Promise<Result<{ meta: SnapshotMeta; handle: SnapshotHandle<T> }, CorpusError>> {
		const meta_result = await backend.metadata.get_latest(id, opts);
		if (!meta_result.ok) return meta_result;

		const meta = meta_result.value;
		const data_result = await backend.data.get(meta.data_key);
		if (!data_result.ok) {
			emit({ type: "error", error: data_result.error });
			return data_result;
		}

		return ok({ meta, handle: build_handle(data_result.value) });
	}

	// get_by_meta trusts the caller's meta verbatim — the only guard is that
	// the meta belongs to THIS store (a mismatched meta would otherwise read
	// another store's data_key silently).
	async function get_handle_by_meta_impl(
		meta: SnapshotMeta,
	): Promise<Result<{ meta: SnapshotMeta; handle: SnapshotHandle<T> }, CorpusError>> {
		if (meta.store_id !== id) {
			const error: CorpusError = {
				kind: "validation_error",
				cause: new Error(`meta.store_id '${meta.store_id}' does not match store '${id}'`),
				message: `get_by_meta: meta.store_id '${meta.store_id}' does not match store '${id}'`,
			};
			emit({ type: "error", error });
			return err(error);
		}

		const data_result = await backend.data.get(meta.data_key);
		if (!data_result.ok) {
			emit({ type: "error", error: data_result.error });
			return data_result;
		}

		emit({ type: "snapshot_get", store_id: id, version: meta.version, found: true });
		return ok({ meta, handle: build_handle(data_result.value) });
	}

	async function get_by_meta_impl(meta: SnapshotMeta): Promise<Result<Snapshot<T>, CorpusError>> {
		return pipe(get_handle_by_meta_impl(meta))
			.flat_map(async ({ meta: resolved_meta, handle }) => {
				const value_result = await handle.value();
				return value_result.ok ? ok({ meta: resolved_meta, data: value_result.value }) : value_result;
			})
			.result();
	}

	async function put_stream_impl(stream: ReadableStream<T>, opts?: PutOpts): Promise<Result<PutResult, CorpusError>> {
		if (!codec.encode_stream) {
			const error: CorpusError = { kind: "invalid_config", message: "codec does not support encode_stream" };
			emit({ type: "error", error });
			return err(error);
		}

		const encode_stream = codec.encode_stream;
		// codec.encode_stream takes a value (T), not a stream — so we adapt by encoding
		// each consumer-provided chunk independently and concatenating the byte outputs.
		// Per plan §2.6 option (c): buffer encoded output for hashing, since corpus
		// content-addresses by SHA-256 of the encoded bytes and there's no streaming
		// SHA-256 in the standard runtime.
		const encoded = await try_catch_async(async () => {
			const encoded_chunks: Uint8Array[] = [];
			const reader = stream.getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				encoded_chunks.push(await stream_to_bytes(encode_stream(value)));
			}
			return concat_bytes(encoded_chunks);
		}, encode_error);
		if (!encoded.ok) {
			emit({ type: "error", error: encoded.error });
			return encoded;
		}

		return do_put(encoded.value, opts);
	}

	const store: StoreImpl<T> = {
		id,
		codec,

		async put(data: T, opts?: PutOpts): Promise<Result<PutResult, CorpusError>> {
			const bytes = await try_catch_async(() => codec.encode(data), encode_error);
			if (!bytes.ok) {
				emit({ type: "error", error: bytes.error });
				return bytes;
			}

			return do_put(bytes.value, opts);
		},

		async get(version: string): Promise<Result<{ meta: SnapshotMeta; data: T }, CorpusError>> {
			return pipe(get_handle_impl(version))
				.flat_map(async ({ meta, handle }) => {
					const value_result = await handle.value();
					return value_result.ok ? ok({ meta, data: value_result.value }) : value_result;
				})
				.result();
		},

		async get_latest(opts?: LatestOpts): Promise<Result<{ meta: SnapshotMeta; data: T }, CorpusError>> {
			return pipe(get_latest_handle_impl(opts))
				.flat_map(async ({ meta, handle }) => {
					const value_result = await handle.value();
					return value_result.ok ? ok({ meta, data: value_result.value }) : value_result;
				})
				.result();
		},

		get_handle: get_handle_impl,
		get_latest_handle: get_latest_handle_impl,
		get_by_meta: get_by_meta_impl,
		get_handle_by_meta: get_handle_by_meta_impl,
		put_stream: put_stream_impl,

		async get_meta(version: string): Promise<Result<SnapshotMeta, CorpusError>> {
			return backend.metadata.get(id, version);
		},

		list(opts) {
			return backend.metadata.list(id, opts);
		},

		async delete(version: string): Promise<Result<void, CorpusError>> {
			return pipe(backend.metadata.get(id, version))
				.flat_map(() => backend.metadata.delete(id, version))
				.map(() => {
					emit({ type: "meta_delete", store_id: id, version });
				})
				.result();
		},
	};

	// invariant: `put_stream` returns invalid_config for non-streaming codecs —
	// the runtime mirror of Store's `T extends StreamableValue` conditional
	return store as Store<T>;
}

/**
 * Creates a new Corpus instance using the builder pattern.
 *
 * A Corpus is a collection of typed stores backed by a storage backend.
 * Use the builder chain to configure: `with_backend()` → `with_store()` → `build()`.
 *
 * @category Core
 * @group Builders
 * @returns A CorpusBuilder to configure and build the Corpus
 *
 * @example
 * ```ts
 * import { z } from 'zod'
 *
 * const UserSchema = z.object({ name: z.string(), email: z.string() })
 * const users = define_store('users', json_codec(UserSchema))
 * const notes = define_store('notes', text_codec())
 *
 * const corpus = create_corpus()
 *   .with_backend(create_memory_backend())
 *   .with_store(users)
 *   .with_store(notes)
 *   .build()
 *
 * // Type-safe access to stores
 * await corpus.stores.users.put({ name: 'Alice', email: 'alice@example.com' })
 * await corpus.stores.notes.put('Hello, world!')
 *
 * // With observations
 * const corpus_with_obs = create_corpus()
 *   .with_backend(create_memory_backend())
 *   .with_store(users)
 *   .with_observations([EntityType, SentimentType])
 *   .build()
 *
 * // Pointer utilities
 * const pointer = corpus_with_obs.create_pointer('users', 'v123', '$.name')
 * const value = await corpus_with_obs.resolve_pointer(pointer)
 * ```
 */
export function create_corpus(): CorpusBuilder<{}> {
	return make_builder<{}>({ backend: null, definitions: [], observation_types: [] });
}

type BuilderState = {
	readonly backend: Backend | null;
	readonly definitions: readonly StoreDefinition<string, any>[];
	readonly observation_types: readonly ObservationTypeDef<unknown>[];
};

function make_builder<Stores extends Record<string, Store<any>>>(
	state: BuilderState,
): CorpusBuilderWithBackend<Stores> {
	return {
		with_backend: (backend) => make_builder<Stores>({ ...state, backend }),

		with_store: <Id extends string, T>(definition: StoreDefinition<Id, T>) =>
			make_builder<Stores & Record<Id, Store<T>>>({ ...state, definitions: [...state.definitions, definition] }),

		with_observations: (types) => make_builder<Stores>({ ...state, observation_types: [...types] }),

		build(): Corpus<Stores> {
			// unreachable from typed code (CorpusBuilder has no `build`); guards untyped callers
			if (!state.backend) {
				throw new Error(
					"create_corpus().build() called without a backend — chain .with_backend(<backend>) before .build()",
				);
			}
			return build_corpus<Stores>(state.backend, state.definitions, state.observation_types);
		},
	};
}

function meta_key(store_id: string, version: string): string {
	return `${store_id}:${version}`;
}

function build_corpus<Stores extends Record<string, Store<any>>>(
	b: Backend,
	definitions: readonly StoreDefinition<string, any>[],
	observation_types: readonly ObservationTypeDef<unknown>[],
): Corpus<Stores> {
	const stores: Record<string, Store<any>> = {};
	const definitions_by_id: Record<string, StoreDefinition<string, any>> = {};
	for (const def of definitions) {
		stores[def.id] = create_store(b, def);
		definitions_by_id[def.id] = def;
	}

	const observations_client = observation_types.length > 0 ? b.observations : undefined;

	let in_transaction = false;

	async function transaction_impl<R>(
		body: (tx: TransactionHandle) => Promise<Result<R, CorpusError>>,
	): Promise<Result<TransactionResult<R>, CorpusError>> {
		if (in_transaction) {
			return err({ kind: "invalid_config", message: "nested transactions are not supported" });
		}
		in_transaction = true;

		// op buffer + read-your-writes caches
		const ops: BatchOp[] = [];
		const buffered_meta = new Map<string, SnapshotMeta>(); // key: `${store_id}:${version}`
		const buffered_data = new Map<string, Uint8Array>(); // key: data_key
		const buffered_observations = new Map<string, Observation>(); // key: id
		const tombstoned_meta = new Set<string>(); // key: `${store_id}:${version}` deleted in-tx
		const commits: SnapshotMeta[] = [];
		const observations: Observation[] = [];
		// data keys re-uploaded by the dedup self-heal: shared with committed metadata, so never compensated away
		const healed_keys = new Set<string>();

		function find_buffered_by_hash(store_id: string, content_hash: string): SnapshotMeta | undefined {
			const prefix = `${store_id}:`;
			for (const [k, m] of buffered_meta) {
				if (k.startsWith(prefix) && m.content_hash === content_hash) return m;
			}
			return undefined;
		}

		// latest version as seen from inside the tx: the last in-tx put wins (Map iteration is insertion order,
		// and versions must never be compared), then live versions minus in-tx deletes.
		// Limitation: a failed backend `list` (only reached when this tx deleted a version of the store) ends the
		// iterator silently, so a listing error looks like "no surviving versions" and `if_changed` writes.
		// With an entity_key, only that entity's snapshots are candidates.
		async function find_tx_latest(
			store_id: string,
			entity_key?: string,
		): Promise<Result<SnapshotMeta | null, CorpusError>> {
			const prefix = `${store_id}:`;
			const in_scope = (m: SnapshotMeta) => entity_key === undefined || m.entity_key === entity_key;
			const buffered = [...buffered_meta].filter(
				([k, m]) => k.startsWith(prefix) && !tombstoned_meta.has(k) && in_scope(m),
			);
			const newest_buffered = buffered.at(-1);
			if (newest_buffered) return ok(newest_buffered[1]);

			if (![...tombstoned_meta].some((k) => k.startsWith(prefix))) {
				const live = await b.metadata.get_latest(store_id, entity_opts(entity_key));
				if (live.ok) return ok(live.value);
				return live.error.kind === "not_found" ? ok(null) : live;
			}

			// list is newest-first (insertion-order tie-break), so the first non-tombstoned entry is the latest
			for await (const m of b.metadata.list(store_id, entity_key === undefined ? undefined : { entity_key })) {
				if (!tombstoned_meta.has(meta_key(store_id, m.version))) return ok(m);
			}
			return ok(null);
		}

		const handle: TransactionHandle = {
			async put<T>(store: Store<T>, data: T, opts?: PutOpts): Promise<Result<PutResult, CorpusError>> {
				const def = definitions_by_id[store.id];
				if (!def) {
					return err({ kind: "invalid_config", message: `store '${store.id}' is not registered on this corpus` });
				}

				const encoded = await try_catch_async(() => store.codec.encode(data), encode_error);
				if (!encoded.ok) return encoded;
				const bytes = encoded.value;

				const version = generate_version();
				const content_hash = await compute_hash(bytes);

				if (opts?.if_changed) {
					const latest = await find_tx_latest(store.id, opts.entity_key);
					if (!latest.ok) return latest;
					if (latest.value?.content_hash === content_hash) {
						return ok({ ...latest.value, deduplicated: true, unchanged: true });
					}
				}

				// dedup against buffer first, then live backend
				let existing_data_key: string | undefined = find_buffered_by_hash(store.id, content_hash)?.data_key;
				let live_dedup = false;
				if (!existing_data_key) {
					const live = await b.metadata.find_by_hash(store.id, content_hash);
					if (live) {
						existing_data_key = live.data_key;
						live_dedup = true;
					}
				}

				const data_key =
					existing_data_key ??
					(def.data_key_fn
						? def.data_key_fn({ store_id: store.id, version, content_hash, tags: opts?.tags })
						: `${store.id}/${content_hash}`);

				if (!existing_data_key) {
					ops.push({ type: "data_put", data_key, bytes });
					buffered_data.set(data_key, bytes);
				} else if (live_dedup) {
					// Dedup self-heal (plan AD-9/AD-10), tx mirror of do_put's heal:
					// a live dedup hit can point at a blob gc already deleted (the
					// in-tx buffer is safe — it only holds keys this tx wrote or
					// verified above). Buffer the re-upload as a normal data_put op
					// so it commits atomically with the metadata. Must NOT be
					// removed as redundant — it is the only repair path for the gc
					// race. Probe failure resolving false is acceptable (harmless,
					// idempotent re-upload of content-addressed bytes).
					const blob_exists = await b.data.exists(data_key);
					if (!blob_exists) {
						ops.push({ type: "data_put", data_key, bytes });
						buffered_data.set(data_key, bytes);
						healed_keys.add(data_key);
					}
				}

				const meta: SnapshotMeta = {
					store_id: store.id,
					version,
					parents: opts?.parents ?? [],
					created_at: new Date(),
					invoked_at: opts?.invoked_at,
					content_hash,
					content_type: store.codec.content_type,
					size_bytes: bytes.length,
					data_key,
					tags: opts?.tags,
					...(opts?.entity_key === undefined ? {} : { entity_key: opts.entity_key }),
				};

				ops.push({ type: "meta_put", meta });
				buffered_meta.set(meta_key(store.id, version), meta);
				commits.push(meta);
				return ok({ ...meta, deduplicated: existing_data_key !== undefined, unchanged: false });
			},

			async get<T>(store: Store<T>, version: string): Promise<Result<Snapshot<T>, CorpusError>> {
				const key = meta_key(store.id, version);
				if (tombstoned_meta.has(key)) {
					return err({ kind: "not_found", store_id: store.id, version });
				}
				const buffered = buffered_meta.get(key);
				if (buffered) {
					const bytes = buffered_data.get(buffered.data_key);
					if (bytes) {
						return try_catch_async(
							async () => ({ meta: buffered, data: await store.codec.decode(bytes) }),
							decode_error,
						);
					}
					// dedup hit on live data — fall through to backend read by data_key
					const live = await b.data.get(buffered.data_key);
					if (!live.ok) return live;
					return try_catch_async(
						async () => ({ meta: buffered, data: await store.codec.decode(await live.value.bytes()) }),
						decode_error,
					);
				}
				return store.get(version);
			},

			async get_latest<T>(store: Store<T>, opts?: LatestOpts): Promise<Result<Snapshot<T>, CorpusError>> {
				const latest = await find_tx_latest(store.id, opts?.entity_key);
				if (!latest.ok) return latest;
				if (!latest.value) return err({ kind: "not_found", store_id: store.id, version: "latest" });
				return handle.get(store, latest.value.version);
			},

			async delete<T>(store: Store<T>, version: string): Promise<Result<void, CorpusError>> {
				const key = meta_key(store.id, version);
				ops.push({ type: "meta_delete", store_id: store.id, version });
				buffered_meta.delete(key);
				tombstoned_meta.add(key);
				return ok(undefined);
			},

			async observe<T>(
				type: ObservationTypeDef<T>,
				opts: ObservationPutOpts<T>,
			): Promise<Result<Observation<T>, CorpusError>> {
				const validation = type.schema.safeParse(opts.content);
				if (!validation.success) {
					return err({
						kind: "validation_error",
						cause: as_error(validation.error),
						message: validation.error.message,
					});
				}
				const resolved = resolve_observation_id(opts.id);
				if (!resolved.ok) return resolved;
				const id = resolved.value;
				const row = create_observation_row(id, type.name, opts.source, validation.data, {
					confidence: opts.confidence,
					observed_at: opts.observed_at,
					derived_from: opts.derived_from,
				});
				ops.push({ type: "observation_put", row });
				const observation: Observation<T> = {
					id,
					type: type.name,
					source: opts.source,
					content: validation.data,
					...(opts.confidence !== undefined && { confidence: opts.confidence }),
					...(opts.observed_at && { observed_at: opts.observed_at }),
					created_at: new Date(row.created_at),
					...(opts.derived_from && { derived_from: opts.derived_from }),
				};
				buffered_observations.set(id, observation);
				observations.push(observation);
				return ok(observation);
			},

			async observation_delete(id: string): Promise<Result<void, CorpusError>> {
				ops.push({ type: "observation_delete", id });
				buffered_observations.delete(id);
				return ok(undefined);
			},
		};

		const body_run = await try_catch_async(
			() => body(handle),
			(cause): CorpusError => ({ kind: "transaction_aborted", reason: "threw", cause: to_error(cause) }),
		);
		if (!body_run.ok) {
			in_transaction = false;
			return body_run;
		}

		const body_result = body_run.value;
		if (!body_result.ok) {
			in_transaction = false;
			return err({
				kind: "transaction_aborted",
				reason: "returned_err",
				cause: corpus_error_to_native(body_result.error),
			});
		}

		// commit phase
		const commit_result = b.apply_batch
			? await b.apply_batch(ops)
			: await sequential_apply_with_compensation(b, ops, healed_keys);

		in_transaction = false;
		if (!commit_result.ok) {
			if (commit_result.error.kind === "partial_commit") {
				return commit_result;
			}
			return err({
				kind: "transaction_aborted",
				reason: "apply_batch_failed",
				cause: corpus_error_to_native(commit_result.error),
			});
		}

		return ok({ value: body_result.value, commits, observations });
	}

	async function resolve_pointer_impl<T>(pointer: SnapshotPointer): Promise<Result<T, CorpusError>> {
		const store = stores[pointer.store_id];
		if (!store) {
			return err({ kind: "not_found", store_id: pointer.store_id, version: pointer.version });
		}

		const snapshot_result = await store.get(pointer.version);
		if (!snapshot_result.ok) return snapshot_result;

		let value: unknown = snapshot_result.value.data;

		if (pointer.path) {
			const path_result = resolve_path(value, pointer.path);
			if (!path_result.ok) return path_result;
			value = path_result.value;
		}

		if (pointer.span && typeof value === "string") {
			const span_result = apply_span(value, pointer.span);
			if (!span_result.ok) return span_result;
			value = span_result.value;
		}

		// pointer paths resolve dynamically — T is the caller's assertion
		// about what lives at the pointed-to location
		return ok(value as T);
	}

	async function is_superseded_impl(pointer: SnapshotPointer): Promise<boolean> {
		if (!observations_client?.is_stale) return false;
		return observations_client.is_stale(pointer);
	}

	return {
		// stores is populated from exactly the definitions that accumulated
		// the Stores type parameter through the with_store chain
		stores: stores as Stores,
		metadata: b.metadata,
		data: b.data,
		observations: observations_client,
		create_pointer,
		resolve_pointer: resolve_pointer_impl,
		is_superseded: is_superseded_impl,
		transaction: transaction_impl,
	};
}

/**
 * Render a CorpusError as a native Error suitable for use as `cause` on
 * downstream errors. Preserves the discriminated `kind` in the message
 * without losing structured information.
 */
function corpus_error_to_native(e: CorpusError): Error {
	// pull the original cause if present, otherwise synthesise one from the kind
	if ("cause" in e && e.cause instanceof Error) return e.cause;
	return new Error(`[${e.kind}] ${("message" in e ? e.message : undefined) ?? JSON.stringify(e)}`);
}

/**
 * Fallback commit path for backends without `apply_batch`. Applies ops in
 * order against the live backend; on the first failure, attempts compensating
 * deletes for already-applied ops. Returns `partial_commit` if any
 * compensation also fails.
 */
async function sequential_apply_with_compensation(
	backend: Backend,
	ops: BatchOp[],
	healed_keys: ReadonlySet<string>,
): Promise<Result<void, CorpusError>> {
	const applied: BatchOp[] = [];

	for (const op of ops) {
		const apply_result = await apply_single_op(backend, op);
		if (apply_result.ok) {
			applied.push(op);
			continue;
		}

		// compensate already-applied ops in reverse order. meta_delete /
		// observation_delete ops cannot be undone (the deleted record's full
		// content isn't in the buffer for reinsertion) — if any applied op is
		// non-undoable, surface partial_commit honestly.
		let compensation_failed = false;
		let compensation_cause: Error | undefined;
		for (const applied_op of applied.toReversed()) {
			if (applied_op.type === "meta_delete" || applied_op.type === "observation_delete") {
				compensation_failed = true;
				continue;
			}
			const undo = await compensate_op(backend, applied_op, healed_keys);
			if (!undo.ok) {
				compensation_failed = true;
				compensation_cause = compensation_cause ?? corpus_error_to_native(undo.error);
			}
		}

		if (compensation_failed) {
			return err({
				kind: "partial_commit",
				ops_completed: applied.length,
				ops_failed: ops.length - applied.length,
				cause: compensation_cause ?? corpus_error_to_native(apply_result.error),
			});
		}

		return err({
			kind: "transaction_aborted",
			reason: "apply_batch_failed",
			cause: corpus_error_to_native(apply_result.error),
		});
	}

	return ok(undefined);
}

async function apply_single_op(backend: Backend, op: BatchOp): Promise<Result<void, CorpusError>> {
	switch (op.type) {
		case "meta_put":
			return backend.metadata.put(op.meta);
		case "meta_delete":
			return backend.metadata.delete(op.store_id, op.version);
		case "data_put":
			return backend.data.put(op.data_key, op.bytes);
		case "observation_put":
			// Sequential fallback for observations is incomplete — backends
			// implementing apply_batch handle observation_put / observation_delete
			// ops directly with their buffered ids. Custom backends without
			// apply_batch that also use observations should implement apply_batch.
			// For Phase 1 we surface this as invalid_config rather than silently
			// diverging the buffered id from a re-minted client-side id.
			return err({
				kind: "invalid_config",
				message: "observation ops in transactions require backend.apply_batch",
			});
		case "observation_delete":
			return err({
				kind: "invalid_config",
				message: "observation ops in transactions require backend.apply_batch",
			});
	}
}

async function compensate_op(
	backend: Backend,
	op: BatchOp,
	healed_keys: ReadonlySet<string>,
): Promise<Result<void, CorpusError>> {
	switch (op.type) {
		case "meta_put":
			return backend.metadata.delete(op.meta.store_id, op.meta.version);
		case "data_put":
			// content-addressed and idempotent — best-effort delete. A healed key is shared with
			// committed metadata (a concurrent put may have deduped onto the re-uploaded blob), so
			// it is never deleted: leaking an orphan blob is the safe direction.
			if (healed_keys.has(op.data_key)) return ok(undefined);
			return backend.data.delete(op.data_key);
		case "observation_put": {
			if (!backend.observations) return ok(undefined);
			const result = await backend.observations.delete(op.row.id);
			if (!result.ok && result.error.kind === "observation_not_found") return ok(undefined);
			return result;
		}
		case "meta_delete":
		case "observation_delete":
			// unreachable: caller treats these as non-undoable upstream
			return ok(undefined);
	}
}
