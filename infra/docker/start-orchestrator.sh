#!/bin/sh
set -eu

: "${BRIDGE_PLANS_BUCKET:?Missing plan bucket}"
: "${BRIDGE_AWS_REGION:?Missing AWS region}"
: "${BRIDGE_PLAN_KEY:?Missing S3 plan key in the task override}"

case "$BRIDGE_PLAN_KEY" in
    plans/?*.json) ;;
    *) echo "Expected a JSON object key under plans/." >&2; exit 2 ;;
esac

plan=$(mktemp /tmp/bridge-plan.XXXXXX)
aws s3api get-object --bucket "$BRIDGE_PLANS_BUCKET" --key "$BRIDGE_PLAN_KEY" \
    --region "$BRIDGE_AWS_REGION" --no-cli-pager "$plan" >/dev/null
exec java -jar /app/bridge-orchestrator.jar --plan "$plan" --config /app/bridge.ecs.yaml
