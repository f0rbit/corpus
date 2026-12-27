#!/usr/bin/env bash
# The zod 3 pass runs in a throwaway copy: the checkout stays on zod 4 even if this is killed outright.
set -euo pipefail

cd "$(dirname "$0")/.."

version=3.25.76
copy=$(mktemp -d "${TMPDIR:-/tmp}/corpus-zod3.XXXXXX")
trap 'rm -rf "$copy"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - | tar -xf - -C "$copy"
# the CLI pipe tests also exercise the compiled entry when a build is present
if [ -d dist ]; then cp -R dist "$copy/dist"; fi
# stops the CLI's upward config search at the copy, as in a real checkout
mkdir "$copy/.git"

cd "$copy"
bun install --frozen-lockfile
bun add --no-save "zod@${version}"
grep -q "\"version\": \"${version}\"" node_modules/zod/package.json
bun test
