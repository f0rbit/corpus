/**
 * 0.3.4 ↔ 0.11 schema-compat gate. Chamber's production D1 tables were created
 * by drizzle migrations mirroring @f0rbit/corpus **0.3.4** — the VENDORED,
 * byte-verbatim compiled schema modules in tests/fixtures/compat/corpus-0.3.4/
 * (see PROVENANCE.md there; never hand-edit them) are the source of truth for
 * that shape. Since 0.10.1 corpus deliberately REFUSES to read a table missing
 * schema columns (storage_error + "run your drizzle-kit migration") instead of
 * fabricating `entity_key: "entity_key"` — this suite pins both halves:
 *
 * 1. The vendored 0.3.4 tables differ from schema.ts / observations/schema.ts
 *    by EXACTLY the `entity_key` column + its index on each table — so any
 *    future schema change forces this file to be revisited.
 * 2. Unmigrated 0.3.4 tables (chamber's live shape): every read path and put
 *     through the REAL cloudflare (and remote-over-HTTP) backend fails loudly
 *     with the exact migration message — never a fabricated entity_key.
 * 3. After applying the 0.9 migration (the derived ALTER/CREATE-INDEX pair) to
 *     the same tables, the pre-existing 0.3.4 rows read back with full field
 *     fidelity, `entity_key` OMITTED (not undefined/""), and new keyed puts
 *     work alongside them.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteColumn, type Index, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { create_cloudflare_backend } from "../../backend/cloudflare.js";
import { create_remote_backend } from "../../backend/remote.js";
import { corpus_observations, define_observation_type } from "../../observations/index.js";
import { corpus_snapshots } from "../../schema.js";
import type { Backend, CorpusError, CorpusEvent, Result, SnapshotMeta } from "../../types.js";
import { create_fake_d1, create_fake_r2 } from "../fakes/cloudflare.js";
import { create_fake_d1_http, type FakeD1HttpServer } from "../fakes/d1-http.js";
import { create_fake_s3, type FakeS3Server } from "../fakes/s3.js";
import { corpus_observations as legacy_observations } from "../fixtures/compat/corpus-0.3.4/observations/schema.js";
import { corpus_snapshots as legacy_snapshots } from "../fixtures/compat/corpus-0.3.4/schema.js";

const table_pairs = [
	[legacy_snapshots, corpus_snapshots],
	[legacy_observations, corpus_observations],
] as const;

const quote = (name: string): string => `"${name}"`;

const index_column_names = (index: Index): string[] =>
	index.config.columns.map((column) => {
		if (!is(column, SQLiteColumn)) throw new Error("compat test: SQL-expression index column not supported");
		return column.name;
	});

const expect_shared_column_shape = (legacy: SQLiteTable, current: SQLiteTable): void => {
	for (const legacy_col of getTableConfig(legacy).columns) {
		const current_col = getTableConfig(current).columns.find((col) => col.name === legacy_col.name);
		expect(current_col).toBeDefined();
		expect(current_col?.getSQLType()).toBe(legacy_col.getSQLType());
		expect(current_col?.notNull).toBe(legacy_col.notNull);
		expect(current_col?.primary).toBe(legacy_col.primary);
	}
};

const expect_shared_index_shape = (legacy: SQLiteTable, current: SQLiteTable): void => {
	for (const legacy_idx of getTableConfig(legacy).indexes) {
		const current_idx = getTableConfig(current).indexes.find((idx) => idx.config.name === legacy_idx.config.name);
		expect(current_idx).toBeDefined();
		expect(current_idx && index_column_names(current_idx)).toEqual(index_column_names(legacy_idx));
		expect(current_idx?.config.unique).toBe(legacy_idx.config.unique);
	}
};

/**
 * The migration the 0.9 release performs on an unmigrated table: ADD COLUMN for
 * each column the current schema has that 0.3.4 lacks, then CREATE INDEX for
 * each index 0.3.4 lacks. Names and types come from getTableConfig(current) —
 * nothing hardcoded, so the statements track schema.ts automatically.
 */
const migration_statements = (legacy: SQLiteTable, current: SQLiteTable): string[] => {
	const legacy_config = getTableConfig(legacy);
	const current_config = getTableConfig(current);
	const statements: string[] = [];
	for (const column of current_config.columns) {
		if (legacy_config.columns.some((legacy_col) => legacy_col.name === column.name)) continue;
		// 0.9's migration adds the column nullable with no default — matches the current schema definition
		expect(column.notNull).toBe(false);
		expect(column.hasDefault).toBe(false);
		statements.push(
			`ALTER TABLE ${quote(current_config.name)} ADD COLUMN ${quote(column.name)} ${column.getSQLType()}`,
		);
	}
	for (const index of current_config.indexes) {
		if (legacy_config.indexes.some((legacy_idx) => legacy_idx.config.name === index.config.name)) continue;
		const unique = index.config.unique ? "UNIQUE " : "";
		statements.push(
			`CREATE ${unique}INDEX ${quote(index.config.name)} ON ${quote(current_config.name)} (${index_column_names(index)
				.map(quote)
				.join(", ")})`,
		);
	}
	return statements;
};

/** 0.3.4-shaped rows, written as raw SQL against the vendored tables' DDL (no entity_key column exists yet). */
const seed = (sqlite: Database): void => {
	sqlite.run(`INSERT INTO corpus_snapshots
		(store_id, version, parents, created_at, invoked_at, content_hash, content_type, size_bytes, data_key, tags)
		VALUES
		('australia-house-summary', 'AZJx4vM',
			'[{"store_id":"australia-house-transcript","version":"AZJx4v0","role":"source"}]',
			'2024-11-21T09:00:00.000Z', '2024-11-21T08:59:58.500Z', '${"a".repeat(64)}', 'application/json', 1024,
			'australia-house/summary/2024-11-21/v1', '["chamber","hansard"]'),
		('australia-house-summary', 'AZJx4vN', '[]', '2024-11-22T09:00:00.000Z', NULL, '${"d".repeat(64)}',
			'application/json', 2048, 'australia-house/summary/2024-11-22/v1', NULL),
		('australia-house-transcript', 'AZJx4v0', '[]', '2024-11-21T08:00:00.000Z', NULL, '${"c".repeat(64)}',
			'text/plain', 4096, 'australia-house/transcript/2024-11-21/v1', NULL)`);
	sqlite.run(`INSERT INTO corpus_observations
		(id, type, source_store_id, source_version, source_path, source_span_start, source_span_end, content,
		 confidence, observed_at, created_at, derived_from)
		VALUES
		('obs-full', 'entity_mention', 'australia-house-summary', 'AZJx4vM', '$.entities[0]', '120', '148',
			'{"entity":"Australia House","kind":"location"}', 0.92, '2024-11-21T09:05:00.000Z',
			'2024-11-21T09:05:01.000Z', '[{"store_id":"australia-house-transcript","version":"AZJx4v0"}]'),
		('obs-min', 'sentiment', 'australia-house-summary', 'AZJx4vM', NULL, NULL, NULL, '{"score":0.5}', NULL,
			NULL, '2024-11-21T09:05:02.000Z', NULL)`);
};

const keyed_meta = (version: string, entity_key?: string): SnapshotMeta => ({
	store_id: "australia-house-summary",
	version,
	parents: [],
	created_at: new Date("2026-06-01T00:00:00.000Z"),
	content_hash: `h_${version}`,
	content_type: "text/plain",
	size_bytes: 1,
	data_key: `australia-house/summary/${version}`,
	...(entity_key !== undefined && { entity_key }),
});

const note = define_observation_type("note", z.object({ text: z.string() }));

const collect = async <T>(iter: AsyncIterable<T>): Promise<T[]> => {
	const out: T[] = [];
	for await (const item of iter) out.push(item);
	return out;
};

const error_events = (events: CorpusEvent[]): CorpusError[] =>
	events.flatMap((event) => (event.type === "error" ? [event.error] : []));

/** Mirrors schema_drift_error's message (backend/drizzle-storage.ts) — the tests pin the exact text. */
const drift_message = (table: string, column: string): string =>
	`${table} is missing column "${column}" — run your drizzle-kit migration for the installed @f0rbit/corpus schema before deploying (see the Cloudflare guide's upgrade section)`;

const table_name = (table: SQLiteTable): string => getTableConfig(table).name;

const key_column = (): string => {
	// the single column 0.9 added to both tables — derived, never hardcoded
	const added = getTableConfig(corpus_observations).columns.filter(
		(col) => !getTableConfig(legacy_observations).columns.some((legacy) => legacy.name === col.name),
	);
	expect(added).toHaveLength(1);
	return added[0]!.name;
};

const expect_drift = (result: Result<unknown, CorpusError>, table: SQLiteTable, operation: string): void => {
	expect(result.ok).toBe(false);
	if (result.ok) return;
	expect(result.error.kind).toBe("storage_error");
	if (result.error.kind !== "storage_error") return;
	expect(result.error.operation).toBe(operation);
	expect(result.error.cause.message).toBe(drift_message(table_name(table), key_column()));
};

const expect_listing_drift = async <T>(
	events: CorpusEvent[],
	iter: AsyncIterable<T>,
	table: SQLiteTable,
	operation: string,
): Promise<void> => {
	expect(await collect(iter)).toEqual([]);
	const errors = error_events(events);
	expect(errors).toHaveLength(1);
	expect_drift({ ok: false, error: errors[0]! }, table, operation);
};

describe("vendored 0.3.4 schema diff vs current schema", () => {
	it("differs by exactly one added column + one added index per table, sharing everything else", () => {
		for (const [legacy, current] of table_pairs) {
			const legacy_config = getTableConfig(legacy);
			const current_config = getTableConfig(current);

			const added_columns = current_config.columns.filter(
				(col) => !legacy_config.columns.some((legacy_col) => legacy_col.name === col.name),
			);
			expect(added_columns.map((col) => col.name)).toEqual([key_column()]);
			expect(added_columns[0]!.name).toBe("entity_key");

			const removed_columns = legacy_config.columns.filter(
				(col) => !current_config.columns.some((current_col) => current_col.name === col.name),
			);
			expect(removed_columns).toEqual([]);

			const added_indexes = current_config.indexes.filter(
				(idx) => !legacy_config.indexes.some((legacy_idx) => legacy_idx.config.name === idx.config.name),
			);
			expect(added_indexes).toHaveLength(1);
			// the added index is the entity index: last (or only) key column is the added column
			expect(index_column_names(added_indexes[0]!)).toContain(key_column());

			const removed_indexes = legacy_config.indexes.filter(
				(idx) => !current_config.indexes.some((current_idx) => current_idx.config.name === idx.config.name),
			);
			expect(removed_indexes).toEqual([]);

			expect_shared_column_shape(legacy, current);
			expect_shared_index_shape(legacy, current);
		}
	});

	it("current table names still match the vendored ones", () => {
		for (const [legacy, current] of table_pairs) expect(table_name(current)).toBe(table_name(legacy));
	});
});

type Migration = "none" | "snapshots-only" | "all";

const migration_pairs = (mode: Migration): readonly (readonly [SQLiteTable, SQLiteTable])[] => {
	switch (mode) {
		case "none":
			return [];
		case "snapshots-only":
			return [table_pairs[0]];
		case "all":
			return table_pairs;
	}
};

type Harness = { backend: Backend; sqlite: Database; events: CorpusEvent[] };

const open_cloudflare = (mode: Migration): Harness => {
	const d1 = create_fake_d1([legacy_snapshots, legacy_observations]);
	seed(d1.sqlite);
	for (const statement of migration_pairs(mode).flatMap(([legacy, current]) => migration_statements(legacy, current))) {
		d1.sqlite.run(statement);
	}
	const events: CorpusEvent[] = [];
	const backend = create_cloudflare_backend({ d1, r2: create_fake_r2(), on_event: (event) => events.push(event) });
	return { backend, sqlite: d1.sqlite, events };
};

describe("unmigrated 0.3.4 tables (chamber's live shape) fail loudly", () => {
	let h = open_cloudflare("none");
	beforeEach(() => {
		h.sqlite.close();
		h = open_cloudflare("none");
	});
	afterEach(() => h.sqlite.close());

	it("metadata.get fails with the migration message, never a fabricated entity_key", async () => {
		expect_drift(await h.backend.metadata.get("australia-house-summary", "AZJx4vM"), legacy_snapshots, "metadata.get");
	});

	it("metadata.get_latest fails, store-wide and entity-scoped", async () => {
		const { backend } = h;
		expect_drift(await backend.metadata.get_latest("australia-house-summary"), legacy_snapshots, "metadata.get_latest");
		expect_drift(
			await backend.metadata.get_latest("australia-house-summary", { entity_key: "house-1" }),
			legacy_snapshots,
			"metadata.get_latest",
		);
	});

	it("metadata.put fails", async () => {
		expect_drift(await h.backend.metadata.put(keyed_meta("v_new", "house-1")), legacy_snapshots, "metadata.put");
	});

	it("metadata.delete fails and leaves the rows", async () => {
		expect_drift(
			await h.backend.metadata.delete("australia-house-summary", "AZJx4vM"),
			legacy_snapshots,
			"metadata.delete",
		);
		const count = h.sqlite.query("SELECT count(*) AS n FROM corpus_snapshots").get() as { n: number };
		expect(count.n).toBe(3);
	});

	it("metadata.list yields nothing and emits the drift error", async () => {
		await expect_listing_drift(
			h.events,
			h.backend.metadata.list("australia-house-summary"),
			legacy_snapshots,
			"metadata.list",
		);
	});

	it("metadata.list with an entity filter emits the drift error", async () => {
		await expect_listing_drift(
			h.events,
			h.backend.metadata.list("australia-house-summary", { entity_key: "house-1" }),
			legacy_snapshots,
			"metadata.list",
		);
	});

	it("metadata.list_stores yields nothing and emits the drift error", async () => {
		const list_stores = h.backend.metadata.list_stores;
		expect(list_stores).toBeDefined();
		await expect_listing_drift(h.events, list_stores!(), legacy_snapshots, "metadata.list_stores");
	});

	it("observations.get fails with the migration message", async () => {
		expect_drift(await h.backend.observations!.get("obs-full"), legacy_observations, "observations.get");
	});

	it("observations.query yields nothing and emits the drift error", async () => {
		await expect_listing_drift(h.events, h.backend.observations!.query(), legacy_observations, "observations.query");
	});

	it("observations.put fails resolving the source on the unmigrated snapshots table", async () => {
		const result = await h.backend.observations!.put(note, {
			source: { store_id: "australia-house-summary", version: "AZJx4vM" },
			content: { text: "y" },
		});
		expect_drift(result, legacy_snapshots, "metadata.get");
	});
});

describe("snapshots migrated, observations still unmigrated", () => {
	let h = open_cloudflare("snapshots-only");
	beforeEach(() => {
		h.sqlite.close();
		h = open_cloudflare("snapshots-only");
	});
	afterEach(() => h.sqlite.close());

	it("snapshot reads work against the migrated table", async () => {
		const got = await h.backend.metadata.get("australia-house-summary", "AZJx4vM");
		expect(got.ok).toBe(true);
		if (got.ok) expect("entity_key" in got.value).toBe(false);
	});

	it("observations.put fails in its own write, not the source lookup", async () => {
		const result = await h.backend.observations!.put(note, {
			source: { store_id: "australia-house-summary", version: "AZJx4vM" },
			content: { text: "y" },
		});
		expect_drift(result, legacy_observations, "observations.put");
	});

	it("observations.get / query still fail with the migration message", async () => {
		expect_drift(await h.backend.observations!.get("obs-full"), legacy_observations, "observations.get");
		await expect_listing_drift(h.events, h.backend.observations!.query(), legacy_observations, "observations.query");
	});
});

describe("after the 0.9 migration, 0.3.4 rows read back correctly", () => {
	let h = open_cloudflare("all");
	beforeEach(() => {
		h.sqlite.close();
		h = open_cloudflare("all");
	});
	afterEach(() => h.sqlite.close());

	it("snapshot rows round-trip field-by-field with entity_key omitted", async () => {
		const populated = await h.backend.metadata.get("australia-house-summary", "AZJx4vM");
		expect(populated.ok).toBe(true);
		if (!populated.ok) return;
		expect("entity_key" in populated.value).toBe(false);
		expect(populated.value.store_id).toBe("australia-house-summary");
		expect(populated.value.version).toBe("AZJx4vM");
		expect(populated.value.parents).toEqual([
			{ store_id: "australia-house-transcript", version: "AZJx4v0", role: "source" },
		]);
		expect(populated.value.created_at.getTime()).toBe(new Date("2024-11-21T09:00:00.000Z").getTime());
		expect(populated.value.invoked_at?.getTime()).toBe(new Date("2024-11-21T08:59:58.500Z").getTime());
		expect(populated.value.tags).toEqual(["chamber", "hansard"]);
		expect(populated.value.content_hash).toBe("a".repeat(64));
		expect(populated.value.content_type).toBe("application/json");
		expect(populated.value.size_bytes).toBe(1024);
		expect(populated.value.data_key).toBe("australia-house/summary/2024-11-21/v1");

		const sparse = await h.backend.metadata.get("australia-house-summary", "AZJx4vN");
		expect(sparse.ok).toBe(true);
		if (!sparse.ok) return;
		expect("entity_key" in sparse.value).toBe(false);
		expect(sparse.value.invoked_at).toBeUndefined();
		expect(sparse.value.parents).toEqual([]);
		expect(sparse.value.tags).toBeUndefined();
	});

	it("list / get_latest / list_stores see the legacy rows across distinct stores", async () => {
		const { backend } = h;
		expect(await collect(backend.metadata.list_stores!())).toEqual([
			"australia-house-summary",
			"australia-house-transcript",
		]);
		expect((await collect(backend.metadata.list("australia-house-summary"))).map((meta) => meta.version)).toEqual([
			"AZJx4vN",
			"AZJx4vM",
		]);
		const latest = await backend.metadata.get_latest("australia-house-summary");
		expect(latest.ok).toBe(true);
		if (latest.ok) expect(latest.value.version).toBe("AZJx4vN");
	});

	it("new keyed puts work alongside the legacy rows", async () => {
		const { backend } = h;
		expect((await backend.metadata.put(keyed_meta("v_new", "house-1"))).ok).toBe(true);

		const keyed = await backend.metadata.get_latest("australia-house-summary", { entity_key: "house-1" });
		expect(keyed.ok && keyed.value.version).toBe("v_new");
		expect(
			(await collect(backend.metadata.list("australia-house-summary", { entity_key: "house-1" }))).map(
				(meta) => meta.version,
			),
		).toEqual(["v_new"]);
		// the unkeyed 0.3.4 rows never match a keyed filter
		const got = await backend.metadata.get("australia-house-summary", "AZJx4vM");
		expect(got.ok).toBe(true);
		if (got.ok) expect("entity_key" in got.value).toBe(false);
	});

	it("observation rows round-trip through the client with entity_key omitted", async () => {
		const rows = await collect(h.backend.observations!.query());
		expect(rows.map((row) => row.id).toSorted()).toEqual(["obs-full", "obs-min"]);

		const full = rows.find((row) => row.id === "obs-full")!;
		expect(full.type).toBe("entity_mention");
		expect(full.source).toEqual({
			store_id: "australia-house-summary",
			version: "AZJx4vM",
			path: "$.entities[0]",
			span: { start: 120, end: 148 },
		});
		expect(full.confidence).toBe(0.92);
		expect(full.observed_at?.getTime()).toBe(new Date("2024-11-21T09:05:00.000Z").getTime());
		expect(full.created_at.getTime()).toBe(new Date("2024-11-21T09:05:01.000Z").getTime());
		expect(full.derived_from).toEqual([{ store_id: "australia-house-transcript", version: "AZJx4v0" }]);
		expect(full.content).toEqual({ entity: "Australia House", kind: "location" });
		expect("entity_key" in full).toBe(false);

		const minimal = rows.find((row) => row.id === "obs-min")!;
		expect(minimal.source).toEqual({ store_id: "australia-house-summary", version: "AZJx4vM" });
		expect(minimal.confidence).toBeUndefined();
		expect(minimal.observed_at).toBeUndefined();
		expect(minimal.derived_from).toBeUndefined();

		const got = await h.backend.observations!.get("obs-full");
		expect(got.ok).toBe(true);
		if (got.ok) expect(got.value.id).toBe("obs-full");
	});

	it("observations.put works for unkeyed and keyed sources alongside the legacy rows", async () => {
		const { backend } = h;
		// source is a legacy row → unkeyed, entity_key omitted
		const unkeyed = await backend.observations!.put(note, {
			source: { store_id: "australia-house-summary", version: "AZJx4vM" },
			content: { text: "legacy" },
		});
		expect(unkeyed.ok).toBe(true);
		if (unkeyed.ok) expect("entity_key" in unkeyed.value).toBe(false);

		// source is a NEW keyed put → entity_key inherited
		expect((await backend.metadata.put(keyed_meta("v_new", "house-1"))).ok).toBe(true);
		const keyed = await backend.observations!.put(note, {
			source: { store_id: "australia-house-summary", version: "v_new" },
			content: { text: "keyed" },
		});
		expect(keyed.ok).toBe(true);
		if (keyed.ok) expect(keyed.value.entity_key).toBe("house-1");

		expect((await collect(backend.observations!.query({ entity_key: "house-1" }))).map((row) => row.content)).toEqual([
			{ text: "keyed" },
		]);
	});

	it("the whole migrated run emits no error events", async () => {
		const { backend } = h;
		await backend.metadata.get("australia-house-summary", "AZJx4vM");
		await backend.metadata.get_latest("australia-house-summary");
		await collect(backend.metadata.list("australia-house-summary"));
		await collect(backend.metadata.list_stores!());
		await collect(backend.observations!.query());
		expect(error_events(h.events)).toEqual([]);
	});
});

describe("RemoteBackend over D1 HTTP follows the same compat contract", () => {
	let d1: FakeD1HttpServer;
	let s3: FakeS3Server;
	const events: CorpusEvent[] = [];
	beforeAll(() => {
		d1 = create_fake_d1_http([legacy_snapshots, legacy_observations]);
		s3 = create_fake_s3();
	});
	afterAll(() => {
		d1.stop();
		s3.stop();
	});
	beforeEach(() => {
		d1.reset();
		s3.reset();
		events.length = 0;
	});

	const backend = () =>
		create_remote_backend({
			account_id: "acct",
			database_id: "db",
			api_token: "tok",
			d1_base_url: d1.url,
			r2: { bucket: "b", access_key_id: "ak", secret_access_key: "sk", endpoint: s3.url },
			on_event: (event) => events.push(event),
		});

	const migrate = (): void => {
		seed(d1.sqlite);
		for (const statement of table_pairs.flatMap(([legacy, current]) => migration_statements(legacy, current))) {
			d1.sqlite.run(statement);
		}
	};

	it("unmigrated: get / put fail with the exact migration message", async () => {
		seed(d1.sqlite);
		expect_drift(await backend().metadata.get("australia-house-summary", "AZJx4vM"), legacy_snapshots, "metadata.get");
		expect_drift(await backend().metadata.put(keyed_meta("v_new", "house-1")), legacy_snapshots, "metadata.put");
		expect_drift(await backend().observations!.get("obs-full"), legacy_observations, "observations.get");
	});

	it("migrated: legacy rows read back with fidelity and keyed puts work", async () => {
		migrate();
		const remote = backend();
		const populated = await remote.metadata.get("australia-house-summary", "AZJx4vM");
		expect(populated.ok).toBe(true);
		if (!populated.ok) return;
		expect("entity_key" in populated.value).toBe(false);
		expect(populated.value.parents).toEqual([
			{ store_id: "australia-house-transcript", version: "AZJx4v0", role: "source" },
		]);
		expect(populated.value.tags).toEqual(["chamber", "hansard"]);
		expect(populated.value.invoked_at?.getTime()).toBe(new Date("2024-11-21T08:59:58.500Z").getTime());

		expect((await remote.metadata.put(keyed_meta("v_new", "house-1"))).ok).toBe(true);
		const keyed = await remote.metadata.get_latest("australia-house-summary", { entity_key: "house-1" });
		expect(keyed.ok && keyed.value.version).toBe("v_new");
		const rows = await collect(remote.observations!.query());
		expect(rows.map((row) => row.id).toSorted()).toEqual(["obs-full", "obs-min"]);
		expect(error_events(events)).toEqual([]);
	});
});
