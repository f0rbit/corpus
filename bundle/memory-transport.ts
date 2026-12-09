/**
 * @module Bundle/MemoryTransport
 * @description The in-memory {@link BundleTransport} (AD-7): the reference
 * implementation of the handoff port and the fake downstream the drain
 * tests drive. Keeps the pending queue in closure maps and exposes
 * `acked` so tests can inspect retired outcomes.
 */

import { err, ok } from "../types.js";
import { read_manifest } from "./manifest.js";
import { compare_pending, to_bundle_ref, type BundleOutcome, type BundleTransport } from "./transport.js";
import type { BundleRef } from "./types.js";

/** A pending entry: the root as handed to `send` (referenced, never copied) plus the manifest's `created_at`. */
type PendingEntry = { root: string; created_at: string };

/**
 * A {@link BundleTransport} that keeps its queue in memory. `acked` maps
 * retired refs to their first outcome — the ack-idempotency contract made
 * inspectable.
 * @category Bundle
 * @group Bundle Types
 */
export type MemoryTransport = BundleTransport & { readonly acked: ReadonlyMap<BundleRef, BundleOutcome> };

/**
 * Create an empty in-memory transport.
 * @category Bundle
 * @group Bundle
 *
 * @example
 * ```ts
 * const transport = create_memory_transport()
 * const sent = await transport.send(bundle_root)
 * if (sent.ok) console.log(sent.value)
 * ```
 */
export const create_memory_transport = (): MemoryTransport => {
	const pending = new Map<BundleRef, PendingEntry>();
	const acked = new Map<BundleRef, BundleOutcome>();
	return {
		acked,
		send: async (bundle_root) => {
			const manifest = await read_manifest(bundle_root);
			if (!manifest.ok) return err(manifest.error);
			const ref = to_bundle_ref(manifest.value.bundle_id);
			if (!ref.ok) return ref;
			if (pending.has(ref.value) || acked.has(ref.value)) return ok(ref.value);
			pending.set(ref.value, { root: bundle_root, created_at: manifest.value.created_at });
			return ok(ref.value);
		},
		list_pending: async () => {
			const entries = [...pending].map(([ref, entry]) => ({ ref, created_at: entry.created_at }));
			return ok(entries.toSorted(compare_pending).map((entry) => entry.ref));
		},
		locate: async (ref) => {
			const entry = pending.get(ref);
			return entry ? ok(entry.root) : err({ kind: "bundle_not_found", ref });
		},
		ack: async (ref, outcome) => {
			const entry = pending.get(ref);
			if (entry) {
				pending.delete(ref);
				acked.set(ref, outcome);
				return ok(undefined);
			}
			if (acked.has(ref)) return ok(undefined);
			return err({ kind: "bundle_not_found", ref });
		},
	};
};
