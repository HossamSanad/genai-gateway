// Container health check for the shell-less runtime image (no curl, no wget): exits 0 when the
// gateway's readiness endpoint answers 200, 1 otherwise. Used by the Dockerfile HEALTHCHECK and by
// docker compose; Kubernetes uses its own HTTP probes instead.
//
//   HEALTHCHECK_URL  default http://127.0.0.1:8080/readyz (use the admin port when one is set)
const url = process.env.HEALTHCHECK_URL ?? 'http://127.0.0.1:8080/readyz';

try {
  const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
  process.exit(response.status === 200 ? 0 : 1);
} catch {
  process.exit(1);
}
