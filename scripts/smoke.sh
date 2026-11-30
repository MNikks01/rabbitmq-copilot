#!/usr/bin/env bash
# Smoke test a deployed API: health, readiness, the rule list, and (with an API key) an analysis with an idempotent retry.
# Usage: scripts/smoke.sh <base-url> [api-key]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key]}"
KEY="${2:-}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"
curl -sf "$BASE/v1/rules" | grep -q '"prefetch"' || fail "rules"

if [ -n "$KEY" ]; then
  SNAPSHOT='{"capturedAt":"2026-01-01T00:00:00.000Z","broker":{"version":"4.4.1"},"nodes":[{"name":"rabbit@smoke","running":true}],"queues":[{"name":"smoke-orders","vhost":"/","messages_ready":500,"consumers":0}],"exchanges":[],"consumers":[]}'
  IDEM="smoke-$RANDOM-$RANDOM"
  post() { curl -s -X POST "$BASE/v1/analyses" -H "authorization: Bearer $KEY" -H "content-type: application/json" -H "idempotency-key: $IDEM" -d "{\"source\":\"smoke\",\"snapshot\":$SNAPSHOT}"; }
  FIRST=$(post); SECOND=$(post)
  printf '%s' "$FIRST" | grep -q '"ruleId":"backlog-no-consumers"' || fail "analysis: $FIRST"
  ID=$(printf '%s' "$FIRST" | sed -n 's/^{"id":"\([0-9a-f-]*\)".*/\1/p')
  [ -n "$ID" ] || fail "no analysis id"
  printf '%s' "$SECOND" | grep -q "^{\"id\":\"$ID\"" || fail "idempotent retry created a second analysis"
  [ "$(status "$BASE/v1/analyses/$ID" -H "authorization: Bearer $KEY")" = 200 ] || fail "analysis detail"
fi
echo "smoke ok: $BASE"
