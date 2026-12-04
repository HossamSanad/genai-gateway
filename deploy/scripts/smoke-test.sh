#!/usr/bin/env bash
# Smoke test for the gateway container image, run by CI on every build and usable locally.
#
#   deploy/scripts/smoke-test.sh genai-gateway:ci
#
# Starts the image the way production runs it (read-only root filesystem, non-root, no
# capabilities, no privilege escalation) with gateway.config.example.yaml, then checks:
#   - /healthz and /readyz, and that Docker's HEALTHCHECK (shell-less node script) reports healthy
#   - auth: /v1/models with and without a key
#   - a non-streaming and a streaming chat completion (SSE ends with data: [DONE])
#   - /metrics, including gateway_build_info{revision} when EXPECTED_REVISION is set
#   - graceful shutdown: SIGTERM while a stream is in flight -> the stream completes, the process
#     logs "shutdown complete" and exits 0 (node is PID 1 and handles the signal itself)
#
# Against an already running gateway (no container steps): SMOKE_BASE_URL=http://localhost:8080
set -euo pipefail

IMAGE=${1:-}
BASE_URL=${SMOKE_BASE_URL:-}
PORT=${SMOKE_PORT:-18080}
KEY=${SMOKE_API_KEY:-gk_demo_local_development_only}
EXPECTED_REVISION=${EXPECTED_REVISION:-}
repo=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
container=""

log() { printf '\n==> %s\n' "$*"; }
fail() {
  printf 'FAIL: %s\n' "$*" >&2
  if [[ -n "$container" ]]; then
    echo '--- container logs' >&2
    docker logs "$container" >&2 || true
  fi
  exit 1
}
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" > /dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

if [[ -z "$BASE_URL" ]]; then
  [[ -n "$IMAGE" ]] || { echo "usage: $0 <image> (or set SMOKE_BASE_URL)" >&2; exit 2; }
  BASE_URL="http://127.0.0.1:$PORT"
  log "starting $IMAGE (read-only, uid 65532, cap-drop ALL, no-new-privileges)"
  container=$(docker run -d \
    --read-only \
    --user 65532:65532 \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --memory 512m --pids-limit 256 \
    -p "127.0.0.1:$PORT:8080" \
    -v "$repo/gateway.config.example.yaml:/etc/genai-gateway/gateway.config.yaml:ro" \
    "$IMAGE")
  [[ "$(docker inspect -f '{{.Config.User}}' "$container")" == "65532:65532" ]] || fail "container user is not 65532"
fi

log "waiting for /readyz"
for _ in $(seq 1 60); do
  if [[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/readyz")" == "200" ]]; then break; fi
  if [[ -n "$container" && "$(docker inspect -f '{{.State.Running}}' "$container")" != "true" ]]; then
    fail "container exited during startup"
  fi
  sleep 0.5
done

log "probes"
[[ "$(curl -sf "$BASE_URL/healthz" | jq -r .status)" == "ok" ]] || fail "/healthz"
[[ "$(curl -sf "$BASE_URL/readyz" | jq -r .status)" == "ready" ]] || fail "/readyz is not ready"

log "auth"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE_URL/v1/models")
[[ "$code" == "401" ]] || fail "/v1/models without a key returned $code, expected 401"
curl -sf -H "Authorization: Bearer $KEY" "$BASE_URL/v1/models" | jq -e '.data | map(.id) | index("default")' > /dev/null ||
  fail "/v1/models does not list the default alias"

log "chat completion"
curl -sf -D "$work/headers" -o "$work/completion.json" \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"smoke test"}]}' \
  "$BASE_URL/v1/chat/completions" || fail "completion request failed"
jq -e '.object == "chat.completion" and (.choices[0].message.content | length > 0) and .usage.total_tokens > 0' \
  "$work/completion.json" > /dev/null || fail "unexpected completion body: $(cat "$work/completion.json")"
grep -qi '^x-request-id:' "$work/headers" || fail "x-request-id header missing"
grep -qi '^x-gateway-provider: mock' "$work/headers" || fail "x-gateway-provider header missing"

log "streaming chat completion"
curl -sfN -D "$work/stream-headers" -o "$work/stream.txt" \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"default","stream":true,"messages":[{"role":"user","content":"stream smoke test"}]}' \
  "$BASE_URL/v1/chat/completions" || fail "streaming request failed"
grep -qi '^content-type: text/event-stream' "$work/stream-headers" || fail "not an event stream"
grep -q '"chat.completion.chunk"' "$work/stream.txt" || fail "no chunks in stream"
[[ "$(grep -c '^data: ' "$work/stream.txt")" -ge 3 ]] || fail "too few SSE events"
[[ "$(grep '^data: ' "$work/stream.txt" | tail -n 1)" == "data: [DONE]" ]] || fail "stream does not end with [DONE]"

log "metrics"
curl -sf "$BASE_URL/metrics" > "$work/metrics.txt" || fail "/metrics"
grep -q '^gateway_http_requests_total{route="/v1/chat/completions",method="POST",status="200"}' "$work/metrics.txt" ||
  fail "request counter missing"
grep -q '^gateway_build_info{' "$work/metrics.txt" || fail "gateway_build_info missing"
if [[ -n "$EXPECTED_REVISION" ]]; then
  grep -q "^gateway_build_info{.*revision=\"$EXPECTED_REVISION\"" "$work/metrics.txt" ||
    fail "gateway_build_info revision is not $EXPECTED_REVISION: $(grep '^gateway_build_info' "$work/metrics.txt")"
fi

if [[ -z "$container" ]]; then
  log "PASS (external gateway: container checks skipped)"
  exit 0
fi

log "docker HEALTHCHECK"
for _ in $(seq 1 60); do
  health=$(docker inspect -f '{{.State.Health.Status}}' "$container")
  [[ "$health" == "healthy" ]] && break
  sleep 1
done
[[ "$health" == "healthy" ]] || fail "HEALTHCHECK status is $health"

log "graceful shutdown with a stream in flight"
# ~150 words at chunkDelayMs 10 in the example config: the stream lasts well over a second.
words=$(printf 'word%.0s ' $(seq 1 150))
curl -sN -o "$work/drain.txt" \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d "{\"model\":\"default\",\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"$words\"}]}" \
  "$BASE_URL/v1/chat/completions" &
stream_pid=$!
sleep 0.5
docker stop --signal SIGTERM --time 20 "$container" > /dev/null
wait "$stream_pid" || fail "in-flight stream failed during shutdown"
[[ "$(grep '^data: ' "$work/drain.txt" | tail -n 1)" == "data: [DONE]" ]] ||
  fail "in-flight stream was cut off by shutdown"
exit_code=$(docker inspect -f '{{.State.ExitCode}}' "$container")
[[ "$exit_code" == "0" ]] || fail "exit code after SIGTERM is $exit_code, expected 0"
docker logs "$container" 2>&1 | grep -q '"msg":"shutdown complete"' || fail "no 'shutdown complete' log line"

log "PASS"
