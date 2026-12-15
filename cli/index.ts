#!/usr/bin/env bun

import { run_cli } from "./main.js";

// Exit via process.exitCode, never process.exit(): process.exit() discards
// whatever is still buffered in stdout, so a piped `corpus cat --raw` was
// truncated (the reader got a prefix of the bytes) with exit 0. Setting
// exitCode lets the event loop drain every pending stdout/stderr write
// before the process ends.
//
// EPIPE — the reader closed early, e.g. `| head -c 10` — is the reader's
// deliberate truncation, never a corpus failure. Without a listener Bun
// delivers the failed write as an UNHANDLED error event on the stream and
// prints its uncaught-error block ("EPIPE: broken pipe, write", errno: -32,
// "Bun v*") to stderr. The listeners below catch that event, mark the stream
// broken so every subsequent write is a no-op (a dead pipe must not be
// written to again), and exit 141 — the shell convention for death by
// SIGPIPE (128 + 13). Linux caveat: Bun there reports EPIPE only for chunked
// writes (via the write callback) and swallows it for one large write, so
// the exit code can stay 0 — quiet either way. Any
// NON-EPIPE stream error is re-thrown deliberately: the shim is the
// sanctioned process.* boundary, and an uncaught error is how the real
// infrastructure failure (disk, TTY driver) surfaces.

const SIGPIPE_EXIT_CODE = 141;
let stdout_broken = false;
let stderr_broken = false;

const on_stream_error = (stream_broken: () => void, error: Error): void => {
	if ("code" in error && (error as NodeJS.ErrnoException).code === "EPIPE") {
		stream_broken();
		process.exitCode = SIGPIPE_EXIT_CODE;
		return;
	}
	throw error;
};

const mark_stdout_broken = (): void => {
	stdout_broken = true;
};
const mark_stderr_broken = (): void => {
	stderr_broken = true;
};

process.stdout.on("error", (error: Error) => {
	on_stream_error(mark_stdout_broken, error);
});
process.stderr.on("error", (error: Error) => {
	on_stream_error(mark_stderr_broken, error);
});

// Guarded sinks: once a stream is broken, never write to it again — output
// methods, spinner and write_fatal all funnel through these. On Linux Bun
// reports a closed reader ONLY through the write callback (no 'error' event
// is emitted and the process would exit 0 with truncated output), on macOS
// through the event — so both channels feed the same EPIPE handler.
const stdout_write = (chunk: string | Uint8Array): void => {
	if (stdout_broken) return;
	process.stdout.write(chunk, (error?: Error | null) => {
		if (error) on_stream_error(mark_stdout_broken, error);
	});
};
const stderr_write = (chunk: string): void => {
	if (stderr_broken) return;
	process.stderr.write(chunk, (error?: Error | null) => {
		if (error) on_stream_error(mark_stderr_broken, error);
	});
};

// A function, not a top-level line: the EPIPE flags are only ever flipped
// inside the stream-error callbacks, and narrowing at function entry keeps
// the conditional honest for tsc.
const finish = (code: number): void => {
	// EPIPE may fire before run_cli returns (the listener already set 141) or
	// during teardown afterwards — cover both.
	process.exitCode = stdout_broken || stderr_broken ? SIGPIPE_EXIT_CODE : code;
};

const code = await run_cli({
	argv: process.argv.slice(2),
	env: process.env,
	cwd: process.cwd(),
	stdout_is_tty: process.stdout.isTTY,
	stderr_is_tty: process.stderr.isTTY,
	stdout_write,
	stderr_write,
});
finish(code);
