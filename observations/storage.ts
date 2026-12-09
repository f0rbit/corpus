/**
 * @module ObservationsStorage
 * @description Raw storage interface and row conversion utilities for observations.
 */

import { z } from "zod/v4";
import type { Result, CorpusError } from "../types.js";
import { ok } from "../types.js";
import { create_filter_pipeline } from "../utils.js";
import type { ObservationRow } from "./schema.js";
import type { Observation, ObservationMeta, SnapshotPointer } from "./types.js";

/**
 * Query options for raw storage operations.
 * Dates are ISO strings at the storage layer.
 */
export type StorageQueryOpts = {
	type?: string | string[];
	source_store_id?: string;
	source_version?: string;
	exclude_source_version?: string;
	source_version_in?: string[];
	source_prefix?: string;
	created_after?: string; // ISO string
	created_before?: string; // ISO string
	observed_after?: string; // ISO string
	observed_before?: string; // ISO string
	entity_key?: string;
	limit?: number;
};

/**
 * Raw storage adapter for observation rows.
 * Backends implement this thin interface; all business logic lives in the client.
 */
export type ObservationsStorage = {
	/** Store a row. Returns the row on success. */
	put_row: (row: ObservationRow) => Promise<Result<ObservationRow, CorpusError>>;

	/** Get a row by ID. Returns null if not found. */
	get_row: (id: string) => Promise<Result<ObservationRow | null, CorpusError>>;

	/** Query rows with optional filters. */
	query_rows: (opts?: StorageQueryOpts) => AsyncIterable<ObservationRow>;

	/** Delete a row by ID. Returns true if deleted, false if not found. */
	delete_row: (id: string) => Promise<Result<boolean, CorpusError>>;

	/** Delete rows matching source. Returns count deleted. */
	delete_by_source: (store_id: string, version: string, path?: string) => Promise<Result<number, CorpusError>>;
};

/**
 * Extract common fields from an observation row (everything except content).
 * Used internally by row_to_observation and row_to_meta.
 */
// `.parse` throws on an unparsable timestamp — the same decode-failure channel as the
// `JSON.parse` calls below; `observations/client.ts` converts it to a `storage_error`.
const row_date_schema = z.coerce.date();

function row_to_base(row: ObservationRow) {
	return {
		id: row.id,
		type: row.type,
		source: {
			store_id: row.source_store_id,
			version: row.source_version,
			...(row.source_path && { path: row.source_path }),
			...(row.source_span_start &&
				row.source_span_end && {
					span: {
						start: parseInt(row.source_span_start, 10),
						end: parseInt(row.source_span_end, 10),
					},
				}),
		},
		...(row.confidence !== null && { confidence: row.confidence }),
		...(row.observed_at && { observed_at: row_date_schema.parse(row.observed_at) }),
		created_at: row_date_schema.parse(row.created_at),
		...(row.derived_from && { derived_from: JSON.parse(row.derived_from) as SnapshotPointer[] }),
		...(row.entity_key && { entity_key: row.entity_key }),
	};
}

/**
 * Convert a storage row to an Observation (includes content).
 */
export function row_to_observation(row: ObservationRow): Observation {
	return {
		...row_to_base(row),
		content: JSON.parse(row.content),
	};
}

/**
 * Convert a storage row to ObservationMeta (excludes content).
 */
export function row_to_meta(row: ObservationRow): ObservationMeta {
	return row_to_base(row);
}

/**
 * Convert an Observation to its storage row shape — the inverse of
 * `row_to_observation`, mirroring `create_observation_row`'s field mapping.
 * Optional fields become `null` columns; content is re-serialised with
 * `JSON.stringify`. Used by `copy()` to build verbatim `observation_put`
 * batch ops from observations read back through the client.
 *
 * Domain note: `row_to_observation` drops an empty-string `source_path` /
 * `entity_key` (falsy conditional spread), so the exact inverse holds only
 * for rows that never carried `""` there — the canonical case, since rows
 * are written either from `create_observation_row` (`path ?? null`) or from
 * this function.
 */
export function observation_to_row(obs: Observation): ObservationRow {
	return {
		id: obs.id,
		type: obs.type,
		source_store_id: obs.source.store_id,
		source_version: obs.source.version,
		source_path: obs.source.path ?? null,
		source_span_start: obs.source.span?.start.toString() ?? null,
		source_span_end: obs.source.span?.end.toString() ?? null,
		content: JSON.stringify(obs.content),
		confidence: obs.confidence ?? null,
		observed_at: obs.observed_at?.toISOString() ?? null,
		created_at: obs.created_at.toISOString(),
		derived_from: obs.derived_from ? JSON.stringify(obs.derived_from) : null,
		entity_key: obs.entity_key ?? null,
	};
}

/**
 * Create an ObservationRow from put options.
 */
export function create_observation_row(
	id: string,
	type_name: string,
	source: SnapshotPointer,
	content: unknown,
	opts: {
		confidence?: number;
		observed_at?: Date;
		derived_from?: SnapshotPointer[];
		entity_key?: string;
	},
): ObservationRow {
	const now = new Date();
	return {
		id,
		type: type_name,
		source_store_id: source.store_id,
		source_version: source.version,
		source_path: source.path ?? null,
		source_span_start: source.span?.start.toString() ?? null,
		source_span_end: source.span?.end.toString() ?? null,
		content: JSON.stringify(content),
		confidence: opts.confidence ?? null,
		observed_at: opts.observed_at?.toISOString() ?? null,
		created_at: now.toISOString(),
		derived_from: opts.derived_from ? JSON.stringify(opts.derived_from) : null,
		entity_key: opts.entity_key ?? null,
	};
}

const observation_filter_pipeline = create_filter_pipeline<ObservationRow, StorageQueryOpts>({
	filters: [
		{
			key: "type",
			predicate: (r, type) => {
				const types = Array.isArray(type) ? type : [type as string];
				return types.includes(r.type);
			},
		},
		{ key: "source_store_id", predicate: (r, id) => r.source_store_id === id },
		{ key: "source_version", predicate: (r, version) => r.source_version === version },
		{ key: "exclude_source_version", predicate: (r, version) => r.source_version !== version },
		{ key: "source_version_in", predicate: (r, versions) => (versions as string[]).includes(r.source_version) },
		{ key: "source_prefix", predicate: (r, prefix) => r.source_version.startsWith(prefix as string) },
		{ key: "created_after", predicate: (r, after) => r.created_at > (after as string) },
		{ key: "created_before", predicate: (r, before) => r.created_at < (before as string) },
		{ key: "observed_after", predicate: (r, after) => r.observed_at !== null && r.observed_at > (after as string) },
		{ key: "observed_before", predicate: (r, before) => r.observed_at !== null && r.observed_at < (before as string) },
		{ key: "entity_key", predicate: (r, entity_key) => r.entity_key === (entity_key as string) },
	],
	sort: (a, b) => b.created_at.localeCompare(a.created_at),
});

/**
 * Filter and sort observation rows based on query options.
 * Used by in-memory storage implementations (memory backend, file backend).
 */
export function filter_observation_rows(rows: ObservationRow[], opts: StorageQueryOpts = {}): ObservationRow[] {
	// rows arrive in insertion order; reversing first makes the stable sort put later-inserted rows first among equal created_at
	return observation_filter_pipeline(rows.toReversed(), opts);
}

/**
 * Base CRUD operations for observation storage backends.
 * All backends must implement at minimum these operations.
 */
export type ObservationsCRUDBase = {
	get_all: () => Promise<ObservationRow[]>;
	set_all: (rows: ObservationRow[]) => Promise<void>;
	get_one: (id: string) => Promise<ObservationRow | null>;
	add_one: (row: ObservationRow) => Promise<Result<void, CorpusError>>;
	remove_one: (id: string) => Promise<Result<boolean, CorpusError>>;
};

/**
 * Optional optimized operations for backends with native query capabilities.
 * When provided, these are used instead of loading all rows into memory.
 */
export type ObservationsCRUDOptimized = {
	query: (opts: StorageQueryOpts) => AsyncIterable<ObservationRow>;
	delete_by_source: (store_id: string, version: string, path?: string) => Promise<Result<number, CorpusError>>;
};

/**
 * Storage adapter interface for observation backends.
 * Backends provide base CRUD operations and optionally optimized operations.
 */
export type ObservationsAdapter = ObservationsCRUDBase & Partial<ObservationsCRUDOptimized>;

/**
 * @deprecated Use ObservationsAdapter instead
 */
export type ObservationsCRUD = {
	get_all: () => Promise<ObservationRow[]>;
	set_all: (rows: ObservationRow[]) => Promise<void>;
	get_one: (id: string) => Promise<ObservationRow | null>;
	add_one: (row: ObservationRow) => Promise<void>;
	remove_one: (id: string) => Promise<boolean>;
};

/**
 * Create an ObservationsStorage from an adapter.
 *
 * Backends provide simple CRUD operations and optionally optimized query/delete operations.
 * When optimized operations are not provided, falls back to loading all rows into memory.
 *
 * @param adapter - Storage adapter with base CRUD and optional optimized operations
 * @returns ObservationsStorage interface for use with create_observations_client
 */
export function create_observations_storage(adapter: ObservationsAdapter | ObservationsCRUD): ObservationsStorage {
	const wrap_add_one = async (row: ObservationRow): Promise<Result<void, CorpusError>> => {
		const result = await adapter.add_one(row);
		return result ?? ok(undefined);
	};

	const wrap_remove_one = async (id: string): Promise<Result<boolean, CorpusError>> => {
		const result = await adapter.remove_one(id);
		return typeof result === "boolean" ? ok(result) : result;
	};

	return {
		async put_row(row) {
			const result = await wrap_add_one(row);
			if (!result.ok) return result;
			return ok(row);
		},

		async get_row(id) {
			const row = await adapter.get_one(id);
			return ok(row);
		},

		async *query_rows(opts: StorageQueryOpts = {}) {
			if ("query" in adapter && adapter.query) {
				yield* adapter.query(opts);
			} else {
				const rows = filter_observation_rows(await adapter.get_all(), opts);
				for (const row of rows) {
					yield row;
				}
			}
		},

		async delete_row(id) {
			return wrap_remove_one(id);
		},

		async delete_by_source(store_id, version, path) {
			if ("delete_by_source" in adapter && adapter.delete_by_source) {
				return adapter.delete_by_source(store_id, version, path);
			}

			const rows = await adapter.get_all();
			const to_keep = rows.filter(
				(r) =>
					!(
						r.source_store_id === store_id &&
						r.source_version === version &&
						(path === undefined || r.source_path === path)
					),
			);
			const deleted = rows.length - to_keep.length;
			await adapter.set_all(to_keep);
			return ok(deleted);
		},
	};
}
