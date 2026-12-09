import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { open_bundle } from "../../bundle/open.js";
import { ack_record_schema, create_local_spool_transport, prune_spool, recover_spool } from "../../bundle/spool.js";
import { to_bundle_ref } from "../../bundle/transport.js";
import { compute_hash } from "../../utils.js";
import { write_fixture_bundle } from "../support/bundle-fixture.js";
import { make_empty_bundle, unwrap, unwrap_err } from "../support/transport-contract.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const DAY_MS = 24 * 60 * 60 * 1000;

const expect_storage_error = (label: string, error: ReturnType<typeof unwrap_err>, operation: string): void => {
	expect(error.kind).toBe("storage_error");
	if (error.kind === "storage_error") expect(error.operation).toBe(operation);
};

/** Deterministic content fingerprint of a directory tree (dirs by path, files by path+hash). */
const tree_digest = async (dir: string): Promise<string> => {
	const lines: string[] = [];
	const walk = async (current: string, prefix: string): Promise<void> => {
		const entries = await readdir(current, { withFileTypes: true });
		for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
			if (entry.isDirectory()) {
				lines.push(`d ${rel}`);
				await walk(join(current, entry.name), rel);
			} else {
				lines.push(`f ${rel} ${await compute_hash(new Uint8Array(await readFile(join(current, entry.name))))}`);
			}
		}
	};
	await walk(dir, "");
	return lines.join("\n");
};

const write_done_entry = async (root: string, id: string, acked_at: string): Promise<void> => {
	await mkdir(join(root, "done", id), { recursive: true });
	await writeFile(join(root, "done", id, ".ack.json"), JSON.stringify({ outcome: { kind: "done" }, acked_at }));
};

const read_ack_record = async (path: string) => {
	const parsed = ack_record_schema.safeParse(JSON.parse(await readFile(path, "utf8")));
	expect(parsed.success).toBe(true);
	if (!parsed.success) throw new Error(`${path}: expected a valid ack record`);
	return parsed.data;
};

describe("local spool crash states", () => {
	let root = "";
	let bundles = "";
	let transport: ReturnType<typeof create_local_spool_transport>;

	beforeEach(async () => {
		root = await make_tmp_dir("bundle-spool");
		bundles = await make_tmp_dir("bundle-spool-src");
		transport = create_local_spool_transport({ root });
	});

	afterEach(async () => {
		await remove_tmp_dir(root);
		await remove_tmp_dir(bundles);
	});

	test("a leftover tmp entry is never listed; recover_spool removes it exactly once", async () => {
		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		const ref = unwrap("send", await transport.send(src));
		await mkdir(join(root, "tmp", "x.nonce-1"), { recursive: true });
		await writeFile(join(root, "tmp", "x.nonce-1", "partial.bin"), "half-copied");

		expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual([String(ref)]);

		expect(await recover_spool(root)).toEqual({ ok: true, value: { removed: 1 } });
		expect(await readdir(join(root, "tmp"))).toEqual([]);
		expect(await recover_spool(root)).toEqual({ ok: true, value: { removed: 0 } });
	});

	test("recover_spool and prune_spool on a spool with no tmp/done dirs report zero", async () => {
		const fresh = join(bundles, "fresh-spool");
		await mkdir(fresh);
		expect(await recover_spool(fresh)).toEqual({ ok: true, value: { removed: 0 } });
		expect(await prune_spool({ root: fresh, older_than_ms: 0 })).toEqual({
			ok: true,
			value: { pruned: 0, skipped: 0 },
		});
	});

	test("an inbox bundle with a stale .ack.json stays pending and verifies on its locate path", async () => {
		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		const ref = unwrap("send", await transport.send(src));
		await writeFile(
			join(root, "inbox", "b1", ".ack.json"),
			JSON.stringify({ outcome: { kind: "done" }, acked_at: "2026-01-01T00:00:00.000Z" }),
		);

		expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual([String(ref)]);
		const located = unwrap("locate", await transport.locate(ref));
		const opened = await open_bundle(located, { meta_schema: z.strictObject({}) });
		expect(opened.ok).toBe(true);
	});

	test("ack records round-trip through ack_record_schema and keep the first outcome", async () => {
		const done_src = join(bundles, "b1");
		const rejected_src = join(bundles, "b2");
		await make_empty_bundle(done_src, "b1", "2026-01-01T02:00:00.000Z");
		await make_empty_bundle(rejected_src, "b2", "2026-01-01T02:00:00.000Z");
		const done_ref = unwrap("send b1", await transport.send(done_src));
		const rejected_ref = unwrap("send b2", await transport.send(rejected_src));

		unwrap("ack done", await transport.ack(done_ref, { kind: "done" }));
		const done_record = await read_ack_record(join(root, "done", "b1", ".ack.json"));
		expect(done_record.outcome).toEqual({ kind: "done" });
		expect(Number.isNaN(Date.parse(done_record.acked_at))).toBe(false);

		unwrap(
			"ack rejected",
			await transport.ack(rejected_ref, { kind: "rejected", reason: "digest_mismatch", message: "bad bundle" }),
		);
		const record = await read_ack_record(join(root, "rejected", "b2", ".ack.json"));
		expect(record.outcome).toEqual({ kind: "rejected", reason: "digest_mismatch", message: "bad bundle" });
		expect(Number.isNaN(Date.parse(record.acked_at))).toBe(false);

		unwrap(
			"second ack on the done bundle",
			await transport.ack(done_ref, { kind: "rejected", reason: "manifest_invalid", message: "late second ack" }),
		);
		expect((await read_ack_record(join(root, "done", "b1", ".ack.json"))).outcome).toEqual({ kind: "done" });
	});

	test("send dereferences symlinks: the inbox copy is self-contained", async () => {
		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		const outside = join(bundles, "outside.txt");
		await writeFile(outside, "outside-bytes");
		await symlink("../outside.txt", join(src, "link.txt"));

		const ref = unwrap("send", await transport.send(src));
		const located = unwrap("locate", await transport.locate(ref));
		const link = await lstat(join(located, "link.txt"));
		expect(link.isSymbolicLink()).toBe(false);
		expect(link.isFile()).toBe(true);
		expect(await readFile(join(located, "link.txt"), "utf8")).toBe("outside-bytes");

		await rm(outside);
		expect(await readFile(join(located, "link.txt"), "utf8")).toBe("outside-bytes");
		const opened = await open_bundle(located, { meta_schema: z.strictObject({}) });
		expect(opened.ok).toBe(true);
	});

	test("send leaves the source bundle untouched (byte-compare)", async () => {
		const src = join(bundles, "src");
		await write_fixture_bundle(src, { snapshots: [{ store_id: "posts", value: utf8("hi") }] });
		const before = await tree_digest(src);

		unwrap("send", await transport.send(src));

		expect(await tree_digest(src)).toBe(before);
	});

	test("prune_spool removes exactly the expired done entries by acked_at and touches nothing else", async () => {
		const now = Date.parse("2026-06-15T00:00:00.000Z");
		await write_done_entry(root, "d10", new Date(now - 10 * DAY_MS).toISOString());
		await write_done_entry(root, "d5", new Date(now - 5 * DAY_MS).toISOString());
		await write_done_entry(root, "d1", new Date(now - 1 * DAY_MS).toISOString());
		await mkdir(join(root, "done", "dbad"), { recursive: true });
		await writeFile(join(root, "done", "dbad", ".ack.json"), "not json");
		await mkdir(join(root, "done", "dnone"), { recursive: true });
		await writeFile(join(root, "done", "dnone", "filler"), "no ack record");
		await mkdir(join(root, "inbox", "keep"), { recursive: true });
		await writeFile(join(root, "inbox", "keep", "bundle.bin"), "pending");
		await mkdir(join(root, "rejected", "r1-keep"), { recursive: true });
		await writeFile(
			join(root, "rejected", "r1-keep", ".ack.json"),
			JSON.stringify({ outcome: { kind: "done" }, acked_at: new Date(now - 10 * DAY_MS).toISOString() }),
		);
		await mkdir(join(root, "tmp"), { recursive: true });
		await writeFile(join(root, "tmp", "leftover"), "staging");

		expect(await prune_spool({ root, older_than_ms: 4 * DAY_MS, clock: () => new Date(now) })).toEqual({
			ok: true,
			value: { pruned: 2, skipped: 3 },
		});

		expect((await readdir(join(root, "done"))).toSorted()).toEqual(["d1", "dbad", "dnone"]);
		expect(await readdir(join(root, "inbox", "keep"))).toEqual(["bundle.bin"]);
		expect(await readdir(join(root, "rejected", "r1-keep"))).toEqual([".ack.json"]);
		expect(await readFile(join(root, "tmp", "leftover"), "utf8")).toBe("staging");
	});

	test("prune_spool rejects a negative older_than_ms and keeps every entry", async () => {
		const now = Date.parse("2026-06-15T00:00:00.000Z");
		await write_done_entry(root, "d1", new Date(now - 10 * DAY_MS).toISOString());
		const error = unwrap_err("prune negative", await prune_spool({ root, older_than_ms: -1 }));
		expect(error.kind).toBe("invalid_config");
		expect(await readdir(join(root, "done"))).toEqual(["d1"]);
	});

	test("an inbox that is a regular file is a storage_error, never an empty list", async () => {
		const broken = join(bundles, "broken-spool");
		await mkdir(broken);
		const broken_transport = create_local_spool_transport({ root: broken });
		await writeFile(join(broken, "inbox"), "junk");

		expect_storage_error(
			"list_pending",
			unwrap_err("list_pending", await broken_transport.list_pending()),
			"spool.list_pending",
		);

		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		expect_storage_error("send", unwrap_err("send", await broken_transport.send(src)), "spool.send.stat.inbox");
	});

	test("a failed ack rename leaves the bundle pending with its outcome record discarded", async () => {
		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		const ref = unwrap("send", await transport.send(src));
		await mkdir(join(root, "done"));
		await writeFile(join(root, "done", "b1"), "junk");

		expect_storage_error("ack", unwrap_err("ack", await transport.ack(ref, { kind: "done" })), "spool.ack.rename");
		expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual([String(ref)]);
	});

	test("list_pending keeps an unreadable-manifest inbox entry, sorted last", async () => {
		const src = join(bundles, "aaa");
		await make_empty_bundle(src, "aaa", "2026-01-01T01:00:00.000Z");
		unwrap("send aaa", await transport.send(src));
		await mkdir(join(root, "inbox", "zzz"), { recursive: true });
		await writeFile(join(root, "inbox", "zzz", "manifest.json"), "{ junk");

		expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual(["aaa", "zzz"]);

		const zzz = unwrap("to_bundle_ref zzz", to_bundle_ref("zzz"));
		unwrap(
			"ack zzz rejected",
			await transport.ack(zzz, { kind: "rejected", reason: "manifest_invalid", message: "unreadable manifest" }),
		);
		expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual(["aaa"]);
		expect((await read_ack_record(join(root, "rejected", "zzz", ".ack.json"))).outcome).toEqual({
			kind: "rejected",
			reason: "manifest_invalid",
			message: "unreadable manifest",
		});
	});

	test("concurrent sends of the same bundle are idempotent and leave no tmp leftovers", async () => {
		const src = join(bundles, "b1");
		await make_empty_bundle(src, "b1", "2026-01-01T02:00:00.000Z");
		const results = await Promise.all([transport.send(src), transport.send(src)]);

		for (const result of results) {
			expect(String(unwrap("concurrent send", result))).toBe("b1");
		}
		expect(unwrap("list_pending", await transport.list_pending()).map(String)).toEqual(["b1"]);
		expect(await recover_spool(root)).toEqual({ ok: true, value: { removed: 0 } });
	});
});
