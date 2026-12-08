/**
 * Cloudflare Workers compatible exports
 * This entry point excludes the file backend which uses Node.js APIs
 */

export { create_corpus, create_store } from "./corpus.js";

export { create_memory_backend, type MemoryBackendOptions } from "./backend/memory.js";
export { create_cloudflare_backend, type CloudflareBackendConfig } from "./backend/cloudflare.js";

export { json_codec, text_codec, binary_codec, compute_hash, generate_version } from "./utils.js";

export { corpus_snapshots, type CorpusSnapshotRow, type CorpusSnapshotInsert } from "./schema.js";

export type {
	ContentType,
	ParentRef,
	SnapshotMeta,
	Snapshot,
	DataHandle,
	MetadataClient,
	DataClient,
	ListOpts,
	LatestOpts,
	Backend,
	Codec,
	Store,
	StoreDefinition,
	PutOpts,
	PutResult,
	CorpusBuilder,
	CorpusBuilderWithBackend,
	Corpus,
	CorpusError,
	BundleRejectReason,
	Result,
	CorpusEvent,
	EventHandler,
} from "./types.js";

export { ok, err, define_store, BUNDLE_REJECT_REASONS } from "./types.js";

export { with_error_tracking, collect_listing, type ErrorTracker } from "./listing.js";

export * from "./observations/index.js";
