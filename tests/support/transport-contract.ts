/**
 * Shared contract suite for bundle transports (AD-7, phase 3). Every
 * transport implementation runs the identical suite from its own test
 * file — the suite never branches on the implementation, so the memory
 * transport and the local spool are pinned to the same behaviour.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { build_bundle } from "../../bundle/build.js";
import { MANIFEST_FILE } from "../../bundle/manifest.js";
import { open_bundle } from "../../bundle/open.js";
import { to_bundle_ref, type BundleTransport } from "../../bundle/transport.js";
import type { BuiltBundle } from "../../bundle/types.js";
import { ok, type BundleRejectReason, type CorpusError, type Result } from "../../types.js";
import { edit_json, manifest_path } from "./bundle-fixture.js";
import { make_tmp_dir, remove_tmp_dir } from "./tmp.js";

/** What a transport factory hands the suite: the SUT plus per-test cleanup. */
export type TransportSetup = {
	transport: BundleTransport;
	cleanup: () => Promise<void>;
};

const unwrap = <T>(label: string, result: Result<T, CorpusError>): T => {
	expect(result.ok).toBe(true);
	if (!result.ok) throw new Error(`${label}: expected ok, got ${result.error.kind}`);
	return result.value;
};

export { unwrap, unwrap_err, reason_of };

const unwrap_err = <T>(label: string, result: Result<T, CorpusError>): CorpusError => {
	expect(result.ok).toBe(false);
	if (result.ok) throw new Error(`${label}: expected error`);
	return result.error;
};

const reason_of = (error: CorpusError, label: string): BundleRejectReason => {
	expect(error.kind).toBe("bundle_rejected");
	if (error.kind !== "bundle_rejected") throw new Error(`${label}: expected bundle_rejected`);
	return error.reason;
};

/**
 * Build an empty bundle at `root` through the real `build_bundle` with a
 * fixed clock, so ordering tests can pin the manifest's `created_at`.
 * The returned `Result` is unwrapped with an expect plus an unreachable
 * throw (test-support helpers surface setup failures loudly; they do not
 * return Results).
 */
export const make_empty_bundle = async (
	root: string,
	bundle_id: string,
	created_at: string,
): Promise<BuiltBundle<unknown>> => {
	const built = await build_bundle({
		root,
		meta_schema: z.strictObject({}),
		meta: {},
		fill: async () => ok(undefined),
		clock: () => new Date(created_at),
		bundle_id,
	});
	expect(built.ok).toBe(true);
	if (!built.ok) throw new Error(`make_empty_bundle(${bundle_id}): build failed: ${built.error.kind}`);
	return built.value;
};

/**
 * Run the transport contract against `make()`'s transport. `make` is called
 * once per test (fresh transport per test); bundle fixtures live in a
 * per-test `make_tmp_dir` that is removed alongside the factory's cleanup.
 */
export const run_transport_contract_tests = (name: string, make: () => Promise<TransportSetup>): void => {
	describe(`bundle transport contract (${name})`, () => {
		let transport: BundleTransport;
		let cleanup: () => Promise<void>;
		let bundles = "";

		beforeEach(async () => {
			const setup = await make();
			transport = setup.transport;
			cleanup = setup.cleanup;
			bundles = await make_tmp_dir(`transport-${name}`);
		});

		afterEach(async () => {
			await remove_tmp_dir(bundles);
			await cleanup();
		});

		test("a fresh transport has an empty pending queue", async () => {
			expect(unwrap("list_pending", await transport.list_pending())).toEqual([]);
		});

		test("send returns the manifest bundle_id, pends it, and locate resolves an openable bundle", async () => {
			const root = join(bundles, "b1");
			await make_empty_bundle(root, "b1", "2026-01-01T02:00:00.000Z");
			const ref = unwrap("send", await transport.send(root));
			expect(String(ref)).toBe("b1");
			expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual(["b1"]);
			const located = unwrap("locate", await transport.locate(ref));
			const opened = await open_bundle(located, { meta_schema: z.strictObject({}) });
			expect(opened.ok).toBe(true);
		});

		test("re-sending the same root is idempotent: same ref, one pending entry", async () => {
			const root = join(bundles, "b1");
			await make_empty_bundle(root, "b1", "2026-01-01T02:00:00.000Z");
			const first = unwrap("send", await transport.send(root));
			const second = unwrap("re-send", await transport.send(root));
			expect(second).toBe(first);
			expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual(["b1"]);
		});

		test("list_pending sorts by created_at then ref", async () => {
			const order: readonly (readonly [string, string])[] = [
				["b", "2026-01-01T02:00:00.000Z"],
				["z", "2026-01-01T01:00:00.000Z"],
				["a", "2026-01-01T01:00:00.000Z"],
			];
			for (const [id, at] of order) {
				const root = join(bundles, id);
				await make_empty_bundle(root, id, at);
				unwrap(`send ${id}`, await transport.send(root));
			}
			expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual(["a", "z", "b"]);
		});

		test("ack(done) retires the ref: locate fails, ack is idempotent, re-send does not re-pend", async () => {
			const root = join(bundles, "b1");
			await make_empty_bundle(root, "b1", "2026-01-01T02:00:00.000Z");
			const ref = unwrap("send", await transport.send(root));
			unwrap("ack done", await transport.ack(ref, { kind: "done" }));
			expect(unwrap("list_pending", await transport.list_pending())).toEqual([]);
			expect(unwrap_err("locate acked", await transport.locate(ref)).kind).toBe("bundle_not_found");
			unwrap(
				"second ack (rejected outcome)",
				await transport.ack(ref, { kind: "rejected", reason: "digest_mismatch", message: "late second ack" }),
			);
			unwrap("re-send acked root", await transport.send(root));
			expect(unwrap("list_pending after re-send", await transport.list_pending())).toEqual([]);
		});

		test("ack(rejected) retires the ref", async () => {
			const root = join(bundles, "b2");
			await make_empty_bundle(root, "b2", "2026-01-01T02:00:00.000Z");
			const ref = unwrap("send", await transport.send(root));
			unwrap(
				"ack rejected",
				await transport.ack(ref, { kind: "rejected", reason: "digest_mismatch", message: "bad bundle" }),
			);
			expect(unwrap("list_pending", await transport.list_pending())).toEqual([]);
			expect(unwrap_err("locate rejected", await transport.locate(ref)).kind).toBe("bundle_not_found");
		});

		test("unknown and invalid refs are bundle_not_found, never a path effect", async () => {
			const ref = unwrap("to_bundle_ref", to_bundle_ref("nope"));
			expect(unwrap_err("locate unknown", await transport.locate(ref)).kind).toBe("bundle_not_found");
			expect(unwrap_err("ack unknown", await transport.ack(ref, { kind: "done" })).kind).toBe("bundle_not_found");
			const traversal = to_bundle_ref("../x");
			expect(traversal.ok).toBe(false);
			if (traversal.ok) throw new Error("expected ../x to fail bundle_id_schema");
			expect(traversal.error).toEqual({ kind: "bundle_not_found", ref: "../x" });
		});

		test("send rejects missing, unreadable, malformed and traversal-id bundles", async () => {
			const ghost = unwrap_err("send nonexistent path", await transport.send(join(bundles, "ghost")));
			expect(reason_of(ghost, "nonexistent path")).toBe("manifest_missing");

			const bare = join(bundles, "bare");
			await mkdir(bare);
			const bare_error = unwrap_err("send bare dir", await transport.send(bare));
			expect(reason_of(bare_error, "bare dir")).toBe("manifest_missing");

			const broken = join(bundles, "broken");
			await mkdir(broken);
			await writeFile(join(broken, MANIFEST_FILE), "{not json", "utf8");
			const broken_error = unwrap_err("send broken manifest", await transport.send(broken));
			expect(reason_of(broken_error, "broken manifest")).toBe("manifest_invalid");

			const locked = join(bundles, "locked");
			await mkdir(locked);
			const locked_manifest = join(locked, MANIFEST_FILE);
			await writeFile(locked_manifest, "{not json", "utf8");
			// Mode 000 exercises the unreadable branch where the sandbox honours
			// it; where it does not, the malformed-JSON branch fires instead —
			// both map to manifest_invalid, so the assertion holds either way.
			await chmod(locked_manifest, 0o000);
			const locked_error = unwrap_err("send unreadable manifest", await transport.send(locked));
			expect(reason_of(locked_error, "unreadable manifest")).toBe("manifest_invalid");

			const hostile = join(bundles, "hostile");
			await make_empty_bundle(hostile, "hostile", "2026-01-01T02:00:00.000Z");
			await edit_json(manifest_path(hostile), (doc) => {
				if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
					throw new Error("hostile manifest fixture: expected a JSON object");
				}
				return { ...doc, bundle_id: "../x" };
			});
			const hostile_error = unwrap_err("send traversal bundle_id", await transport.send(hostile));
			expect(reason_of(hostile_error, "traversal bundle_id")).toBe("manifest_invalid");
		});
	});
};
