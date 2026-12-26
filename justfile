# Local recipes. `just` lists them.
default:
    @just --list

# Same checks as CI (example config, no AWS).
check:
    scripts/ci/run.sh

# Write config/env.json from SSM.
fetch-env profile:
    scripts/fetch-env.sh --profile {{profile}}

# Render the live architecture diagram to out/architecture.svg (RIPE API, no AWS).
diagram:
    npx ts-node scripts/diagram/render.ts --out out/architecture.svg

synth:
    npx cdk synth --quiet

diff profile:
    npx cdk diff --all --profile {{profile}}

deploy profile:
    npx cdk deploy --all --require-approval never --profile {{profile}}
