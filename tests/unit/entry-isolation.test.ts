/**
 * Entry-point isolation guard (AD-11).
 *
 * Pure static import walk over the SOURCE tree: reads file text, regexes out
 * static `from "<spec>"` / `import "<spec>"` specifiers, resolves relative
 * `.js` specifiers to their `.ts` sources, and recurses with a visited set.
 *
 * Type-only imports (`import type { X } from "..."`, `export type { X } from "..."`
 * are EXCLUDED: they are erased at compile time, produce no runtime edge, and the
 * build-level check this guards (`grep -rln "bundle/" dist/index.js dist/cloudflare.js`)
 * inspects emitted runtime JS. Including them would make the walker stricter than
 * the shipped artifact for no isolation benefit.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const src_dir = resolve(import.meta.dirname, "..", "..");

type ImportGraph = {
	readonly files: ReadonlySet<string>;
	readonly bare: ReadonlySet<string>;
};

const static_import_specs = (text: string): readonly string[] => {
	const cleaned = text
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\bimport\s*\([^)]*\)/gs, " ")
		.replace(/\bimport\s+type\b[^;]*?from\s*["'][^"']+["']\s*;/gs, " ")
		.replace(/\bexport\s+type\s*\{[^{}]*\}\s*from\s*["'][^"']+["']\s*;?/gs, " ");
	const from_specs = [...cleaned.matchAll(/from\s*["']([^"']+)["']/g)].map((match) => match[1] ?? "");
	const bare_imports = [...cleaned.matchAll(/(?:^|\n)\s*import\s*["']([^"']+)["']/g)].map((match) => match[1] ?? "");
	return [...from_specs, ...bare_imports];
};

const resolve_to_source = (from_file: string, spec: string): string | undefined => {
	if (!spec.startsWith(".")) return undefined;
	return join(from_file, "..", spec).replace(/\.js$/, ".ts");
};

const walk_imports = async (entry: string): Promise<ImportGraph> => {
	const files = new Set<string>();
	const bare = new Set<string>();
	const visit = async (file: string): Promise<void> => {
		if (files.has(file)) return;
		files.add(file);
		const text = await readFile(file, "utf8");
		for (const spec of static_import_specs(text)) {
			const source = resolve_to_source(file, spec);
			if (source === undefined) {
				bare.add(spec);
				continue;
			}
			// Strict: an unresolvable relative import fails the walk (readFile throws)
			// rather than silently shrinking the graph.
			if (!existsSync(source)) throw new Error(`entry-isolation: ${file} imports unresolvable ${spec}`);
			await visit(source);
		}
	};
	await visit(entry);
	return { files, bare };
};

const bundle_files = (files: ReadonlySet<string>): readonly string[] =>
	[...files].filter((file) => /(^|\/)bundle\.ts$|(^|\/)bundle\//.test(file));

const cli_files = (files: ReadonlySet<string>): readonly string[] =>
	[...files].filter((file) => file.includes("/cli/"));

describe("entry isolation (static import walk)", () => {
	test("index.ts never reaches bundle/", async () => {
		const graph = await walk_imports(join(src_dir, "index.ts"));
		expect(bundle_files(graph.files)).toEqual([]);
	});

	test("cloudflare.ts never reaches bundle/", async () => {
		const graph = await walk_imports(join(src_dir, "cloudflare.ts"));
		expect(bundle_files(graph.files)).toEqual([]);
	});

	test("cloudflare.ts never reaches a node: specifier", async () => {
		const graph = await walk_imports(join(src_dir, "cloudflare.ts"));
		const node_bare = [...graph.bare].filter((spec) => spec.startsWith("node:"));
		expect(node_bare).toEqual([]);
	});

	test("walker self-test: file.ts reaches node:fs/promises and node:path", async () => {
		const graph = await walk_imports(join(src_dir, "file.ts"));
		expect(graph.bare.has("node:fs/promises")).toBe(true);
		expect(graph.bare.has("node:path")).toBe(true);
	});

	test("bundle.ts never reaches a cli/ file", async () => {
		const graph = await walk_imports(join(src_dir, "bundle.ts"));
		expect(cli_files(graph.files)).toEqual([]);
	});

	// AD-11 laws clause: the replication laws are injected (no bundle/ import,
	// no node: specifier) and reachable from the main barrel via the testing
	// namespace's law re-export.
	test("testing/laws/replication.ts reaches neither bundle/ nor node:", async () => {
		const graph = await walk_imports(join(src_dir, "testing", "laws", "replication.ts"));
		expect(bundle_files(graph.files)).toEqual([]);
		const node_bare = [...graph.bare].filter((spec) => spec.startsWith("node:"));
		expect(node_bare).toEqual([]);
	});

	test("index.ts's import graph includes testing/laws/replication.ts", async () => {
		const graph = await walk_imports(join(src_dir, "index.ts"));
		expect([...graph.files].some((file) => file.endsWith("testing/laws/replication.ts"))).toBe(true);
	});
});
