# Changelog

Releases before 0.12.0 are documented in [GitHub releases](https://github.com/f0rbit/corpus/releases).

## 0.12.3

### Before upgrading

- One `gc({ observations: "cascade" })` run now deletes what used to take several. Run it with `dry_run: true` first to see what it will delete.
- Pause writers that add observations citing versions in the selected stores while gc runs. An observation written during a run is not re-checked, and there is no longer a later run that might see it before the versions it names are deleted.
- A run that fails part-way can remove a cascaded observation before its `source` version. Run gc again to finish.

### Fixed

- `gc({ observations: "cascade" })` now reaches its end state in one run. The `derived_from` pointers of observations the run deletes no longer protect versions, so a run can delete more versions, observations and blobs than before: exactly what repeated runs would have deleted. Preview with `dry_run: true`.
- `gc` removes each cascaded observation no later than the first version it names through `source` or `derived_from`, and the file backend's `apply_batch` commits delete-only observation changes before metadata, so a crash or partial commit never leaves an observation pointing at removed data.

## 0.12.2

### Fixed

- A reader that closes its pipe early (`corpus cat <store> <v> --raw | head -c 10`) no longer prints Bun's uncaught-error block (`EPIPE: broken pipe, write`, `errno: -32`, `Bun v*`) to stderr. The CLI shim catches the stream's `error` event, stops writing to the broken pipe, and exits 141 (the SIGPIPE convention, 128 + 13) quietly where Bun reports the closed pipe (always on macOS; on Linux Bun may swallow EPIPE for a large single write, in which case the exit code stays 0 — still quiet). Non-EPIPE stream errors still surface as before.

## 0.12.1

### Fixed

- Piped CLI output (`corpus cat --raw | ...`, `corpus cat | jq`) was truncated at a 128 KB boundary with exit 0 on large objects: the CLI exited before stdout drained. It now drains stdout before exiting; a reader that closes early (`| head -c 10`) ends the CLI quietly with no stack trace (nonzero on macOS).

## 0.12.0

Closes #72, #73.

### Added

- `copy()`, `apply_bundle()` and `drain()` accept `filter(candidate, existing, { source, dest })` to skip candidate versions before any blob transfer. `existing` is the destination's latest version for the candidate's entity (advancing through the run). `skip_unchanged` ships as a built-in filter. Filtered versions are reported as `versions_filtered` (present only when a filter is set) and `version_skipped` events with `reason: "filtered"`. (#72)
- `gc(backend, { stores, tracker, keep_latest, keep_newer_than, protect, observations, dry_run, batch, batch_size, concurrency, on_progress })`: keeps the newest N versions per entity, protects parent-linked, observation-referenced and hook-protected versions, deletes metadata before blobs, and frees blobs only when a rescan proves them unreferenced. (#73)

### Changed

- A deduplicating put re-uploads its bytes if the shared blob is missing (self-heal).
- A transaction aborted after applying ops on the sequential fallback no longer compensates away a data key the dedup self-heal re-uploaded (it may be shared with already-committed metadata).

### Notes

- Non-breaking: new output keys (`versions_filtered`, `observations.filtered`, `observations_deleted`, `reason: "filtered"`) exist only when the corresponding option is set; without them, output is byte-identical to previous versions. No D1 migration is required for 0.12.0.
- `gc({ dry_run: true })` reports exact version counts; blob counts are plan-time, an upper bound on what a real run frees (the real run rechecks references after the metadata deletes).
- `gc` requires a `with_error_tracking()` tracker wired into the backend's `on_event`, so a failed listing can never under-count references.
- Pause writers to the stores being collected, or accept a one-round-trip race window per deduplicating put (healed by the next put of the same content).
- A crash mid-gc can leak blobs (never dangling metadata); an orphan blob sweep (DataClient listing + grace period) is planned.
- `gc` is library-only in this release; a `corpus gc` CLI command is a follow-up.
