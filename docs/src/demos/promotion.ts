import { create_memory_backend } from "../../../backend/memory.js";
import { serialize_meta, type JsonSnapshotMeta } from "../../../meta-json.js";
import { ok, type CorpusError, type Result, type SnapshotMeta, type VersionSetManifest } from "../../../types.js";
import { version_set_store } from "../../../version-set.js";

export type PromotionSnapshot = { label: string; meta: JsonSnapshotMeta; manifest: VersionSetManifest };

export type Promotion = {
	/** Oldest first. v0 is an independent put, there to have a changed build to compare. */
	snapshots: PromotionSnapshot[];
	/** `lineage()` of the production snapshot, newest first. */
	lineage: string[];
};

const manifest = (artifact_ref: string): VersionSetManifest => ({
	package: "anthropic-search",
	git_sha: "0123456789abcdef0123456789abcdef01234567",
	created_at: "2026-01-12T09:00:00.000Z",
	builds: { worker: { artifact_ref, size_bytes: 12345, compatibility_date: "2025-05-01" } },
	migrations: { do_migrations: [] },
	env_manifest_ref: "env-manifests/abc",
	infra_plan_ref: "infra-plans/abc",
});

export async function build_promotion(): Promise<Result<Promotion, CorpusError>> {
	const versions = version_set_store(create_memory_backend());

	const earlier = await versions.put(manifest("worker-bundles/previous"));
	if (!earlier.ok) return earlier;
	const built = await versions.put(manifest("worker-bundles/abc"));
	if (!built.ok) return built;
	const staging = await versions.promote(built.value.version, ["env:staging"]);
	if (!staging.ok) return staging;
	const production = await versions.promote(staging.value.version, ["env:production"]);
	if (!production.ok) return production;
	const lineage = await versions.lineage(production.value.version);
	if (!lineage.ok) return lineage;

	// Real versions and dates come from the clock. Rewrite both, and every parent
	// link with them, so each docs build renders the same data.
	const history: [label: string, meta: SnapshotMeta, created_at: string][] = [
		["Earlier build", earlier.value, "2026-01-12T09:05:00.000Z"],
		["New build", built.value, "2026-01-13T09:05:00.000Z"],
		["Staging", staging.value, "2026-01-13T11:30:00.000Z"],
		["Production", production.value, "2026-01-14T10:00:00.000Z"],
	];
	const aliases = new Map(history.map(([, meta], i) => [meta.version, `v${String(i)}`]));
	const alias = (version: string): string => aliases.get(version) ?? version;

	const snapshots: PromotionSnapshot[] = [];
	for (const [label, meta, created_at] of history) {
		const stored = await versions.store.get(meta.version);
		if (!stored.ok) return stored;
		snapshots.push({
			label,
			manifest: stored.value.data,
			meta: {
				...serialize_meta(meta),
				version: alias(meta.version),
				created_at,
				parents: meta.parents.map((p) => ({ ...p, version: alias(p.version) })),
			},
		});
	}

	return ok({ snapshots, lineage: lineage.value.map((ref) => alias(ref.version)) });
}
