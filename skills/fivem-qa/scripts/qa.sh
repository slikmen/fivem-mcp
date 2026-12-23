#!/usr/bin/env bash
# Build, reset, restart, replay. Exit 0 = green, 1 = red, 2 = could not run.
set -euo pipefail

fail() { echo "qa: $*" >&2; exit 2; }

[[ -f .env.qa ]] || fail "no .env.qa in $PWD (copy env.qa.example from this skill)"
set -a
# shellcheck disable=SC1091
. ./.env.qa
set +a

runner="${QA_RUNNER:?set QA_RUNNER in .env.qa}/dist/qa/cli.js"
[[ -f $runner ]] || fail "$runner not found: run 'pnpm install && pnpm build' in $QA_RUNNER"

if [[ -n ${QA_BUILD:-} ]]; then
  log=$(mktemp)
  trap 'rm -f "$log"' EXIT
  if ! bash -c "$QA_BUILD" >"$log" 2>&1; then
    # Compilers repeat each error in their summary; show every distinct one once.
    grep -E 'error|Error' "$log" | sort -u | head -20 || tail -20 "$log"
    fail "build failed"
  fi
fi

args=()
[[ -z ${QA_DUMP:-} ]] || args+=(--reset-db "$QA_DUMP")
[[ -z ${QA_RESOURCE:-} ]] || args+=(--restart "$QA_RESOURCE")
(($#)) || set -- qa
exec node "$runner" "$@" --launch ${args[@]+"${args[@]}"}
