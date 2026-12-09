import { beforeEach, afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { open_bundle } from "../../bundle/open.js";
import { create_local_spool_transport } from "../../bundle/spool.js";
import { make_empty_bundle, run_transport_contract_tests, unwrap } from "../support/transport-contract.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

run_transport_contract_tests("local-spool", async () => {
	const root = await make_tmp_dir("spool-contract");
	return {
		transport: create_local_spool_transport({ root }),
		cleanup: async () => {
			await remove_tmp_dir(root);
		},
	};
});

describe("local spool specifics", () => {
	let root = "";
	let bundles = "";
	let transport: ReturnType<typeof create_local_spool_transport>;

	beforeEach(async () => {
		root = await make_tmp_dir("spool");
		bundles = await make_tmp_dir("spool-bundles");
		transport = create_local_spool_transport({ root });
	});

	afterEach(async () => {
		await remove_tmp_dir(root);
		await remove_tmp_dir(bundles);
	});

	test("send copies: locate resolves the inbox copy and it verifies after the source is deleted", async () => {
		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		const ref = unwrap("send", await transport.send(src));
		await rm(src, { recursive: true, force: true });
		const located = unwrap("locate", await transport.locate(ref));
		expect(located.startsWith(root)).toBe(true);
		const opened = await open_bundle(located, { meta_schema: z.strictObject({}) });
		expect(opened.ok).toBe(true);
	});
});
