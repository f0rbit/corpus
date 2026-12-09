/**
 * `drain()` against bundled-content corruption (regression guard for
 * `classify_bundle_read`): a malformed `_meta.json` inside a bundle must ack
 * `rejected` so the queue advances to the next good bundle, while a
 * chmod-000 `_meta.json` (a genuine filesystem error) stays pending with
 * nothing acked — the bundle is retried, never retired.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { create_memory_backend } from "../../backend/memory.js";
import { build_bundle } from "../../bundle/build.js";
import { drain } from "../../bundle/drain.js";
import { open_bundle } from "../../bundle/open.js";
import { create_memory_transport, type MemoryTransport } from "../../bundle/memory-transport.js";
import type { VerifiedBundle } from "../../bundle/types.js";
import {
	binary_codec,
	create_corpus,
	define_store,
	err,
	ok,
	type Backend,
	type CorpusError,
	type Result,
} from "../../index.js";
import { store_meta_path, write_fixture_bundle } from "../support/bundle-fixture.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const meta_schema = z.strictObject({});
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

// Root bypasses file permissions, so chmod 000 would not make a file
// unreadable there — those cases run only for normal users.
const running_as_root = process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() === 0;

const unwrap = <T, E>(label: string, result: Result<T, E>): T => {
	if (result.ok) return result.value;
	throw new Error(`${label}: expected ok, got ${JSON.stringify(result.error)}`);
};

const unwrap_err = <T, E>(label: string, result: Result<T, E>): E => {
	if (!result.ok) return result.error;
	throw new Error(`${label}: expected an error, got ok`);
};

const fill_docs = (staging: Backend): Promise<Result<unknown, CorpusError>> => {
	const corpus = create_corpus().with_backend(staging).with_store(define_store("docs", binary_codec())).build();
	return corpus.transaction(async (tx) => {
		const put = await tx.put(corpus.stores.docs, enc("good-doc"));
		if (!put.ok) return err(put.error);
		return ok(undefined);
	});
};

const make_good_bundle = async (root: string): Promise<VerifiedBundle<unknown>> => {
	const built = unwrap(
		"build_bundle good-1",
		await build_bundle({
			root,
			meta_schema,
			meta: {},
			fill: fill_docs,
			clock: () => new Date("2026-01-02T00:00:00.000Z"),
			bundle_id: "good-1",
		}),
	);
	return unwrap("open_bundle good-1", await open_bundle(built.root, { meta_schema }));
};

const pending_refs = async (transport: MemoryTransport): Promise<string[]> =>
	unwrap("list_pending", await transport.list_pending()).map(String);

const versions_of = async (backend: Backend, store_id: string): Promise<string[]> => {
	const out: string[] = [];
	for await (const meta of backend.metadata.list(store_id)) out.push(meta.version);
	return out.toSorted();
};

let tmp = "";

beforeEach(async () => {
	tmp = await make_tmp_dir("bundle-drain-corruption");
});

afterEach(async () => {
	await remove_tmp_dir(tmp);
});

describe("drain: bundled-content corruption", () => {
	it("acks a bundle with malformed _meta.json rejected (digest_mismatch) and applies the next good bundle", async () => {
		const bad_dir = join(tmp, "bad");
		await write_fixture_bundle(bad_dir, { snapshots: [{ store_id: "docs", value: enc("payload") }] });
		await writeFile(store_meta_path(bad_dir, "docs"), "{corrupt");
		const good = await make_good_bundle(join(tmp, "good"));
		const transport = create_memory_transport();
		const bad_ref = unwrap("send bad", await transport.send(bad_dir));
		const good_ref = unwrap("send good", await transport.send(good.root));
		const dest = create_memory_backend();

		const summary = unwrap("drain", await drain(transport, dest, { open: { meta_schema } }));

		expect(summary.rejected.map((entry) => String(entry.ref))).toEqual([String(bad_ref)]);
		expect(summary.rejected[0]?.reason).toBe("digest_mismatch");
		expect(summary.applied.map((entry) => String(entry.ref))).toEqual([String(good_ref)]);

		const bad_outcome = transport.acked.get(bad_ref);
		if (!bad_outcome || bad_outcome.kind !== "rejected") {
			throw new Error(`expected a rejected outcome for ${String(bad_ref)}, got ${JSON.stringify(bad_outcome)}`);
		}
		expect(bad_outcome.reason).toBe("digest_mismatch");
		expect(bad_outcome.message).toContain("bundled store metadata is unreadable or corrupt");
		expect(transport.acked.get(good_ref)).toEqual({ kind: "done" });
		expect(await pending_refs(transport)).toEqual([]);

		expect(await versions_of(dest, "docs")).toEqual(await versions_of(good.backend, "docs"));
	});

	it.skipIf(running_as_root)(
		"leaves a chmod-000 _meta.json bundle pending with nothing acked (transient storage_error)",
		async () => {
			const dir = join(tmp, "locked");
			await write_fixture_bundle(dir, { snapshots: [{ store_id: "docs", value: enc("payload") }] });
			await chmod(store_meta_path(dir, "docs"), 0o000);
			const transport = create_memory_transport();
			const ref = unwrap("send", await transport.send(dir));
			const dest = create_memory_backend();

			const failed = unwrap_err("drain", await drain(transport, dest, { open: { meta_schema } }));

			expect(failed.kind).toBe("storage_error");
			if (failed.kind === "storage_error") expect(failed.operation).toBe("metadata.list_stores");
			expect(transport.acked.size).toBe(0);
			expect(await pending_refs(transport)).toEqual([String(ref)]);
		},
	);
});
