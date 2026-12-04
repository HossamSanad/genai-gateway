// In-cluster checks for deploy/k8s/e2e/e2e.sh, run in a pod on the gateway image's Node.js
// runtime (no curl in a distroless image). Each mode prints one line `RESULT {json}` and exits
// non-zero if its own expectation fails; e2e.sh asserts on the JSON as well.
//
//   node client.mjs probes <admin-url>...          /healthz and /readyz on every pod's admin port
//   node client.mjs completions <base-url>         one non-streaming and one streaming completion
//   node client.mjs burst <base-url> <key> <n> <admin-url>...
//                                                  n requests, each on a new connection (so the
//                                                  Service spreads them over the pods), and the
//                                                  per-pod share taken from each pod's metrics
//   node client.mjs netpol <host> <open-port|-> <blocked-port>...
//                                                  TCP connects: the open port must connect (the
//                                                  control), every blocked port must not
import http from 'node:http';
import net from 'node:net';

const [mode, ...args] = process.argv.slice(2);
const DEMO_KEY = process.env.API_KEY ?? 'gk_demo_local_development_only';

function result(ok, details) {
  console.log(`RESULT ${JSON.stringify({ mode, ok, ...details })}`);
  process.exit(ok ? 0 : 1);
}

// One request on a fresh connection (agent: false): no keep-alive, so kube-proxy picks a pod
// for every request.
function request(url, { method = 'GET', headers = {}, body, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false, timeout: timeoutMs }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

const chat = (base, key, payload) =>
  request(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'default',
      messages: [{ role: 'user', content: 'e2e' }],
      ...payload,
    }),
  });

async function chatCounter(adminUrl) {
  const { body } = await request(`${adminUrl}/metrics`);
  const counts = {};
  for (const line of body.split('\n')) {
    const m = line.match(
      /^gateway_http_requests_total\{route="\/v1\/chat\/completions",method="POST",status="(\d+)"\} (\d+)/,
    );
    if (m) counts[m[1]] = Number(m[2]);
  }
  return counts;
}

switch (mode) {
  case 'probes': {
    const pods = [];
    for (const admin of args) {
      const health = await request(`${admin}/healthz`);
      const ready = await request(`${admin}/readyz`);
      pods.push({
        admin,
        healthz: health.status,
        healthzStatus: JSON.parse(health.body).status,
        readyz: ready.status,
        readyzStatus: JSON.parse(ready.body).status,
      });
    }
    result(
      pods.length > 0 &&
        pods.every(
          (p) =>
            p.healthz === 200 &&
            p.healthzStatus === 'ok' &&
            p.readyz === 200 &&
            p.readyzStatus === 'ready',
        ),
      { pods },
    );
    break;
  }
  case 'completions': {
    const [base] = args;
    const plain = await chat(base, DEMO_KEY, {});
    const plainBody = JSON.parse(plain.body);
    const stream = await chat(base, DEMO_KEY, {
      stream: true,
      messages: [{ role: 'user', content: 'stream e2e please' }],
    });
    const events = stream.body.split('\n').filter((l) => l.startsWith('data: '));
    const details = {
      plain: {
        status: plain.status,
        object: plainBody.object,
        provider: plain.headers['x-gateway-provider'],
      },
      stream: {
        status: stream.status,
        contentType: stream.headers['content-type'],
        events: events.length,
        last: events.at(-1),
      },
    };
    result(
      plain.status === 200 &&
        plainBody.object === 'chat.completion' &&
        (plainBody.choices?.[0]?.message?.content ?? '').length > 0 &&
        stream.status === 200 &&
        details.stream.contentType?.startsWith('text/event-stream') &&
        events.length >= 3 &&
        events.at(-1) === 'data: [DONE]',
      details,
    );
    break;
  }
  case 'burst': {
    const [base, key, n, ...admins] = args;
    const before = await Promise.all(admins.map(chatCounter));
    const statuses = {};
    for (let i = 0; i < Number(n); i++) {
      const { status } = await chat(base, key, {});
      statuses[status] = (statuses[status] ?? 0) + 1;
    }
    const after = await Promise.all(admins.map(chatCounter));
    const perPod = admins.map((admin, i) => {
      const delta = {};
      for (const code of Object.keys(after[i])) {
        const d = after[i][code] - (before[i][code] ?? 0);
        if (d) delta[code] = d;
      }
      return { admin, ...delta };
    });
    // e2e.sh checks the numbers against the tenant's budget.
    result(true, { statuses, perPod });
    break;
  }
  case 'netpol': {
    const [host, open, ...blocked] = args;
    const connect = (port) =>
      new Promise((resolve) => {
        const socket = net.connect({ host, port: Number(port), timeout: 3000 });
        const done = (outcome) => {
          socket.destroy();
          resolve(outcome);
        };
        socket.on('connect', () => done('connected'));
        socket.on('timeout', () => done('timeout'));
        socket.on('error', (error) => done(error.code ?? error.message));
      });
    // "-": no open port on this host (its control is elsewhere, e.g. the gateway reaching Redis).
    const control = open === '-' ? 'connected' : await connect(open);
    const ports = {};
    for (const port of blocked) ports[port] = await connect(port);
    result(control === 'connected' && Object.values(ports).every((o) => o !== 'connected'), {
      host,
      open: { [open]: control },
      blocked: ports,
    });
    break;
  }
  default:
    console.error(`unknown mode ${mode}`);
    process.exit(2);
}
