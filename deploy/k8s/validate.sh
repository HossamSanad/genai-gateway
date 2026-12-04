#!/usr/bin/env bash
# Renders the base and every overlay with kustomize and validates the result against the
# Kubernetes OpenAPI schemas (and the Prometheus Operator CRD schemas) with kubeconform.
#
#   deploy/k8s/validate.sh                 # uses kustomize + kubeconform from PATH
#   KUBERNETES_VERSION=1.32.0 deploy/k8s/validate.sh
#
# Also checks that every gateway config shipped for Kubernetes passes the gateway's own schema
# when packages/gateway has been built (npm run build).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
k8s_version=${KUBERNETES_VERSION:-1.31.0}
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

for target in base overlays/dev overlays/prod e2e/overlay; do
  name=${target//\//-}
  echo "--- kustomize build $target"
  kustomize build "$here/$target" > "$out/$name.yaml"
  kubeconform -strict -summary \
    -kubernetes-version "$k8s_version" \
    -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
    "$out/$name.yaml"
done

# The PrometheusRule must be generated from the canonical rule files.
"$here/components/monitoring/generate-prometheusrule.sh" > /dev/null
if ! git -C "$repo" diff --quiet -- deploy/k8s/components/monitoring/prometheusrule.yaml; then
  echo "prometheusrule.yaml is out of date: run deploy/k8s/components/monitoring/generate-prometheusrule.sh" >&2
  git -C "$repo" diff -- deploy/k8s/components/monitoring/prometheusrule.yaml >&2
  exit 1
fi

if [[ -f "$repo/packages/gateway/dist/config/index.js" ]]; then
  echo "--- gateway config schema"
  node "$here/../scripts/check-gateway-config.mjs" \
    "$here/base/gateway.config.yaml" \
    "$here/overlays/prod/gateway.config.yaml" \
    "$repo/deploy/compose/gateway.config.yaml"
else
  echo "--- gateway config schema: skipped (run npm run build first)"
fi
