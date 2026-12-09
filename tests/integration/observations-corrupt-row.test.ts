import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { z } from "zod";
import { create_file_backend } from "../../backend/file.js";
import {
	define_observation_type,
	create_pointer,
	create_observations_client,
	create_observations_storage,
} from "../../observations/index.js";
import type { Observation, ObservationRow } from "../../observations/index.js";
import type { Backend, CorpusEvent, MetadataClient, Result } from "../../types.js";
import { ok, err } from "../../types.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

let test_dir = "";

const simple_type = define_observation_type("simple", z.object({ value: z.string() }));

function require_observations(backend: Backend): NonNullable<Backend["observations"]> {
	const observations = backend.observations;
	if (!observations) throw new Error("file backend always exposes observations");
	return observations;
}

function error_events(events: CorpusEvent[]): Extract<CorpusEvent, { type: "error" }>[] {
	return events.filter((e): e is Extract<CorpusEvent, { type: "error" }> => e.type === "error");
}

const observation_row_schema = z.object({
	id: z.string(),
	type: z.string(),
	source_store_id: z.string(),
	source_version: z.string(),
	source_path: z.string().nullable(),
	source_span_start: z.string().nullable(),
	source_span_end: z.string().nullable(),
	content: z.string(),
	confidence: z.number().nullable(),
	observed_at: z.string().nullable(),
	created_at: z.string(),
	derived_from: z.string().nullable(),
	entity_key: z.string().nullable(),
});

function make_row(overrides: Partial<ObservationRow> & Pick<ObservationRow, "id" | "content">): ObservationRow {
	return {
		type: "simple",
		source_store_id: "docs",
		source_version: "v1",
		source_path: null,
		source_span_start: null,
		source_span_end: null,
		confidence: null,
		observed_at: null,
		created_at: "2024-06-01T00:00:00.000Z",
		derived_from: null,
		entity_key: null,
		...overrides,
	};
}

describe("observations — corrupt stored row (client decode)", () => {
	beforeEach(async () => {
		test_dir = await make_tmp_dir("obs-corrupt-row");
	});

	afterEach(async () => {
		await remove_tmp_dir(test_dir);
	});

	async function seed_observation(): Promise<string> {
		const backend = create_file_backend({ base_path: test_dir });
		const put = await require_observations(backend).put(simple_type, {
			source: create_pointer("docs", "v1"),
			content: { value: "a" },
		});
		if (!put.ok) throw new Error(`seed: observations.put failed (${put.error.kind})`);
		return put.value.id;
	}

	it("query emits an error event and ends instead of throwing", async () => {
		const healthy_id = await seed_observation();
		const obs_path = join(test_dir, "_observations.json");

		// Keep the file valid JSON but corrupt ONE row's content (simulates a hand-edit).
		const rows: ObservationRow[] = observation_row_schema.array().parse(JSON.parse(await readFile(obs_path, "utf8")));
		const corrupt_row = make_row({ id: "obs_corrupt", content: "{not json", created_at: "2024-06-02T00:00:00.000Z" });
		await writeFile(obs_path, JSON.stringify([corrupt_row, ...rows]));

		const events: CorpusEvent[] = [];
		const backend = create_file_backend({ base_path: test_dir, on_event: (e) => events.push(e) });
		const collected: Observation[] = [];
		for await (const obs of require_observations(backend).query()) collected.push(obs);

		expect(collected.map((o) => o.id)).toEqual([healthy_id]);
		const errors = error_events(events);
		expect(errors).toHaveLength(1);
		if (errors[0]?.error.kind === "storage_error") expect(errors[0].error.operation).toBe("observations.query");
	});

	it("get returns an err Result for a row whose content is not JSON", async () => {
		await seed_observation();
		const obs_path = join(test_dir, "_observations.json");
		const rows: ObservationRow[] = observation_row_schema.array().parse(JSON.parse(await readFile(obs_path, "utf8")));
		await writeFile(obs_path, JSON.stringify(rows.map((r) => ({ ...r, content: "{not json" }))));

		const backend = create_file_backend({ base_path: test_dir });
		const got = await require_observations(backend).get(rows[0]!.id);

		expect(got.ok).toBe(false);
		if (!got.ok) {
			expect(got.error.kind).toBe("storage_error");
			if (got.error.kind === "storage_error") expect(got.error.operation).toBe("observations.get");
		}
	});

	it("a row with an unparsable created_at is an error event, not an Invalid Date", async () => {
		await seed_observation();
		const obs_path = join(test_dir, "_observations.json");
		const rows: ObservationRow[] = observation_row_schema.array().parse(JSON.parse(await readFile(obs_path, "utf8")));
		const bad_row = make_row({ id: "obs_bad_date", content: JSON.stringify({ value: "x" }), created_at: "garbage" });
		await writeFile(obs_path, JSON.stringify([bad_row, ...rows]));

		const events: CorpusEvent[] = [];
		const backend = create_file_backend({ base_path: test_dir, on_event: (e) => events.push(e) });
		const collected: string[] = [];
		for await (const obs of require_observations(backend).query()) collected.push(obs.id);
		expect(collected).not.toContain("obs_bad_date");
		expect(error_events(events)).toHaveLength(1);

		const got = await require_observations(backend).get("obs_bad_date");
		expect(got.ok).toBe(false);
	});

	it("healthy rows and healthy stores are unaffected", async () => {
		await seed_observation();
		const backend = create_file_backend({ base_path: test_dir });

		const put = await require_observations(backend).put(simple_type, {
			source: create_pointer("docs", "v1"),
			content: { value: "b" },
		});
		expect(put.ok).toBe(true);

		const got = await require_observations(backend).get(put.ok ? put.value.id : "");
		expect(got.ok).toBe(true);
		if (got.ok) expect(got.value.content).toEqual({ value: "b" });

		const listed: string[] = [];
		for await (const obs of require_observations(backend).query()) listed.push(obs.id);
		expect(listed).toHaveLength(2);
	});

	it("the client decode guard applies to every backend sharing the client (fake storage)", async () => {
		const corrupt_row = make_row({ id: "obs_bad", content: "{not json" });
		const healthy_row = make_row({ id: "obs_good", content: JSON.stringify({ value: "ok" }) });

		const rows: ObservationRow[] = [corrupt_row, healthy_row];
		const storage = create_observations_storage({
			get_all: async () => rows,
			set_all: async () => undefined,
			get_one: async (id) => rows.find((r) => r.id === id) ?? null,
			add_one: async (row) => {
				rows.push(row);
				return ok(undefined);
			},
			remove_one: async () => ok(false),
		});
		const metadata_stub = {
			get: async () => err({ kind: "not_found", store_id: "docs", version: "v1" }),
			get_latest: async () => err({ kind: "not_found", store_id: "docs", version: "latest" }),
		} as unknown as MetadataClient;

		const events: CorpusEvent[] = [];
		const observations = create_observations_client(storage, metadata_stub, (e) => events.push(e));

		const collected: string[] = [];
		for await (const obs of observations.query()) collected.push(obs.id);
		expect(collected).toEqual(["obs_good"]);
		const errors = error_events(events);
		expect(errors).toHaveLength(1);
		if (errors[0]?.error.kind === "storage_error") expect(errors[0].error.operation).toBe("observations.query");

		const got_bad: Result<unknown, { kind: string }> = await observations.get("obs_bad");
		expect(got_bad.ok).toBe(false);
		if (!got_bad.ok) expect(got_bad.error.kind).toBe("storage_error");

		const got_good = await observations.get("obs_good");
		expect(got_good.ok).toBe(true);
	});
});
