# Deploying genai-gateway

| Path                                | What                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------ |
| `../Dockerfile`                     | Multi-stage build, distroless Node.js 22 runtime, non-root, read-only    |
| `docker/healthcheck.mjs`            | Container health check for the shell-less image                          |
| `compose/`                          | Local stack: 2 replicas, nginx, Redis, Prometheus, Grafana, OTel, Jaeger |
| `observability/prometheus/rules/`   | Alerting rules and SLO recording rules + burn-rate alerts                |
| `observability/prometheus/tests/`   | `promtool test rules` unit tests for every alert                         |
| `observability/grafana/dashboards/` | Grafana dashboard (`genai-gateway`)                                      |
| `k8s/`                              | Kustomize base, `dev` and `prod` overlays, monitoring component          |
| `scripts/smoke-test.sh`             | Container smoke test used by CI and the release workflow                 |

## Container image

```sh
docker build --build-arg GIT_COMMIT="$(git rev-parse HEAD)" -t genai-gateway .
docker run --rm --read-only --cap-drop ALL -p 8080:8080 \
  -v "$PWD/gateway.config.example.yaml:/etc/genai-gateway/gateway.config.yaml:ro" genai-gateway
deploy/scripts/smoke-test.sh genai-gateway   # what CI runs
```

- Runs as UID 65532, needs no writable path, so `--read-only` / `readOnlyRootFilesystem` work.
- The config is read from `/etc/genai-gateway/gateway.config.yaml` (`GATEWAY_CONFIG`).
- `node` is PID 1 and handles SIGTERM itself: readiness turns `shutting_down` while the listener
  keeps serving for `server.shutdownDelayMs`, then in-flight requests and streams drain for up to
  `server.shutdownGraceMs`, and the process exits 0. A second signal (more than 0.5 s
  after the first) exits at once.
- `GIT_COMMIT` and `VERSION` build args end up in `gateway_build_info{revision,version}`.
- The Docker `HEALTHCHECK` probes `/readyz` on `HEALTHCHECK_URL` (default
  `http://127.0.0.1:8080/readyz`; set it to the admin port when `server.adminPort` is used).
- Releases (`v*` tags) are published to `ghcr.io/hossamsanad/genai-gateway` for amd64 and arm64,
  signed keylessly with cosign and attested (SLSA provenance, SPDX SBOM). Verify before deploying:

  ```sh
  cosign verify ghcr.io/hossamsanad/genai-gateway@sha256:<digest> \
    --certificate-identity https://github.com/HossamSanad/genai-gateway/.github/workflows/release.yml@refs/tags/<tag> \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
  gh attestation verify oci://ghcr.io/hossamsanad/genai-gateway@sha256:<digest> -R HossamSanad/genai-gateway
  ```

## Local stack (docker compose)

```sh
docker compose -f deploy/compose/compose.yaml up -d --build
deploy/compose/traffic.sh                         # mixed traffic so every panel has data
docker compose -f deploy/compose/compose.yaml down -v
```

| URL                    | Service                                                               |
| ---------------------- | --------------------------------------------------------------------- |
| http://localhost:8080  | Gateway API through nginx (round-robin over `gateway-1`, `gateway-2`) |
| http://localhost:3000  | Grafana, dashboard "genai-gateway" (anonymous viewer; admin/admin)    |
| http://localhost:9090  | Prometheus: targets, rules, alerts                                    |
| http://localhost:16686 | Jaeger: traces of service `genai-gateway`                             |

The stack needs no API keys: `compose/gateway.config.yaml` uses mock providers, one of them flaky
(retries) and one always failing (circuit breaker + fallback). Demo keys:
`gk_demo_local_development_only` (tenant `demo`) and `gk_limited_local_development_only` (tenant
`limited`, 10 requests/minute, 5000 tokens/day).

**Limits are shared across replicas** because `limits.store` is `redis`. Send 14 requests as the
`limited` tenant; nginx spreads them over both replicas, and exactly 10 succeed:

```sh
for i in $(seq 14); do
  curl -s -o /dev/null -w '%{http_code}\n' -H 'Authorization: Bearer gk_limited_local_development_only' \
    -H 'content-type: application/json' -d '{"model":"default","messages":[{"role":"user","content":"hi"}]}' \
    http://localhost:8080/v1/chat/completions
done | sort | uniq -c        # 10 x 200, 4 x 429
```

With `store: memory` each replica would admit 10 (20 in total).

Real providers: uncomment them in `compose/gateway.config.yaml`, put the keys in
`deploy/compose/.env` (git-ignored) and pass them through in `compose.yaml` (commented lines in the
`x-gateway` block).

Scaling: the two replicas are named services so Prometheus and the dashboard show them per
replica. For a third, copy the `gateway-2` block and add it to `compose/nginx.conf` and
`compose/prometheus.yml`.

## Kubernetes

```
k8s/
├── base/                     Deployment, Services (public + admin), ConfigMap, HPA, PDB,
│                             NetworkPolicy, ServiceAccount
├── components/monitoring/    ServiceMonitor + PrometheusRule (Prometheus Operator)
└── overlays/
    ├── dev/                  in-cluster Redis, mock providers, small requests
    └── prod/                 real providers, managed Redis, 3+ replicas, monitoring
```

Requires Kubernetes 1.30+ (`preStop.sleep`, `matchLabelKeys` in topology spread).

**Dev** (kind, minikube, k3d):

```sh
kubectl create namespace genai-gateway-dev
kubectl apply -k deploy/k8s/overlays/dev
kubectl -n genai-gateway-dev port-forward svc/genai-gateway 8080:80
```

**Prod**: create the Secret first; it is never part of the manifests.

```sh
kubectl create namespace genai-gateway
kubectl -n genai-gateway create secret generic genai-gateway-secrets \
  --from-literal=redis-url='rediss://:<password>@<redis-host>:6380' \
  --from-literal=openai-api-key='<key>' \
  --from-literal=anthropic-api-key='<key>'
kubectl apply -k deploy/k8s/overlays/prod
```

In a real setup the Secret comes from a secret manager (External Secrets Operator, Sealed
Secrets, CSI driver) rather than `kubectl create`. Before applying prod, set: tenant key hashes and
model ids in `overlays/prod/gateway.config.yaml`, the managed Redis CIDR in the NetworkPolicy patch,
and the image digest (`kustomize edit set image ghcr.io/hossamsanad/genai-gateway@sha256:...`).

Design notes (details in comments in the manifests):

- **Probes** on the admin port: startup and liveness on `/healthz` (process only, never
  dependencies, so a Redis outage cannot cause restarts), readiness on `/readyz` (503 until Redis
  has been reached once, and from SIGTERM on).
- **Shutdown**: `preStop` sleep 5 s (endpoint removal propagates) + `shutdownDelayMs` 5 s (unready
  but still serving; responses close their keep-alive connections) + `shutdownGraceMs` 40 s (drain
  of in-flight requests and SSE streams) + 10 s margin = `terminationGracePeriodSeconds: 60`. The
  reasoning is in the Deployment's comments and the [runbook](../docs/runbook.md#shutdown-and-rollouts).
- **Rollouts**: `maxUnavailable: 0`, `maxSurge: 1`; a config change rolls the pods (hashed
  ConfigMap name).
- **Security**: non-root, read-only root filesystem, all capabilities dropped, seccomp
  `RuntimeDefault`, no service account token. NetworkPolicy: API port open, admin port only from
  namespace `monitoring`, egress only to DNS, Redis, the OTLP collector (namespace `observability`)
  and HTTPS to public addresses (private ranges and the metadata endpoint excluded).
- **Metrics**: ServiceMonitor (Prometheus Operator) on the admin Service; `job="genai-gateway"`.
  The PrometheusRule is generated from `observability/prometheus/rules` by
  `components/monitoring/generate-prometheusrule.sh`; CI fails if it is out of date.

Validate locally (what CI runs): `npm run build && deploy/k8s/validate.sh` (needs `kustomize`,
`kubeconform`, `yq`).

## Observability assets

- Alerts (`gateway-alerts.yml`) and SLOs (`gateway-slo.yml`: 99.5 % availability, 99 % of streams
  with first token within 4 s, multi-window burn-rate alerts). Every alert has a `runbook_url`
  pointing at `docs/runbook.md`.
- Test the rules: `cd deploy/observability/prometheus/tests && promtool test rules *.test.yml`.
- The dashboard is provisioned automatically in compose; elsewhere import
  `observability/grafana/dashboards/genai-gateway.json` and pick the Prometheus data source.
