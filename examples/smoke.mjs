// Starts the built gateway with the example config on a free loopback port, runs the quickstart,
// resilience and tool-calling examples against it, and checks their output. Run `npm run build`
// first.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

const checks = {
  quickstart: [
    /^Models: default, resilient$/m,
    /^Completion: This is a deterministic mock response from mock-1\. You said: What does an LLM gateway do\?$/m,
    /served by mock\/mock-1 in 1 upstream attempt\(s\)/,
    /^Stream: This is a deterministic mock response from mock-1\. You said: Stream this sentence back to me\.$/m,
    /^ {2}usage=\{"prompt_tokens":\d+,"completion_tokens":\d+,"total_tokens":\d+\}$/m,
    /^Template \(summarize\): .*You said: Gateways centralise auth, limits and routing\.$/m,
  ],
  resilience: [
    /request 1: served by mock\/mock-1 after \d+ upstream attempt\(s\)/,
    /request 2: served by mock\/mock-1/,
    /unknown model: 404 model_not_found/,
    /blocked input: 400 content_filtered/,
    /bad template: 400 template_error/,
    /wrong key: 401 invalid_api_key/,
    /burst of \d+: 429 rate_limit_exceeded, retryAfterMs=\d+/,
    /with retries: succeeded after \d attempt\(s\)/,
  ],
  'tool-calling': [
    /^Turn 1: finish_reason=tool_calls usage=\{"prompt_tokens":\d+,"completion_tokens":\d+,"total_tokens":\d+\}$/m,
    /^ {2}tool lookup_order received \{"email":"jane\.doe@example\.com"\}$/m,
    /^ {2}tool get_time received \{\}$/m,
    /^Turn 2: finish_reason=stop /m,
    /^Answer: .*Tool results: \{"email":"jane\.doe@example\.com","orders":\[\{"id":"A-1042","status":"shipped"\}\]\} \| \{"utc":"\d{4}-\d\d-\d\dT\d\d:\d\d"\}$/m,
  ],
};

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitUntilReady(url, gateway) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (gateway.exitCode !== null) throw new Error(`gateway exited with ${gateway.exitCode}`);
    try {
      if ((await fetch(`${url}/readyz`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('gateway did not become ready');
}

function run(example, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [`examples/${example}/index.mjs`], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve(output);
      else reject(new Error(`${example} exited with ${code}:\n${output}`));
    });
  });
}

const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const gateway = spawn(process.execPath, ['packages/gateway/dist/index.js'], {
  cwd: root,
  env: {
    ...process.env,
    GATEWAY_CONFIG: 'gateway.config.example.yaml',
    HOST: '127.0.0.1',
    PORT: String(port),
    LOG_LEVEL: 'warn',
  },
  stdio: ['ignore', 'ignore', 'inherit'],
});

let failed = false;
try {
  await waitUntilReady(url, gateway);
  for (const [example, patterns] of Object.entries(checks)) {
    const output = await run(example, { ...process.env, GATEWAY_URL: url });
    const missing = patterns.filter((pattern) => !pattern.test(output));
    if (missing.length > 0) {
      failed = true;
      console.error(`✗ ${example}: output does not match ${missing.join(', ')}\n${output}`);
    } else {
      console.log(`✓ ${example}`);
    }
  }
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  if (gateway.exitCode === null) {
    gateway.kill('SIGTERM');
    await once(gateway, 'exit');
  }
}
process.exitCode = failed ? 1 : 0;
