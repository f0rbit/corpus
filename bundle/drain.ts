/**
 * @module Bundle/Drain
 * @description `drain()` — the importer loop (AD-8). Walks a
 * {@link BundleTransport}'s pending queue in `list_pending` order,
 * verifies every bundle through `open_bundle`, applies it into a
 * destination backend through `apply_bundle`, runs the caller's
 * `on_applied` projection, and only then acks `done`. A
 * `bundle_rejected` verification error acks `rejected` with its reason
 * and the loop moves on to the next ref; every other error kind stops
 * the drain with no ack, so the bundle is retried later and projections
 * must be idempotent.
 *
 * `opts.apply.filter` is inherited from {@link ApplyBundleOpts} and
 * forwarded to `copy()` inside `apply_bundle` (AD-3 semantics: per-entity
 * latest, oldest-first candidates). A filter that throws or rejects
 * surfaces as `copy()`'s `storage_error` (`operation: "copy.filter"`) —
 * NOT a `bundle_rejected`, so the drain stops with no ack and the bundle
 * stays pending for a later retry.
 */

import type { Backend, BundleRejectReason, CorpusError, Result } from "../types.js";
import { err, ok } from "../types.js";
import { apply_bundle, type ApplyBundleOpts } from "./apply.js";
import { open_bundle, type OpenBundleOpts } from "./open.js";
import type { BundleTransport } from "./transport.js";
import type { ApplySummary, BundleRef, VerifiedBundle } from "./types.js";

/**
 * Options for {@link drain}. `open` is forwarded to every `open_bundle`
 * call; `apply` (without `stores` — a drain applies whole bundles) to
 * every `apply_bundle` call; `on_applied` is the caller's projection,
 * which must be idempotent because a failure after `apply_bundle` leaves
 * the bundle pending and it is re-applied later. `limit` (integer >= 1)
 * bounds how many bundles one drain processes.
 * @category Bundle
 * @group Bundle Types
 */
export type DrainOpts<M, E> = {
	open: OpenBundleOpts<M>;
	apply?: Omit<ApplyBundleOpts, "stores">;
	on_applied?: (bundle: VerifiedBundle<M>, summary: ApplySummary) => Promise<Result<void, E>>;
	limit?: number;
};

/**
 * One drain's outcome. `applied` records each bundle in processing order
 * with its `apply_bundle` summary; `rejected` records each
 * verification-rejected bundle with the acked reason and message.
 * @category Bundle
 * @group Bundle Types
 */
export type DrainSummary = {
	applied: { ref: BundleRef; summary: ApplySummary }[];
	rejected: { ref: BundleRef; reason: BundleRejectReason; message: string }[];
};

/**
 * The rejection ({@link BundleRejectReason} + message) an error would ack
 * a bundle with, or `null` when the error is NOT a verification
 * rejection — a transient or caller-config failure must stop the drain,
 * never retire the bundle. Exhaustive over `CorpusError`: a 15th variant
 * fails to compile here, forcing the decision of whether it rejects.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const rejection = rejection_of(opened.error)
 * if (rejection) console.log(`rejected: ${rejection.reason}`)
 * ```
 */
export const rejection_of = (error: CorpusError): { reason: BundleRejectReason; message: string } | null => {
	switch (error.kind) {
		case "bundle_rejected":
			return { reason: error.reason, message: error.message };
		case "not_found":
		case "already_exists":
		case "storage_error":
		case "decode_error":
		case "encode_error":
		case "hash_mismatch":
		case "invalid_config":
		case "validation_error":
		case "observation_not_found":
		case "transaction_aborted":
		case "partial_commit":
		case "concurrent_modification":
		case "bundle_not_found":
			return null;
		default: {
			const unreachable: never = error;
			return unreachable;
		}
	}
};

/**
 * Drain a transport's pending queue into `dest` (AD-8). Bundles are
 * processed in `list_pending` order. For each ref: `locate`, then
 * `open_bundle`; a `bundle_rejected` verification error acks `rejected`
 * with its reason and the loop continues; every other error kind stops
 * the drain with no ack. Otherwise `apply_bundle`, then `on_applied`,
 * then `ack(done)` — an error in any of the three stops the drain with
 * no ack, so the bundle is re-applied later and projections must be
 * idempotent. `limit` is validated (integer >= 1) before the transport
 * is touched.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const result = await drain(transport, prod_backend, { open: { meta_schema: MetaSchema } })
 * if (result.ok) console.log(`applied ${result.value.applied.length}, rejected ${result.value.rejected.length}`)
 * ```
 */
export async function drain<M, E = never>(
	transport: BundleTransport,
	dest: Backend,
	opts: DrainOpts<M, E>,
): Promise<Result<DrainSummary, CorpusError | E>> {
	if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit < 1)) {
		return err({ kind: "invalid_config", message: `drain: limit must be an integer >= 1, got ${String(opts.limit)}` });
	}

	const pending = await transport.list_pending();
	if (!pending.ok) return err(pending.error);

	const applied: DrainSummary["applied"] = [];
	const rejected: DrainSummary["rejected"] = [];
	for (const ref of pending.value) {
		if (opts.limit !== undefined && applied.length + rejected.length >= opts.limit) break;

		const located = await transport.locate(ref);
		if (!located.ok) return err(located.error);

		const opened = await open_bundle(located.value, opts.open);
		if (!opened.ok) {
			const rejection = rejection_of(opened.error);
			if (!rejection) return err(opened.error);
			const acked = await transport.ack(ref, {
				kind: "rejected",
				reason: rejection.reason,
				message: rejection.message,
			});
			if (!acked.ok) return err(acked.error);
			rejected.push({ ref, reason: rejection.reason, message: rejection.message });
			continue;
		}

		const summary = await apply_bundle(opened.value, dest, opts.apply ?? {});
		if (!summary.ok) return err(summary.error);

		if (opts.on_applied) {
			const hook = await opts.on_applied(opened.value, summary.value);
			if (!hook.ok) return err(hook.error);
		}

		const acked = await transport.ack(ref, { kind: "done" });
		if (!acked.ok) return err(acked.error);
		applied.push({ ref, summary: summary.value });
	}
	return ok({ applied, rejected });
}
