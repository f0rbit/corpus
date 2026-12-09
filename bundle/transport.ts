/**
 * @module Bundle/Transport
 * @description The bundle handoff port (AD-7). A transport owns a queue of
 * pending bundles: `send` admits a built bundle root, `list_pending` orders
 * the queue, `locate` resolves a pending ref to its bundle directory (for
 * `open_bundle`), and `ack` retires a ref with an outcome. The contract
 * every implementation must keep is documented on {@link BundleTransport};
 * the shared suite at `tests/support/transport-contract.ts` pins it.
 */

import { z } from "zod/v4";
import { BUNDLE_REJECT_REASONS, err, ok, type BundleRejectReason, type CorpusError, type Result } from "../types.js";
import { bundle_id_schema } from "./manifest.js";
import type { BundleRef } from "./types.js";

/**
 * How a bundle's handoff ended. `done` means the bundle was applied (or
 * otherwise accepted); `rejected` carries one of `BUNDLE_REJECT_REASONS`
 * plus a human-readable message.
 * @category Bundle
 * @group Bundle
 */
export type BundleOutcome = { kind: "done" } | { kind: "rejected"; reason: BundleRejectReason; message: string };

/**
 * Zod mirror of {@link BundleOutcome}. The spool (task 3.2) round-trips
 * acked outcomes through `.ack.json` with it, so the two must not drift.
 * @category Bundle
 * @group Bundle
 */
export const outcome_schema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("done") }),
	z.strictObject({ kind: z.literal("rejected"), reason: z.enum(BUNDLE_REJECT_REASONS), message: z.string() }),
]);

/**
 * A pending-queue entry as the ordering sees it: the manifest's
 * `created_at` plus the ref.
 * @category Bundle
 * @group Bundle Types
 */
export type PendingRef = { created_at: string; ref: BundleRef };

/**
 * Pending-queue order: `created_at` first, then ref, both in code-unit
 * order (plain `<`/`>` string comparison — never localeCompare).
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const ordered = entries.toSorted(compare_pending).map((entry) => entry.ref)
 * ```
 */
export const compare_pending = (a: PendingRef, b: PendingRef): number =>
	a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;

/**
 * The bundle handoff port (AD-7). Every implementation keeps this contract
 * (pinned by `run_transport_contract_tests`):
 *
 * - `send` is idempotent: re-sending the same bundle root yields the same
 *   ref and never creates a second pending entry; an id that is already
 *   pending or already acked stays exactly where it is.
 * - `list_pending` is sorted by `created_at` then ref (`compare_pending`).
 * - `locate` covers pending refs only — an acked or unknown ref is
 *   `bundle_not_found`.
 * - `ack` is idempotent and keeps the FIRST outcome; an unknown or invalid
 *   ref is `bundle_not_found` (never a config error).
 * @category Bundle
 * @group Bundle Types
 */
export type BundleTransport = {
	send: (bundle_root: string) => Promise<Result<BundleRef, CorpusError>>;
	list_pending: () => Promise<Result<BundleRef[], CorpusError>>;
	locate: (ref: BundleRef) => Promise<Result<string, CorpusError>>;
	ack: (ref: BundleRef, outcome: BundleOutcome) => Promise<Result<void, CorpusError>>;
};

/**
 * Validate a raw id into a {@link BundleRef}. An id that fails
 * `bundle_id_schema` (traversal, separators, too long) is `bundle_not_found`
 * with the raw ref — an unformattable id is a ref that can never exist in
 * any queue, never a caller config error, and no transport touches the
 * filesystem on its behalf.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const ref = to_bundle_ref("20260101T000000Z-1a2b3c4d")
 * if (!ref.ok) return ref
 * ```
 */
export const to_bundle_ref = (id: string): Result<BundleRef, CorpusError> => {
	const parsed = bundle_id_schema.safeParse(id);
	if (!parsed.success) return err({ kind: "bundle_not_found", ref: id });
	// The only `as BundleRef` mint in the codebase: bundle_id_schema has just
	// verified this string, which is exactly what the brand asserts.
	return ok(parsed.data as BundleRef);
};
