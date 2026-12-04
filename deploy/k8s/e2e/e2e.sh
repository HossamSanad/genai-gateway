#!/usr/bin/env bash
# End-to-end test of the Kubernetes manifests on a throwaway kind cluster. CI runs exactly this.
#
#   deploy/k8s/e2e/e2e.sh                      # tests genai-gateway:e2e, built here if missing
#   IMAGE=genai-gateway:ci deploy/k8s/e2e/e2e.sh
#
# What it does, in order:
#   1. Fetches pinned kind and kubectl binaries (sha256-verified) into TOOLS_DIR.
#   2. Creates a single-node kind cluster from a digest-pinned node image and loads IMAGE into it
#      (no registry, nothing pulled for the gateway: imagePullPolicy IfNotPresent finds it).
#   3. Applies overlays/dev unchanged except for the image reference (in-cluster Redis, mock
#      providers, the base NetworkPolicies), waits for both Deployments.
#   4. Checks, from client pods running the gateway image's own Node.js (client.mjs):
#        - /healthz and /readyz on every pod's admin port, from namespace "monitoring" (the only
#          one the NetworkPolicy admits on that port)
#        - a non-streaming and a streaming completion through the Service
#        - the limit is shared: 14 requests of tenant "limited" (10/minute) on fresh connections
#          spread over the pods, exactly 10 pass, and more than one pod served them
#        - NetworkPolicy: from the gateway's namespace, the admin port and Redis are unreachable
#          while the API port is reachable
#        - the pods run as UID 65532 with a read-only root filesystem, no privilege escalation, no
#          capabilities and no service account token: from the effective pod spec and by trying
#          to write inside the running container (kubectl exec with the image's node binary)
#   5. Zero-downtime rolling update: loadgen.mjs (open-loop non-streaming requests + STREAMS
#      concurrent SSE streams, keep-alive connections) runs in a pod against the Service while
#      `kubectl rollout restart` replaces every pod; afterwards no request may have failed and
#      every stream must have ended with [DONE]. The old pods' logs must show a drain with
#      requests in flight and "shutdown complete".
#   On failure, diagnostics (pod logs, describe, events, loadgen output) go to ARTIFACTS_DIR. The
#   cluster is always deleted unless KEEP_CLUSTER=1.
#
# Environment:
#   IMAGE          image to test (default genai-gateway:e2e; built from the repository if absent)
#   CLUSTER_NAME   kind cluster name (default genai-gateway-e2e)
#   TOOLS_DIR      where kind/kubectl are cached (default ~/.cache/genai-gateway-e2e/<versions>)
#   ARTIFACTS_DIR  diagnostics output (default ./e2e-artifacts)
#   KEEP_CLUSTER   1 keeps the cluster for debugging
#   RPS, STREAMS, STREAM_WORDS  load during the rolling update (defaults 8, 8, 500). 500 words
#                  are ~15 s at the dev config's chunkDelayMs of 30 ms (lengths vary 0.5x to
#                  1.25x): longer than preStop + shutdownDelayMs (10 s), so streams are still
#                  running when an old pod's listener closes and the drain itself is exercised.
#                  The demo tenant's 600 requests/minute leaves headroom for this load.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../.." && pwd)

# --- pinned tools ---------------------------------------------------------------------------------
# kind v0.33.0 and the node image it was released with (the digest is from the release notes; tags
# of kindest/node are not immutable). kubectl matches the node's minor version.
KIND_VERSION=v0.33.0
KIND_NODE_IMAGE=kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5
KUBECTL_VERSION=v1.37.3
# Checksums from the projects' published .sha256 files. (A case statement, not an associative
# array: macOS ships bash 3.2.)
checksums() { # platform -> "kind-sha256 kubectl-sha256"
  case "$1" in
    linux-amd64) echo aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d 9a1b55af2795b25dd288dbef62387db9b5530087ab918d28c6ad067f2e3cb07c ;;
    linux-arm64) echo 20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2 da160b41491cc5c5e575d78bb665810fb900f70fad666d834094b24ec56d304f ;;
    darwin-arm64) echo 0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f 7ac1234e7731e902e5ab2153e2ed29bbe7abddd7b0be5ffd94afb7df47da8f27 ;;
    darwin-amd64) echo 5a99f26f57246dc9319dd294803313197a0f34d33c525b3ea8b655db5916ece0 82db1bc2b466e9f46ed36d609d8c10523a425664e6e648a666df252b9502fe9e ;;
    *) return 1 ;;
  esac
}

IMAGE=${IMAGE:-genai-gateway:e2e}
CLUSTER_NAME=${CLUSTER_NAME:-genai-gateway-e2e}
TOOLS_DIR=${TOOLS_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/genai-gateway-e2e/kind-$KIND_VERSION-kubectl-$KUBECTL_VERSION}
ARTIFACTS_DIR=${ARTIFACTS_DIR:-$PWD/e2e-artifacts}
KEEP_CLUSTER=${KEEP_CLUSTER:-0}
RPS=${RPS:-8}
STREAMS=${STREAMS:-8}
STREAM_WORDS=${STREAM_WORDS:-500}

NS=genai-gateway-dev
MON_NS=monitoring
SELECTOR=app.kubernetes.io/name=genai-gateway,app.kubernetes.io/component=server
LIMITED_KEY=gk_limited_local_development_only

t_start=$(date +%s)
work=$(mktemp -d)
followers=()

log() { printf '\n[%4ss] ==> %s\n' "$(($(date +%s) - t_start))" "$*"; }
fail() {
  printf '\nFAIL: %s\n' "$*" >&2
  exit 1
}

sha256() {
  if command -v sha256sum > /dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

fetch_tool() { # name url sha256
  local name=$1 url=$2 sum=$3
  if [[ -x "$TOOLS_DIR/$name" && "$(sha256 "$TOOLS_DIR/$name")" == "$sum" ]]; then return; fi
  mkdir -p "$TOOLS_DIR"
  curl -fsSL --retry 3 -o "$TOOLS_DIR/$name.download" "$url"
  local got
  got=$(sha256 "$TOOLS_DIR/$name.download")
  if [[ "$got" != "$sum" ]]; then
    rm -f "$TOOLS_DIR/$name.download"
    fail "checksum mismatch for $name: expected $sum, got $got"
  fi
  chmod +x "$TOOLS_DIR/$name.download"
  mv "$TOOLS_DIR/$name.download" "$TOOLS_DIR/$name"
}

collect_diagnostics() {
  mkdir -p "$ARTIFACTS_DIR"
  echo "collecting diagnostics in $ARTIFACTS_DIR" >&2
  cp "$work"/*.log "$ARTIFACTS_DIR/" 2> /dev/null || true
  {
    kubectl get nodes -o wide
    kubectl get all,endpointslices,networkpolicies,pdb,hpa,configmaps -A -o wide
  } > "$ARTIFACTS_DIR/resources.txt" 2>&1 || true
  kubectl get events -A --sort-by=.lastTimestamp > "$ARTIFACTS_DIR/events.txt" 2>&1 || true
  for ns in "$NS" "$MON_NS"; do
    kubectl -n "$ns" describe pods > "$ARTIFACTS_DIR/describe-pods-$ns.txt" 2>&1 || true
    for pod in $(kubectl -n "$ns" get pods -o name 2> /dev/null); do
      kubectl -n "$ns" logs "$pod" --all-containers --timestamps > "$ARTIFACTS_DIR/logs-$ns-${pod#pod/}.txt" 2>&1 || true
      kubectl -n "$ns" logs "$pod" --all-containers --timestamps --previous \
        > "$ARTIFACTS_DIR/logs-$ns-${pod#pod/}-previous.txt" 2> /dev/null || true
    done
  done
  kubectl -n kube-system logs -l app=kindnet --tail=500 > "$ARTIFACTS_DIR/kindnet.txt" 2>&1 || true
}

cleanup() {
  local rc=$?
  for pid in ${followers[@]+"${followers[@]}"}; do kill "$pid" 2> /dev/null || true; done
  if ((rc != 0)) && kind get clusters 2> /dev/null | grep -qx "$CLUSTER_NAME"; then
    collect_diagnostics
  fi
  if [[ "$KEEP_CLUSTER" == 1 ]]; then
    echo "keeping cluster $CLUSTER_NAME (kind delete cluster --name $CLUSTER_NAME)" >&2
  else
    kind delete cluster --name "$CLUSTER_NAME" > /dev/null 2>&1 || true
  fi
  rm -rf "$work"
  log "$( ((rc == 0)) && echo PASS || echo "FAILED (exit $rc)") in $(($(date +%s) - t_start))s"
  exit "$rc"
}

# Runs client.mjs in a short-lived pod and prints its RESULT json; fails if the pod fails.
client() { # namespace name args...
  local ns=$1 name=$2
  shift 2
  local args
  args=$(jq -cn --args '["/nodejs/bin/node", "/e2e/client.mjs"] + $ARGS.positional' -- "$@")
  kubectl apply -f - > /dev/null << EOF
apiVersion: v1
kind: Pod
metadata:
  name: $name
  namespace: $ns
  labels: { app.kubernetes.io/name: e2e-client }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  enableServiceLinks: false
  securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: client
      image: genai-gateway:e2e
      imagePullPolicy: IfNotPresent
      command: $args
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: e2e, mountPath: /e2e, readOnly: true }]
  volumes: [{ name: e2e, configMap: { name: e2e-scripts } }]
EOF
  local phase=""
  for _ in $(seq 1 120); do
    phase=$(kubectl -n "$ns" get pod "$name" -o jsonpath='{.status.phase}')
    [[ "$phase" == Succeeded || "$phase" == Failed ]] && break
    sleep 1
  done
  kubectl -n "$ns" logs "$name" > "$work/client-$name.log" 2>&1 || true
  local line
  line=$(grep '^RESULT ' "$work/client-$name.log" | tail -n 1 | cut -d' ' -f2-)
  kubectl -n "$ns" delete pod "$name" --wait=false > /dev/null
  echo "$line" | jq -c . >&2
  [[ "$phase" == Succeeded ]] || { cat "$work/client-$name.log" >&2; fail "client $name: phase $phase"; }
  echo "$line"
}

trap cleanup EXIT

# --- 1. tools --------------------------------------------------------------------------------------
log "tools: kind $KIND_VERSION, kubectl $KUBECTL_VERSION ($TOOLS_DIR)"
os=$(uname -s | tr '[:upper:]' '[:lower:]')
arch=$(uname -m)
case "$arch" in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; esac
platform="$os-$arch"
sums=$(checksums "$platform") || fail "unsupported platform $platform"
fetch_tool kind "https://github.com/kubernetes-sigs/kind/releases/download/$KIND_VERSION/kind-$platform" "${sums% *}"
fetch_tool kubectl "https://dl.k8s.io/release/$KUBECTL_VERSION/bin/$os/$arch/kubectl" "${sums#* }"
export PATH="$TOOLS_DIR:$PATH"
for tool in docker jq curl; do command -v "$tool" > /dev/null || fail "$tool is required"; done

# --- 2. image and cluster --------------------------------------------------------------------------
if ! docker image inspect "$IMAGE" > /dev/null 2>&1; then
  log "building $IMAGE"
  docker build -t "$IMAGE" "$repo"
fi
image_id=$(docker image inspect -f '{{.Id}}' "$IMAGE")
# The e2e overlay (overlay/kustomization.yaml) refers to the image as genai-gateway:e2e.
if [[ "$IMAGE" != genai-gateway:e2e ]]; then docker tag "$IMAGE" genai-gateway:e2e; fi

log "creating kind cluster $CLUSTER_NAME ($KIND_NODE_IMAGE)"
kind delete cluster --name "$CLUSTER_NAME" > /dev/null 2>&1 || true
kind create cluster --name "$CLUSTER_NAME" --image "$KIND_NODE_IMAGE" --wait 120s
kubectl config use-context "kind-$CLUSTER_NAME" > /dev/null

log "loading $IMAGE ($image_id) into the node as genai-gateway:e2e"
kind load docker-image genai-gateway:e2e --name "$CLUSTER_NAME"

# --- 3. deploy overlays/dev ------------------------------------------------------------------------
log "applying overlays/dev (through e2e/overlay: image genai-gateway:e2e)"
kubectl create namespace "$NS"
kubectl create namespace "$MON_NS"
kubectl apply -k "$here/overlay"
for ns in "$NS" "$MON_NS"; do
  kubectl -n "$ns" create configmap e2e-scripts \
    --from-file="$here/client.mjs" --from-file="$here/loadgen.mjs" > /dev/null
done
kubectl -n "$NS" rollout status deployment/redis --timeout=120s
kubectl -n "$NS" rollout status deployment/genai-gateway --timeout=180s

pods=()
pod_ips=()
admins=()
while read -r name ip; do
  pods+=("$name")
  pod_ips+=("$ip")
  admins+=("http://$ip:9090")
done < <(kubectl -n "$NS" get pods -l "$SELECTOR" -o jsonpath='{range .items[*]}{.metadata.name} {.status.podIP}{"\n"}{end}')
((${#pods[@]} >= 2)) || fail "expected at least 2 gateway pods, found ${#pods[@]}"
echo "pods: ${pods[*]} (${pod_ips[*]})"

# --- 4. checks -------------------------------------------------------------------------------------
log "probes on the admin port of every pod (from namespace $MON_NS)"
client "$MON_NS" probes probes "${admins[@]}" > /dev/null

log "completions through the Service (from namespace $NS)"
client "$NS" completions completions "http://genai-gateway" > /dev/null

log "shared rate limit: 14 requests of tenant limited (10/minute) over ${#pods[@]} pods"
burst=$(client "$MON_NS" burst burst "http://genai-gateway.$NS.svc" "$LIMITED_KEY" 14 "${admins[@]}")
ok=$(jq '.statuses["200"] // 0' <<< "$burst")
limited=$(jq '.statuses["429"] // 0' <<< "$burst")
serving=$(jq '[.perPod[] | select(((.["200"] // 0) + (.["429"] // 0)) > 0)] | length' <<< "$burst")
[[ "$ok" == 10 && "$limited" == 4 ]] || fail "expected 10 x 200 and 4 x 429, got $ok x 200 and $limited x 429"
# With per-pod (memory) limits, any split over two pods would admit more than 10.
((serving >= 2)) || fail "the burst reached only $serving pod(s); cannot show the limit is shared"

log "NetworkPolicy: from namespace $NS the admin port and Redis are closed, the API port is open"
redis_ip=$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=redis -o jsonpath='{.items[0].status.podIP}')
client "$NS" netpol-gateway netpol "${pod_ips[0]}" 8080 9090 > /dev/null
client "$NS" netpol-redis netpol "$redis_ip" - 6379 > /dev/null

log "pods run non-root with a read-only root filesystem"
for pod in "${pods[@]}"; do
  kubectl -n "$NS" get pod "$pod" -o json | jq -e '
    .spec.securityContext.runAsNonRoot == true and .spec.securityContext.runAsUser == 65532 and
    .spec.securityContext.seccompProfile.type == "RuntimeDefault" and
    .spec.automountServiceAccountToken == false and
    (.spec.containers[0].securityContext | .readOnlyRootFilesystem == true and
      .allowPrivilegeEscalation == false and .privileged == false and .capabilities.drop == ["ALL"]) and
    (.status.containerStatuses[0] | .ready == true and .restartCount == 0)' > /dev/null ||
    fail "$pod: security context or container status not as expected"
  # The image has no shell, but it has node: use it to look from inside the running container.
  inside=$(kubectl -n "$NS" exec "$pod" -c gateway -- /nodejs/bin/node -e '
    const fs = require("fs");
    const tryWrite = (p) => { try { fs.writeFileSync(p, "x"); return "written"; } catch (e) { return e.code; } };
    console.log(JSON.stringify({
      uid: process.getuid(), gid: process.getgid(),
      writes: { "/app/x": tryWrite("/app/x"), "/tmp/x": tryWrite("/tmp/x"), "/x": tryWrite("/x") },
      serviceAccountToken: fs.existsSync("/var/run/secrets/kubernetes.io/serviceaccount/token"),
    }));')
  echo "$pod $inside"
  jq -e '.uid == 65532 and .gid == 65532 and ([.writes[]] | all(. == "EROFS")) and .serviceAccountToken == false' \
    <<< "$inside" > /dev/null || fail "$pod: expected uid 65532, EROFS on every write and no token"
done

# --- 5. rolling update under load ------------------------------------------------------------------
log "rolling update under load: RPS=$RPS, STREAMS=$STREAMS x ~$STREAM_WORDS words"
kubectl apply -f - > /dev/null << EOF
apiVersion: v1
kind: Pod
metadata:
  name: loadgen
  namespace: $NS
  labels: { app.kubernetes.io/name: e2e-loadgen }
spec:
  restartPolicy: Never
  automountServiceAccountToken: false
  enableServiceLinks: false
  terminationGracePeriodSeconds: 120
  securityContext: { runAsNonRoot: true, runAsUser: 65532, runAsGroup: 65532, seccompProfile: { type: RuntimeDefault } }
  containers:
    - name: loadgen
      image: genai-gateway:e2e
      imagePullPolicy: IfNotPresent
      command: [/nodejs/bin/node, /e2e/loadgen.mjs]
      env:
        - { name: BASE_URL, value: "http://genai-gateway" }
        - { name: RPS, value: "$RPS" }
        - { name: STREAMS, value: "$STREAMS" }
        - { name: STREAM_WORDS, value: "$STREAM_WORDS" }
        - { name: MAX_SECONDS, value: "400" }
      securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
      volumeMounts: [{ name: e2e, mountPath: /e2e, readOnly: true }]
  volumes: [{ name: e2e, configMap: { name: e2e-scripts } }]
EOF
kubectl -n "$NS" wait --for=condition=Ready pod/loadgen --timeout=60s > /dev/null
# Warm-up: traffic flowing on every pod before the rollout starts.
sleep 10
kubectl -n "$NS" logs loadgen | tail -n 1

# Old pods' logs are gone once they are deleted: follow them from now on.
for pod in "${pods[@]}"; do
  kubectl -n "$NS" logs -f "$pod" > "$work/old-$pod.log" 2>&1 &
  followers+=($!)
done

rollout_start=$(date +%s)
kubectl -n "$NS" rollout restart deployment/genai-gateway
kubectl -n "$NS" rollout status deployment/genai-gateway --timeout=240s
for pod in "${pods[@]}"; do
  kubectl -n "$NS" wait --for=delete "pod/$pod" --timeout=120s > /dev/null 2>&1 || true
done
rollout_seconds=$(($(date +%s) - rollout_start))
echo "rollout and old pods' termination took ${rollout_seconds}s"
# Some traffic on the new pods only, then stop the load and let everything in flight finish.
sleep 5
kubectl -n "$NS" exec loadgen -- /nodejs/bin/node -e 'process.kill(1, "SIGTERM")'
for _ in $(seq 1 90); do
  phase=$(kubectl -n "$NS" get pod loadgen -o jsonpath='{.status.phase}')
  [[ "$phase" == Succeeded || "$phase" == Failed ]] && break
  sleep 1
done
kubectl -n "$NS" logs loadgen > "$work/loadgen.log" 2>&1
for pid in ${followers[@]+"${followers[@]}"}; do wait "$pid" 2> /dev/null || true; done
followers=()

summary=$(grep '^SUMMARY ' "$work/loadgen.log" | cut -d' ' -f2-) || fail "loadgen printed no summary (phase $phase)"
jq -c '{durationMs, requests, streams, failures: (.failures | length)}' <<< "$summary"

drained=0
for pod in "${pods[@]}"; do
  f="$work/old-$pod.log"
  grep -q '"msg":"shutdown complete"' "$f" || { tail -n 20 "$f" >&2; fail "$pod: no 'shutdown complete' in its log"; }
  in_flight=$(grep '"msg":"listener closed; draining in-flight requests"' "$f" | jq '.inFlight')
  echo "$pod: drained with $in_flight request(s) in flight, then 'shutdown complete'"
  drained=$((drained + in_flight))
done

failed=$(jq '.requests.failed + .streams.failed' <<< "$summary")
if ((failed > 0)); then
  jq '.failures' <<< "$summary" >&2
  fail "$failed request(s) or stream(s) failed during the rolling update"
fi
jq -e '.requests.sent > 0 and .streams.started > 0 and .streams.completed == .streams.started' <<< "$summary" > /dev/null ||
  fail "unexpected loadgen summary: $summary"
((drained > 0)) || fail "no request was in flight when the old pods drained: the test did not exercise the drain"

log "rolling update: $(jq -r '"\(.requests.sent) requests (\(.requests.failed) failed), \(.streams.started) streams (\(.streams.completed) completed with [DONE])"' <<< "$summary"); $drained in flight at the old pods' drain"
