import { describe, it, expect } from "bun:test";
import { raw_snapshot_meta_schema, parse_snapshot_meta } from "../../utils.js";

const base = { store_id: "s", version: "v1", data_key: "s/h" };

describe("raw_snapshot_meta_schema timestamps", () => {
	it("accepts ISO strings and Dates", () => {
		const parsed = raw_snapshot_meta_schema.parse({
			...base,
			created_at: "2024-06-01T00:00:00.000Z",
			invoked_at: new Date("2024-06-02T00:00:00.000Z"),
		});
		expect(parse_snapshot_meta(parsed).created_at.toISOString()).toBe("2024-06-01T00:00:00.000Z");
	});

	it("rejects an unparsable created_at", () => {
		expect(raw_snapshot_meta_schema.safeParse({ ...base, created_at: "not-a-date" }).success).toBe(false);
	});

	it("rejects an unparsable invoked_at", () => {
		const result = raw_snapshot_meta_schema.safeParse({
			...base,
			created_at: "2024-06-01T00:00:00.000Z",
			invoked_at: "2024-13-99",
		});
		expect(result.success).toBe(false);
	});

	it("rejects an Invalid Date instance", () => {
		expect(raw_snapshot_meta_schema.safeParse({ ...base, created_at: new Date("x") }).success).toBe(false);
	});
});
