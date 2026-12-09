/**
 * @module ObservationSchema
 * @description Database schema definitions for observations using Drizzle ORM.
 */
/**
 * Drizzle ORM schema for the corpus_observations table.
 *
 * Used by the Cloudflare backend with D1 (SQLite). Defines the table structure
 * for storing observation metadata linking structured facts to versioned content.
 *
 * Columns:
 * - `id` - Primary key (unique observation identifier)
 * - `type` - Observation type name (e.g., 'entity_mention')
 * - `source_store_id` + `source_version` - Points to the snapshot this observation is about
 * - `source_path` - Optional JSONPath expression to specific element
 * - `source_span_start` / `source_span_end` - Optional character range within text
 * - `content` - JSON-encoded observation data
 * - `confidence` - Optional confidence score (0.0 to 1.0)
 * - `observed_at` - When the observation was made (ISO 8601)
 * - `created_at` - When the record was stored (ISO 8601)
 * - `derived_from` - Optional JSON array of SnapshotPointers for provenance
 *
 * @example
 * ```ts
 * import { drizzle } from 'drizzle-orm/d1'
 * import { corpus_observations } from 'corpus/observation-schema'
 *
 * const db = drizzle(env.D1)
 * const rows = await db.select().from(corpus_observations).where(eq(corpus_observations.type, 'entity_mention'))
 * ```
 */
export declare const corpus_observations: import("drizzle-orm/sqlite-core").SQLiteTableWithColumns<{
    name: "corpus_observations";
    schema: undefined;
    columns: {
        id: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "id";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: true;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        type: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "type";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        source_store_id: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "source_store_id";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        source_version: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "source_version";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        source_path: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "source_path";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        source_span_start: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "source_span_start";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        source_span_end: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "source_span_end";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        content: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "content";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        confidence: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "confidence";
            tableName: "corpus_observations";
            dataType: "number";
            columnType: "SQLiteReal";
            data: number;
            driverParam: number;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: undefined;
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {}>;
        observed_at: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "observed_at";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        created_at: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "created_at";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: true;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
        derived_from: import("drizzle-orm/sqlite-core").SQLiteColumn<{
            name: "derived_from";
            tableName: "corpus_observations";
            dataType: "string";
            columnType: "SQLiteText";
            data: string;
            driverParam: string;
            notNull: false;
            hasDefault: false;
            isPrimaryKey: false;
            isAutoincrement: false;
            hasRuntimeDefault: false;
            enumValues: [string, ...string[]];
            baseColumn: never;
            identity: undefined;
            generated: undefined;
        }, {}, {
            length: number | undefined;
        }>;
    };
    dialect: "sqlite";
}>;
export type ObservationRow = typeof corpus_observations.$inferSelect;
export type ObservationInsert = typeof corpus_observations.$inferInsert;
//# sourceMappingURL=schema.d.ts.map