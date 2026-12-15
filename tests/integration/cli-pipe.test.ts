/**
 * Pipe-integrity spawn test — deliberately a SEPARATE file from the three
 * spawn smokes in cli-entrypoint.test.ts. Pins the real shim's stdout
 * behaviour against a live pipe: every byte must drain before the process
 * exits (a piped `cat --raw` used to truncate at the internal write-buffer
 * boundary with exit 0), and a reader that closes early (`| head -c N`,
 * EPIPE) must not crash the process with a stack trace.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { z } from "zod";
import { binary_codec, create_corpus, define_store, json_codec } from "../../index.js";
import { create_file_backend } from "../../file.js";
import { make_tmp_dir, remove_tmp_dir } from "../support/tmp.js";

import { existsSync } from "node:fs";

const cli_path = join(import.meta.dir, "../../cli/index.ts");
// The compiled entry (`bun run build` → dist/) is what bunx/bun-users actually
// execute; its internal write buffering differs from source, which is where the
// 0.12.1 EPIPE noise reproduced. When dist exists (reviewer's full gate), the
// same assertions run against it.
const dist_cli_path = join(import.meta.dir, "../../dist/cli/index.js");
const has_dist = existsSync(dist_cli_path);

const raw_bytes = Uint8Array.from({ length: 4 * 1024 * 1024 }, (_, i) => i % 256);
const json_value = { payload: "x".repeat(1100 * 1024), n: 42 };

type SpawnResult = { code: number; stdout: Uint8Array; stderr: string };

let work_dir: string;

// read_mode "all" drains stdout fully (the `| wc -c` shape); "few-then-close"
// reads one chunk then cancels the stream (the `| head -c 10` shape).
// spawn against an arbitrary entry (source shim or compiled dist).
const spawn_entry_pipe = async (
	entry: string,
	argv: string[],
	read_mode: "all" | "few-then-close",
): Promise<SpawnResult> => {
	const proc = Bun.spawn(["bun", entry, ...argv], {
		cwd: work_dir,
		env: process.env,
		stdout: "pipe",
		stderr: "pipe",
	});

	let stdout: Uint8Array;
	if (read_mode === "all") {
		stdout = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
	} else {
		const reader = proc.stdout.getReader();
		const first = await reader.read();
		stdout = first.value ?? new Uint8Array(0);
		await reader.cancel();
	}

	const stderr = await new Response(proc.stderr).text();
	const code = await proc.exited;
	return { code, stdout, stderr };
};

const spawn_pipe = (argv: string[], read_mode: "all" | "few-then-close"): Promise<SpawnResult> =>
	spawn_entry_pipe(cli_path, argv, read_mode);

beforeEach(async () => {
	work_dir = await make_tmp_dir("cli-pipe");
	const backend = create_file_backend({ base_path: join(work_dir, "corpus") });
	const corpus = create_corpus()
		.with_backend(backend)
		.with_store(define_store("blob", binary_codec()))
		.with_store(define_store("doc", json_codec(z.object({ payload: z.string(), n: z.number() }))))
		.build();
	const raw_put = await corpus.stores.blob.put(raw_bytes, {});
	if (!raw_put.ok) throw new Error("raw seed failed");
	const json_put = await corpus.stores.doc.put(json_value, {});
	if (!json_put.ok) throw new Error("json seed failed");
});

afterEach(async () => {
	await remove_tmp_dir(work_dir);
});

// Quiet + deterministic exit code are the contract: an intentional
// `| head -c 10` reader must never spray Bun's uncaught-error block (EPIPE,
// errno: -32, `Bun v*`), and the shim sets the SIGPIPE-conventional exit code
// (128 + 13 = 141) whenever Bun reports the closed pipe. macOS always does;
// on Linux Bun swallows EPIPE for a single large write (no error event, an
// `ok` write callback), so the CLI cannot see it and exits 0 — still quiet.
const expect_quiet_epipe = (result: SpawnResult): void => {
	expect(result.stderr).not.toContain("EPIPE");
	expect(result.stderr).not.toContain("errno");
	expect(result.stderr).not.toContain("Bun v");
	expect(result.stderr).not.toContain("Error");
	expect(result.stderr).not.toContain("at ");
	expect(process.platform === "linux" ? [0, 141] : [141]).toContain(result.code);
};

describe("CLI stdout pipe integrity", () => {
	it("cat --raw pipes the FULL bytes through a pipe, exit 0", async () => {
		const result = await spawn_pipe(["cat", "blob", "latest", "--raw", "--file", join(work_dir, "corpus")], "all");
		expect(result.code).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout.byteLength).toBe(raw_bytes.byteLength);
		const digest = new Bun.CryptoHasher("sha256").update(result.stdout).digest("hex");
		const expected = new Bun.CryptoHasher("sha256").update(raw_bytes).digest("hex");
		expect(digest).toBe(expected);
	}, 20000);

	it("cat of a large JSON snapshot parses fully through a pipe", async () => {
		const result = await spawn_pipe(["cat", "doc", "latest", "--file", join(work_dir, "corpus")], "all");
		expect(result.code).toBe(0);
		const parsed = z
			.object({ payload: z.string(), n: z.number() })
			.strict()
			.parse(JSON.parse(new TextDecoder().decode(result.stdout)));
		expect(parsed).toEqual(json_value);
	}, 20000);

	it("cat --json of a large snapshot parses fully through a pipe", async () => {
		const result = await spawn_pipe(["cat", "doc", "latest", "--json", "--file", join(work_dir, "corpus")], "all");
		expect(result.code).toBe(0);
		const doc = z
			.object({
				store: z.literal("doc"),
				content: z.string(),
				encoding: z.literal("utf8"),
			})
			.parse(JSON.parse(new TextDecoder().decode(result.stdout)));
		const payload = z.object({ payload: z.string(), n: z.number() }).parse(JSON.parse(doc.content));
		expect(payload).toEqual(json_value);
	}, 20000);

	it("an early-closing reader (EPIPE) exits quietly — no Bun error block", async () => {
		// 10x with a 4 MB payload: the 0.12.1 noise was timing-dependent (reliable
		// only under the compiled dist entry with larger writes), so the source
		// repro is driven harder — big payload, repeated runs.
		for (let run = 0; run < 10; run++) {
			const result = await spawn_pipe(
				["cat", "blob", "latest", "--raw", "--file", join(work_dir, "corpus")],
				"few-then-close",
			);
			expect_quiet_epipe(result);
		}
	}, 60000);

	it.skipIf(!has_dist)(
		"the compiled dist entry exits quietly on EPIPE too",
		async () => {
			for (let run = 0; run < 10; run++) {
				const result = await spawn_entry_pipe(
					dist_cli_path,
					["cat", "blob", "latest", "--raw", "--file", join(work_dir, "corpus")],
					"few-then-close",
				);
				expect_quiet_epipe(result);
			}
		},
		60000,
	);
});
