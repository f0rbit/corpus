import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { create_memory_transport, type MemoryTransport } from "../../bundle/memory-transport.js";
import { make_empty_bundle, run_transport_contract_tests, unwrap } from "../support/transport-contract.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

run_transport_contract_tests("memory", async () => ({ transport: create_memory_transport(), cleanup: async () => {} }));

describe("memory transport specifics", () => {
	let transport: MemoryTransport;
	let bundles = "";

	beforeEach(() => {
		transport = create_memory_transport();
	});

	afterEach(async () => {
		await remove_tmp_dir(bundles);
	});

	test("send does not copy: locate returns the exact root handed to send", async () => {
		bundles = await make_tmp_dir("transport-memory");
		const root = join(bundles, "b1");
		await make_empty_bundle(root, "b1", "2026-01-01T02:00:00.000Z");
		const ref = unwrap("send", await transport.send(root));
		expect(unwrap("locate", await transport.locate(ref))).toBe(root);
	});

	test("acked exposes outcomes and keeps the first outcome", async () => {
		bundles = await make_tmp_dir("transport-memory");
		const root_a = join(bundles, "b1");
		const root_b = join(bundles, "b2");
		await make_empty_bundle(root_a, "b1", "2026-01-01T02:00:00.000Z");
		await make_empty_bundle(root_b, "b2", "2026-01-01T01:00:00.000Z");
		const ref_a = unwrap("send a", await transport.send(root_a));
		const ref_b = unwrap("send b", await transport.send(root_b));

		unwrap("ack done", await transport.ack(ref_a, { kind: "done" }));
		expect(transport.acked.get(ref_a)).toEqual({ kind: "done" });
		unwrap(
			"ack rejected",
			await transport.ack(ref_b, { kind: "rejected", reason: "digest_mismatch", message: "bad bundle" }),
		);
		expect(transport.acked.get(ref_b)).toEqual({ kind: "rejected", reason: "digest_mismatch", message: "bad bundle" });

		unwrap("second ack on an acked ref", await transport.ack(ref_b, { kind: "done" }));
		expect(transport.acked.get(ref_b)).toEqual({
			kind: "rejected",
			reason: "digest_mismatch",
			message: "bad bundle",
		});
	});
});
