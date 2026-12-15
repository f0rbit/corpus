#!/usr/bin/env bun

import { run_cli } from "./main.js";

// Exit via process.exitCode, never process.exit(): process.exit() discards
// whatever is still buffered in stdout, so a piped `corpus cat --raw` was
// truncated (the reader got a prefix of the bytes) with exit 0. Setting
// exitCode lets the event loop drain every pending stdout/stderr write
// before the process ends. EPIPE — the reader closed early, e.g. `| head
// -c 10` — is the reader's deliberate truncation: Bun flushes to the broken
// pipe at teardown and exits nonzero quietly (no stack trace), which is the
// honest signal and the conventional CLI behaviour.
process.exitCode = await run_cli({
	argv: process.argv.slice(2),
	env: process.env,
	cwd: process.cwd(),
	stdout_is_tty: process.stdout.isTTY,
	stderr_is_tty: process.stderr.isTTY,
});
