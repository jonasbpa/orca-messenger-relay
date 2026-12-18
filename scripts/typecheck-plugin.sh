#!/usr/bin/env bash
# Type-checks the Orca plugin (orca-plugin.json at the root, code in orca-plugin/) against the typings the installed Orca CLI ships and
# Node's. Needs the Orca CLI (`orca`, or `orca-ide` from the Linux package: set ORCA=orca-ide) and
# npm. TypeScript is installed into a temporary folder, never into the repository.
set -euo pipefail

ORCA="${ORCA:-orca}"
root="$(cd "$(dirname "$0")/.." && pwd)"
tools="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/orca-relay-plugin-typecheck"

cd "$root"
# .orca/types is not committed: the installed Orca writes the typings it ships.
"$ORCA" plugin types . --json > /dev/null
npm install --prefix "$tools" --no-save --no-audit --no-fund --silent typescript@5.9.3 @types/node@24.10.1
node "$tools/node_modules/typescript/bin/tsc" -p . --noEmit \
  --typeRoots ".orca/types,$tools/node_modules/@types" \
  --types orca,orca-host,orca-frame,orca-worker,orca-services,orca-testing,node
