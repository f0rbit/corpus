/**
 * Unit tests for canonical_json: key-order independence, the idempotence law
 * over generated JSON values, path-naming rejections for every disallowed
 * kind, and null-prototype object acceptance.
 */

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import * as testing from "../../testing/index.js";
import { canonical_json } from "../../canonical-json.js";
import type { Result } from "../../types.js";

const unwrap = <T>(result: Result<T>): T => {
	if (!result.ok) throw new Error(`expected ok, got ${result.error.kind}`);
	return result.value;
};

const null_proto = <T extends Record<string, unknown>>(source: T): T => {
	const target: Record<string, unknown> = {};
	Reflect.setPrototypeOf(target, null);
	return Object.assign(target, source);
};

class Widget {
	value = 1;
}

describe("canonical_json", () => {
	test("key order is independent, recursively and at the top level", () => {
		const left = { b: 1, a: { d: 2, c: [3, 1] } };
		const right = { a: { c: [3, 1], d: 2 }, b: 1 };
		expect(unwrap(canonical_json(left))).toBe('{"a":{"c":[3,1],"d":2},"b":1}');
		expect(unwrap(canonical_json(left))).toBe(unwrap(canonical_json(right)));
	});

	test("keys sort in code-unit order, not locale order", () => {
		// "B" (0x42) < "a" (0x61) in code-unit order.
		expect(unwrap(canonical_json({ a: 1, B: 2 }))).toBe('{"B":2,"a":1}');
	});

	test("arrays keep element order and produce no whitespace", () => {
		expect(unwrap(canonical_json([3, 1, 2]))).toBe("[3,1,2]");
		expect(unwrap(canonical_json({ list: ["x", null, true, false, 0, -1.5] }))).toBe(
			'{"list":["x",null,true,false,0,-1.5]}',
		);
	});

	test("idempotent over generated JSON values", async () => {
		const json_value_schema = z.custom<fc.JsonValue>();
		await testing.law.idempotent(fc.jsonValue(), (value) =>
			json_value_schema.parse(JSON.parse(unwrap(canonical_json(value)))),
		);
	});

	test("-0 serialises deterministically as 0", () => {
		expect(unwrap(canonical_json(-0))).toBe("0");
	});

	test("own __proto__ data property serialises like any other key", () => {
		const value = null_proto({ a: 2 });
		Object.defineProperty(value, "__proto__", { value: 1, enumerable: true, writable: true, configurable: true });
		expect(unwrap(canonical_json(value))).toBe('{"__proto__":1,"a":2}');
	});

	const rejected: [string, unknown, string][] = [
		["undefined", undefined, "$"],
		["NaN", NaN, "$"],
		["Infinity", Infinity, "$"],
		["-Infinity", -Infinity, "$"],
		["bigint", 10n, "$"],
		["function", () => {}, "$"],
		["symbol", Symbol("x"), "$"],
		["Date", new Date(0), "$"],
		["class instance", new Widget(), "$"],
		["Map", new Map(), "$"],
		["Set", new Set(), "$"],
		["undefined as array element", [1, undefined, 2], "$[1]"],
		["undefined as object value", { a: [1, 2, { b: undefined }] }, "$.a[2].b"],
		["Date nested", { a: [1, 2, { b: new Date(0) }] }, "$.a[2].b"],
		["class instance nested", { a: [1, 2, { b: new Widget() }] }, "$.a[2].b"],
		["NaN nested", { a: { b: NaN } }, "$.a.b"],
	];

	for (const [name, value, path] of rejected) {
		test(`rejects ${name} with validation_error naming ${path}`, () => {
			const result = canonical_json(value);
			if (result.ok) throw new Error(`expected err for ${name}`);
			if (result.error.kind !== "validation_error")
				throw new Error(`expected validation_error, got ${result.error.kind}`);
			expect(result.error.message).toContain(path);
			expect(result.error.cause).toBeInstanceOf(Error);
		});
	}

	test("accepts null-prototype objects", () => {
		const value = null_proto({ a: 1, nested: null_proto({ b: 2 }) });
		expect(unwrap(canonical_json(value))).toBe('{"a":1,"nested":{"b":2}}');
	});

	test("boxed primitives and RegExp are class instances, rejected", () => {
		expect(canonical_json(new Number(1)).ok).toBe(false);
		expect(canonical_json(new String("x")).ok).toBe(false);
		expect(canonical_json(/x/).ok).toBe(false);
	});
});
