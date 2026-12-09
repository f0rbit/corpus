import type { CorpusError, Result } from "./types.js";
import { err, ok } from "./types.js";

/**
 * Deterministic JSON serialisation — the canonical form digests and
 * signatures are computed over.
 *
 * Object keys are sorted recursively in code-unit order, array element
 * order is preserved, and no whitespace is emitted. Only JSON-representable
 * values are accepted: `null`, booleans, finite numbers, strings, arrays and
 * plain objects (prototype `Object.prototype` or `null`). Anything else —
 * `undefined` (including as an object value or array element), `NaN`,
 * `±Infinity`, bigint, function, symbol, `Date`, and every class instance —
 * is rejected with a `validation_error` whose message names the JSON path
 * where the value was found (e.g. `$.a[2].b`), so a hostile payload can never
 * silently disappear the way a dropping `JSON.stringify` replacer would.
 * @category Core
 * @group Bundle
 *
 * @example
 * ```ts
 * const digest_input = canonical_json({ b: 1, a: { d: 2, c: [3, 1] } })
 * // ok: '{"a":{"c":[3,1],"d":2},"b":1}'
 *
 * const rejected = canonical_json({ a: [1, 2, { b: undefined }] })
 * // err: validation_error naming the path '$.a[2].b'
 * ```
 */
export function canonical_json(value: unknown): Result<string, CorpusError> {
	return walk(value, "$");
}

const by_key = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
	a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;

const reject = (path: string, reason: string): Result<string, CorpusError> => {
	const message = `${reason} at ${path}`;
	return err({ kind: "validation_error", cause: new Error(message), message });
};

const is_plain_object = (value: object): boolean => {
	const proto = Reflect.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

const walk = (value: unknown, path: string): Result<string, CorpusError> => {
	switch (typeof value) {
		case "object": {
			if (value === null) return ok("null");
			if (Array.isArray(value)) return walk_array(value, path);
			return walk_object(value, path);
		}
		case "string":
			return ok(JSON.stringify(value));
		case "number":
			// -0 serialises as "0" via JSON.stringify — deterministic on every pass.
			return Number.isFinite(value)
				? ok(JSON.stringify(value))
				: reject(path, `${String(value)} is not a finite number`);
		case "boolean":
			return ok(value ? "true" : "false");
		case "undefined":
			return reject(path, "undefined is not valid JSON");
		case "bigint":
		case "symbol":
		case "function":
			return reject(path, `unsupported value of type ${typeof value}`);
	}
};

const walk_array = (value: readonly unknown[], path: string): Result<string, CorpusError> => {
	const members: string[] = [];
	for (let i = 0; i < value.length; i++) {
		const walked = walk(value[i], `${path}[${String(i)}]`);
		if (!walked.ok) return walked;
		members.push(walked.value);
	}
	return ok(`[${members.join(",")}]`);
};

const walk_object = (value: object, path: string): Result<string, CorpusError> => {
	if (!is_plain_object(value)) return reject(path, "not a plain object");
	const members: string[] = [];
	for (const [key, member] of Object.entries(value).toSorted(by_key)) {
		const walked = walk(member, `${path}.${key}`);
		if (!walked.ok) return walked;
		members.push(`${JSON.stringify(key)}:${walked.value}`);
	}
	return ok(`{${members.join(",")}}`);
};
