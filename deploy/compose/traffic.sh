#!/usr/bin/env bash
# Sends a mix of requests to the gateway so every dashboard panel has data: plain and streamed
# completions, retries and fallback (resilient / degraded aliases), PII masking, a flagged and a
# blocked prompt, and the small tenant running into its shared rate limit and quota.
#
#   deploy/compose/traffic.sh                    # 60 rounds against http://localhost:8080
#   ROUNDS=300 BASE_URL=http://localhost:8080 deploy/compose/traffic.sh
set -euo pipefail

BASE_URL=${BASE_URL:-http://localhost:8080}
ROUNDS=${ROUNDS:-60}
DEMO_KEY=${DEMO_KEY:-gk_demo_local_development_only}
LIMITED_KEY=${LIMITED_KEY:-gk_limited_local_development_only}

chat() { # key body -> prints the status code
  curl -s -o /dev/null -w '%{http_code}\n' --max-time 30 \
    -H "Authorization: Bearer $1" -H 'content-type: application/json' \
    -d "$2" "$BASE_URL/v1/chat/completions"
}

long_text=$(printf 'lorem ipsum dolor sit amet %.0s' $(seq 1 300))

for ((i = 1; i <= ROUNDS; i++)); do
  {
    chat "$DEMO_KEY" '{"model":"default","messages":[{"role":"user","content":"Say hello"}]}'
    chat "$DEMO_KEY" '{"model":"default","stream":true,"messages":[{"role":"user","content":"Stream a short answer please"}]}'
    chat "$DEMO_KEY" '{"model":"resilient","messages":[{"role":"user","content":"Retry me"}]}'
    chat "$DEMO_KEY" '{"model":"resilient","stream":true,"messages":[{"role":"user","content":"Retry me while streaming"}]}'
    chat "$DEMO_KEY" '{"model":"degraded","messages":[{"role":"user","content":"Fall back to the healthy target"}]}'
    chat "$DEMO_KEY" '{"model":"unreliable","messages":[{"role":"user","content":"No fallback here"}]}'
    chat "$DEMO_KEY" '{"model":"default","messages":[{"role":"user","content":"Mail jane.doe@example.com or call +44 20 7946 0958"}]}'
    chat "$DEMO_KEY" '{"model":"default","messages":[{"role":"user","content":"I forgot my password"}]}'
    if ((i % 10 == 0)); then
      chat "$DEMO_KEY" '{"model":"default","messages":[{"role":"user","content":"here is my BEGIN RSA PRIVATE KEY block"}]}'
      chat "$DEMO_KEY" '{"model":"nonexistent","messages":[{"role":"user","content":"x"}]}'
      chat "$LIMITED_KEY" "{\"model\":\"default\",\"messages\":[{\"role\":\"user\",\"content\":\"$long_text\"}]}"
    fi
    chat "$LIMITED_KEY" '{"model":"default","messages":[{"role":"user","content":"Small tenant"}]}'
  } &
  # Up to 5 rounds in parallel, so in-flight requests and open streams are visible too.
  if ((i % 5 == 0)); then wait; fi
done | sort | uniq -c | awk '{ printf "%6d x HTTP %s\n", $1, $2 }'
