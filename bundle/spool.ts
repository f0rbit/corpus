/**
 * @module Bundle/Spool
 * @description The local-filesystem {@link BundleTransport} (AD-7): a
 * Maildir-style handoff queue at `<root>/{tmp,inbox,done,rejected}`. `send`
 * copies a built bundle into `tmp/` (dereferencing symlinks so the inbox
 * copy is self-contained, with no links back into the sender's tree) and
 * atomically renames it into `inbox/`; `ack` writes the outcome record
 * inside the bundle directory and retires the bundle with one rename into
 * `done/` or `rejected/`, so record and transition land together. One
 * consumer per spool — there is no cross-process locking. `recover_spool`
 * sweeps `tmp/` staging left by a crashed send; `prune_spool` deletes
 * expired `done/` entries by their recorded `acked_at` (never mtime).
 */

import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import { err, ok, type CorpusError, type Result } from "../types.js";
import { try_catch, try_catch_async } from "../result.js";
import { storage_error } from "../backend/errors.js";
import { canonical_json } from "../canonical-json.js";
import { bundle_id_schema, read_manifest, system_clock } from "./manifest.js";
import {
	compare_pending,
	outcome_schema,
	to_bundle_ref,
	type BundleOutcome,
	type BundleTransport,
	type PendingRef,
} from "./transport.js";
import type { BundleRef } from "./types.js";

const ACK_FILE = ".ack.json";

const is_errno = (cause: unknown, code: string): boolean =>
	cause instanceof Error && "code" in cause && typeof cause.code === "string" && cause.code === code;

const discard_staging = async (path: string): Promise<void> => {
	const removed = await try_catch_async(
		() => rm(path, { recursive: true, force: true }),
		(cause): unknown => cause,
	);
	if (!removed.ok) {
		// Best-effort sweep of our own staging dir: the actionable error
		// (cp/rename) must not be masked; recover_spool clears leftovers.
	}
};

/**
 * `stat` with ENOENT read as `"missing"`; every other failure is a
 * `storage_error` naming `op` (fs failures are never "empty" results).
 * @category Bundle
 * @group Bundle
 */
const stat_or_missing = async (path: string, op: string): Promise<Result<Stats | "missing", CorpusError>> => {
	const raw = await try_catch_async(
		() => stat(path),
		(cause): unknown => cause,
	);
	if (!raw.ok) return is_errno(raw.error, "ENOENT") ? ok("missing") : err(storage_error(op)(raw.error));
	return ok(raw.value);
};

/**
 * The `.ack.json` record the spool writes inside a bundle directory before
 * retiring it. `prune_spool` reads `acked_at` from this file — never from
 * the file's mtime, which a copy or rename can arbitrarily change.
 * @category Bundle
 * @group Bundle
 */
export const ack_record_schema = z.strictObject({ outcome: outcome_schema, acked_at: z.iso.datetime() });

/**
 * A `list_pending` walk entry: a readable pending bundle (ordered by
 * `compare_pending`) or one whose manifest could not be parsed — still
 * listed, always sorted last (drain reads it, open rejects it).
 * @category Bundle
 * @group Bundle Types
 */
type SpoolEntry = PendingRef | { ref: BundleRef; failed: true };

const order_entries = (a: SpoolEntry, b: SpoolEntry): number => {
	if ("failed" in a && "failed" in b) return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
	if ("failed" in a) return 1;
	if ("failed" in b) return -1;
	return compare_pending(a, b);
};

/**
 * The local-filesystem {@link BundleTransport} (AD-7). Directories are
 * created on demand; the spool root itself need not exist. One consumer at
 * a time — there is no cross-process locking.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const transport = create_local_spool_transport({ root: "/var/spool/corpus" })
 * const sent = await transport.send(bundle_root)
 * if (sent.ok) console.log(`pending: ${sent.value}`)
 * ```
 */
export const create_local_spool_transport = (opts: { root: string; clock?: () => Date }): BundleTransport => {
	const clock = opts.clock ?? system_clock;
	const dir_of = (sub: string, ref: string): string => join(opts.root, sub, ref);

	const already_known = async (id: string): Promise<Result<boolean, CorpusError>> => {
		for (const sub of ["inbox", "done", "rejected"]) {
			const found = await stat_or_missing(dir_of(sub, id), `spool.send.stat.${sub}`);
			if (!found.ok) return found;
			if (found.value !== "missing") return ok(true);
		}
		return ok(false);
	};

	const send = async (bundle_root: string): Promise<Result<BundleRef, CorpusError>> => {
		const manifest = await read_manifest(bundle_root);
		if (!manifest.ok) return err(manifest.error);
		const ref = to_bundle_ref(manifest.value.bundle_id);
		if (!ref.ok) return ref;
		const id = ref.value;
		const known = await already_known(id);
		if (!known.ok) return err(known.error);
		if (known.value) return ok(id);
		const made = await try_catch_async(
			() =>
				Promise.all([
					mkdir(join(opts.root, "tmp"), { recursive: true }),
					mkdir(join(opts.root, "inbox"), { recursive: true }),
				]),
			storage_error("spool.send.mkdir"),
		);
		if (!made.ok) return err(made.error);
		// dereference is deliberate: the inbox copy must be self-contained,
		// with no symlinks back into the sender's tree.
		const staging = join(opts.root, "tmp", `${id}.${crypto.randomUUID()}`);
		const copied = await try_catch_async(
			() => cp(bundle_root, staging, { recursive: true, dereference: true, errorOnExist: true, force: false }),
			storage_error("spool.send.cp"),
		);
		if (!copied.ok) return err(copied.error);
		const moved = await try_catch_async(
			() => rename(staging, dir_of("inbox", id)),
			(cause): unknown => cause,
		);
		if (!moved.ok) {
			// Another send of the same id won the rename: the inbox copy is
			// already complete, so this send is a no-op (idempotent handoff).
			const lost_race = is_errno(moved.error, "ENOTEMPTY") || is_errno(moved.error, "EEXIST");
			await discard_staging(staging);
			return lost_race ? ok(id) : err(storage_error("spool.send.rename")(moved.error));
		}
		return ok(id);
	};

	const list_pending = async (): Promise<Result<BundleRef[], CorpusError>> => {
		const read = await try_catch_async(
			() => readdir(join(opts.root, "inbox"), { withFileTypes: true }),
			(cause): unknown => cause,
		);
		if (!read.ok) {
			return is_errno(read.error, "ENOENT") ? ok([]) : err(storage_error("spool.list_pending")(read.error));
		}
		const pending: SpoolEntry[] = [];
		for (const entry of read.value) {
			if (!entry.isDirectory() || !bundle_id_schema.safeParse(entry.name).success) continue;
			const ref = to_bundle_ref(entry.name);
			if (!ref.ok) return err(ref.error);
			const manifest = await read_manifest(dir_of("inbox", entry.name));
			if (manifest.ok) {
				pending.push({ ref: ref.value, created_at: manifest.value.created_at });
			} else if (manifest.error.kind === "bundle_rejected") {
				// Unreadable manifest: still listed (drain rejects it), sorted last.
				pending.push({ ref: ref.value, failed: true });
			} else {
				return err(manifest.error);
			}
		}
		return ok(pending.toSorted(order_entries).map((entry) => entry.ref));
	};

	const locate = async (ref: BundleRef): Promise<Result<string, CorpusError>> => {
		if (!bundle_id_schema.safeParse(ref).success) return err({ kind: "bundle_not_found", ref });
		const found = await stat_or_missing(dir_of("inbox", ref), "spool.locate");
		if (!found.ok) return err(found.error);
		return found.value !== "missing" && found.value.isDirectory()
			? ok(dir_of("inbox", ref))
			: err({ kind: "bundle_not_found", ref });
	};

	const ack = async (ref: BundleRef, outcome: BundleOutcome): Promise<Result<void, CorpusError>> => {
		if (!bundle_id_schema.safeParse(ref).success) return err({ kind: "bundle_not_found", ref });
		const pending = await stat_or_missing(dir_of("inbox", ref), "spool.ack.stat");
		if (!pending.ok) return err(pending.error);
		if (pending.value !== "missing" && pending.value.isDirectory()) {
			const canonical = canonical_json({ outcome, acked_at: clock().toISOString() });
			if (!canonical.ok) return err(canonical.error);
			const written = await try_catch_async(
				() => writeFile(join(opts.root, "inbox", ref, ACK_FILE), canonical.value),
				storage_error("spool.ack.write"),
			);
			if (!written.ok) return err(written.error);
			// The .ack.json rides inside the bundle dir, so the outcome record
			// and the state transition land in one atomic rename.
			const dest_dir = join(opts.root, outcome.kind === "done" ? "done" : "rejected");
			const made = await try_catch_async(() => mkdir(dest_dir, { recursive: true }), storage_error("spool.ack.mkdir"));
			if (!made.ok) return err(made.error);
			const moved = await try_catch_async(
				() => rename(dir_of("inbox", ref), join(dest_dir, ref)),
				(cause): unknown => cause,
			);
			if (!moved.ok) return err(storage_error("spool.ack.rename")(moved.error));
			return ok(undefined);
		}
		for (const sub of ["done", "rejected"]) {
			const settled = await stat_or_missing(dir_of(sub, ref), `spool.ack.stat.${sub}`);
			if (!settled.ok) return err(settled.error);
			if (settled.value !== "missing") return ok(undefined);
		}
		return err({ kind: "bundle_not_found", ref });
	};

	return { send, list_pending, locate, ack };
};

/**
 * Startup-time sweep of `<root>/tmp/`: removes every staging entry a
 * crashed `send` left behind (send cleans its own staging on rename
 * failure; a crash before that leaves it). A missing `tmp/` directory is
 * `{ removed: 0 }`. Do not run concurrently with a live send to the same
 * spool — there is no file locking.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const swept = await recover_spool("/var/spool/corpus")
 * if (swept.ok) console.log(`removed ${swept.value.removed} staging dirs`)
 * ```
 */
export const recover_spool = async (root: string): Promise<Result<{ removed: number }, CorpusError>> => {
	const read = await try_catch_async(
		() => readdir(join(root, "tmp"), { withFileTypes: true }),
		(cause): unknown => cause,
	);
	if (!read.ok) {
		return is_errno(read.error, "ENOENT") ? ok({ removed: 0 }) : err(storage_error("spool.recover")(read.error));
	}
	let removed = 0;
	for (const entry of read.value) {
		const gone = await try_catch_async(
			() => rm(join(root, "tmp", entry.name), { recursive: true, force: true }),
			(cause): unknown => cause,
		);
		if (!gone.ok) return err(storage_error("spool.recover")(gone.error));
		removed += 1;
	}
	return ok({ removed });
};

const judge_expired = async (
	dir: string,
	now_ms: number,
	older_than_ms: number,
): Promise<Result<boolean, CorpusError>> => {
	const read = await try_catch_async(
		() => readFile(join(dir, ACK_FILE), "utf8"),
		(cause): unknown => cause,
	);
	if (!read.ok) {
		return is_errno(read.error, "ENOENT") ? ok(false) : err(storage_error("spool.prune.read")(read.error));
	}
	const parsed = try_catch(
		() => ack_record_schema.safeParse(JSON.parse(read.value)),
		(): "malformed" => "malformed",
	);
	if (!parsed.ok) return ok(false);
	if (!parsed.value.success) return ok(false);
	return ok(now_ms - Date.parse(parsed.value.data.acked_at) >= older_than_ms);
};

/**
 * Delete `done/` entries whose recorded `acked_at` is at least
 * `older_than_ms` old (explicit retention only, D10). Entries with a
 * missing or unparsable `.ack.json` are counted as `skipped` and kept —
 * retention never silently destroys an entry it cannot date. `inbox/`,
 * `rejected/` and `tmp/` are never touched.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const swept = await prune_spool({ root: "/var/spool/corpus", older_than_ms: 7 * 24 * 60 * 60 * 1000 })
 * if (swept.ok) console.log(`pruned ${swept.value.pruned}, skipped ${swept.value.skipped}`)
 * ```
 */
export const prune_spool = async (opts: {
	root: string;
	older_than_ms: number;
	clock?: () => Date;
}): Promise<Result<{ pruned: number; skipped: number }, CorpusError>> => {
	if (opts.older_than_ms < 0) {
		return err({
			kind: "invalid_config",
			message: `prune_spool: older_than_ms must be >= 0, got ${String(opts.older_than_ms)}`,
		});
	}
	const clock = opts.clock ?? system_clock;
	const read = await try_catch_async(
		() => readdir(join(opts.root, "done"), { withFileTypes: true }),
		(cause): unknown => cause,
	);
	if (!read.ok) {
		return is_errno(read.error, "ENOENT")
			? ok({ pruned: 0, skipped: 0 })
			: err(storage_error("spool.prune.read")(read.error));
	}
	const now_ms = clock().getTime();
	let pruned = 0;
	let skipped = 0;
	for (const entry of read.value) {
		const expired = await judge_expired(join(opts.root, "done", entry.name), now_ms, opts.older_than_ms);
		if (!expired.ok) return err(expired.error);
		if (!expired.value) {
			skipped += 1;
			continue;
		}
		const gone = await try_catch_async(
			() => rm(join(opts.root, "done", entry.name), { recursive: true, force: true }),
			(cause): unknown => cause,
		);
		if (!gone.ok) return err(storage_error("spool.prune.rm")(gone.error));
		pruned += 1;
	}
	return ok({ pruned, skipped });
};
