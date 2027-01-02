import { describe, expect, test } from "bun:test";
import { corpus_cli_config_schema } from "../cli/config-schema.js";
import { resolve_connection_ids } from "../cli/resolve-backend.js";
import { build_promotion } from "../docs/src/demos/promotion.js";
import { staging_bucket } from "../docs/src/demos/staging-bucket.js";
import { unwrap } from "../result.js";
import { compute_hash } from "../utils.js";

const promotion = async () => unwrap(await build_promotion());

const promoted_from = (version: string) => [{ store_id: "version-sets", version, role: "promoted_from" }];

const per_snapshot_keys = new Set(["version", "created_at", "tags", "parents"]);
const shared_meta = (meta: object) => Object.entries(meta).filter(([key]) => !per_snapshot_keys.has(key));

const snapshot = async (version: string) => {
	const { snapshots } = await promotion();
	return snapshots.find((s) => s.meta.version === version)!;
};

describe("promotion demo", () => {
	test("two builds of the data are identical", async () => {
		const first = await promotion();
		await Bun.sleep(5);
		expect(await promotion()).toEqual(first);
	});

	test("remaps versions oldest first, with dates in the same order", async () => {
		const { snapshots } = await promotion();
		const dates = snapshots.map((s) => s.meta.created_at);
		expect(snapshots.map((s) => [s.meta.version, s.label])).toEqual([
			["v0", "Earlier build"],
			["v1", "New build"],
			["v2", "Staging"],
			["v3", "Production"],
		]);
		expect(dates).toEqual(dates.toSorted());
		expect(new Set(dates).size).toBe(4);
	});

	test("links each promotion to the version it came from", async () => {
		const { snapshots, lineage } = await promotion();
		expect(snapshots.map((s) => s.meta.parents)).toEqual([[], [], promoted_from("v1"), promoted_from("v2")]);
		expect(lineage).toEqual(["v3", "v2", "v1"]);
	});

	test("v2 and v3 share content and differ only in tags and parents", async () => {
		const staging = await snapshot("v2");
		const production = await snapshot("v3");
		expect(production.manifest).toEqual(staging.manifest);
		expect(shared_meta(production.meta)).toEqual(shared_meta(staging.meta));
		expect(staging.meta.tags).toEqual(["pkg:anthropic-search", "env:staging"]);
		expect(production.meta.tags).toEqual(["pkg:anthropic-search", "env:production"]);
		expect(production.meta.parents).not.toEqual(staging.meta.parents);
	});

	test("the earlier build differs only in its worker reference", async () => {
		const earlier = await snapshot("v0");
		const built = await snapshot("v1");
		expect(earlier.meta.content_hash).not.toBe(built.meta.content_hash);
		expect(earlier.manifest.builds.worker.artifact_ref).toBe("worker-bundles/previous");
		expect({
			...earlier.manifest,
			builds: { worker: { ...earlier.manifest.builds.worker, artifact_ref: "worker-bundles/abc" } },
		}).toEqual(built.manifest);
	});

	test("hashes and sizes are the ones corpus produced from the manifest", async () => {
		const { snapshots } = await promotion();
		const bytes = snapshots.map((s) => new TextEncoder().encode(JSON.stringify(s.manifest)));
		expect(snapshots.map((s) => s.meta.content_hash)).toEqual(await Promise.all(bytes.map(compute_hash)));
		expect(snapshots.map((s) => s.meta.size_bytes)).toEqual(bytes.map((b) => b.length));
	});
});

describe("staging bucket example", () => {
	const { config, selector, env_vars, wrangler, layers } = staging_bucket;
	const bucket = (env_config: Parameters<typeof resolve_connection_ids>[0]) =>
		unwrap(resolve_connection_ids(env_config, wrangler, env_vars)).bucket;

	test("is a config the CLI accepts, run by the command shown", () => {
		expect(corpus_cli_config_schema.safeParse(config).success).toBe(true);
		expect(staging_bucket.command).toBe(`corpus stores --env ${selector.env}`);
		expect(wrangler).toBeNull();
	});

	test("the staging entry overrides the shell's bucket", () => {
		expect(bucket(config.environments[selector.env])).toBe("staging-r2-bucket");
		expect(layers[1].value).toBe("staging-r2-bucket");
	});

	test("the shell's bucket applies once the staging entry is removed", () => {
		expect(bucket(undefined)).toBe("my-bucket");
		expect(layers[0].value).toBe("my-bucket");
	});

	test("shows the shell layer, then the config layer", () => {
		expect(layers.map((l) => [l.scope, l.name, l.setBy])).toEqual([
			["Env", "Shell", "CORPUS_R2_BUCKET"],
			["Config", "corpus.config.ts", "staging.bucket"],
		]);
	});
});
