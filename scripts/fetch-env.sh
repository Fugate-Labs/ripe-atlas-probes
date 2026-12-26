#!/usr/bin/env bash
# Write config/env.json from the SSM parameter the org's infra repo publishes.
#   scripts/fetch-env.sh [--profile <name>]
# Needs ssm:GetParameter on the parameter. In GitHub Actions it masks the
# account ids, zone id and role ARN first, so they never show in public logs.
set -euo pipefail
cd "$(dirname "$0")/.."

PARAM="${PROBES_ENV_PARAMETER:-/fugate-labs/shared/projects/ripe-atlas-probes}"
REGION="${PROBES_ENV_REGION:-us-east-1}"
args=(--region "$REGION")
if [ "${1:-}" = "--profile" ] && [ -n "${2:-}" ]; then args+=(--profile "$2"); fi

value=$(aws ssm get-parameter "${args[@]}" --name "$PARAM" --query Parameter.Value --output text)

if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
  # Every 12-digit number (account ids), then the zone id and role ARN.
  grep -oE '[0-9]{12}' <<<"$value" | sort -u | while read -r id; do echo "::add-mask::$id"; done
  for path in .dns.zoneId .dns.roleArn; do
    v=$(jq -r "$path" <<<"$value"); [ -n "$v" ] && echo "::add-mask::$v"
  done
fi

jq -e '.schema == 1' >/dev/null <<<"$value" || { echo "$PARAM: not schema 1 JSON" >&2; exit 1; }
umask 077
jq . <<<"$value" >config/env.json
echo "wrote config/env.json from $PARAM ($REGION)"
