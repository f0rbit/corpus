/**
 * Property test for the row↔observation inverse pair (observations/storage.ts,
 * plan task 1.2 / AD-13): `observation_to_row(row_to_observation(row))` equals
 * the original row for all generated rows.
 *
 * The generator is an Observation arbitrary mapped through
 * `observation_to_row`, which keeps every generated row in the domain where
 * the inverse is EXACT:
 *
 * - `source_path` / `entity_key` are either `undefined` or non-empty strings —
 *   `row_to_observation` drops empty-string values (falsy conditional spread),
 *   so rows carrying `""` there would not round-trip. The generator excludes
 *   them, and `observation_to_row` can never produce them (its inputs come
 *   from `create_observation_row` / this same inverse pair).
 * - dates are `Date`s that `observation_to_row` serialises with
 *   `toISOString()`; `new Date(iso).toISOString()` is a fixed point, so the
 *   ISO strings round-trip exactly.
 * - `content` is a plain JSON object; `JSON.stringify(JSON.parse(c))` is a
 *   fixed point for anything `JSON.stringify` emits.
 * - spans always carry BOTH start and end (the row shape stores two columns;
 *   `row_to_observation` only rebuilds the span when both are non-null).
 *
 * Runs through `testing.law.round_trip` (shrinking disabled internally),
 * equality = `Bun.deepEquals`.
 */

import { describe, test } from "bun:test";
import fc from "fast-check";
import { observation_to_row, row_to_observation } from "../../observations/storage.js";
import { law } from "../../testing/index.js";
import type { Observation } from "../../observations/types.js";

const date_arb = fc.date({
	min: new Date("2000-01-01T00:00:00.000Z"),
	max: new Date("2100-01-01T00:00:00.000Z"),
	noInvalidDate: true,
});

const content_arb = fc.record({
	text: fc.string(),
	count: fc.integer(),
	flag: fc.boolean(),
	tags: fc.array(fc.string(), { maxLength: 2 }),
});

const pointer_arb = fc.record({
	store_id: fc.string({ minLength: 1 }),
	version: fc.string({ minLength: 1 }),
});

const observation_arb: fc.Arbitrary<Observation> = fc.record({
	id: fc.stringMatching(/^obs_[a-z0-9_-]{1,16}$/),
	type: fc.constantFrom("note", "flag", "metric"),
	source: fc.record({
		store_id: fc.string({ minLength: 1 }),
		version: fc.string({ minLength: 1 }),
		path: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
		span: fc.option(fc.record({ start: fc.nat(), end: fc.nat() }), { nil: undefined }),
	}),
	content: content_arb,
	confidence: fc.option(fc.double({ noNaN: true, noDefaultInfinity: true }), { nil: undefined }),
	observed_at: fc.option(date_arb, { nil: undefined }),
	created_at: date_arb,
	derived_from: fc.option(fc.array(pointer_arb, { maxLength: 2 }), { nil: undefined }),
	entity_key: fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
});

const row_arb = observation_arb.map(observation_to_row);

describe("property: observation row round-trip", () => {
	test("observation_to_row is the exact inverse of row_to_observation", async () => {
		await law.round_trip(row_arb, row_to_observation, observation_to_row, { numRuns: 200 });
	});
});
