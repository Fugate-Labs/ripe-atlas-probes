#!/usr/bin/env bash
# Local CI: the same checks .github/workflows/ci.yml runs. Stops at the first failure.
# Uses config/env.example.json, so it never needs AWS access or your real config.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PROBES_ENV_FILE="$PWD/config/env.example.json"

echo "== python lint"
command -v ruff >/dev/null || { echo "ruff not found; install it (CI pins ruff==0.15.5)" >&2; exit 1; }
ruff check lambda test/lambda

echo "== shellcheck"
command -v shellcheck >/dev/null || { echo "shellcheck not found; install it (brew install shellcheck)" >&2; exit 1; }
find scripts lib -name '*.sh' -print0 | xargs -0 shellcheck

echo "== python tests"
[ -x .venv/bin/pip ] || python3 -m venv .venv
.venv/bin/pip -q install --disable-pip-version-check -r test/lambda/requirements.txt
.venv/bin/pytest -q test/lambda

echo "== typescript"
[ -d node_modules ] || npm ci --no-fund --no-audit
npx tsc --noEmit

echo "== cdk tests"
npx jest --silent

echo "== cdk synth (example config; cdk-nag errors fail here)"
npx cdk synth --quiet -o cdk.out.example >/dev/null
rm -rf cdk.out.example

echo "all checks passed"
