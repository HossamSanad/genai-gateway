// Measures, against a real model behind the gateway, how often masking round trips survive and
// how reliably the model calls tools, with the same requests sent straight to Ollama (no
// gateway, no masking) as the control. The numbers in docs/live-testing.md come from this script.
//
//   GATEWAY_CONFIG=examples/ollama/gateway.config.yaml npm start      # terminal 1
//   node examples/ollama/measure.mjs                                    # terminal 2
//
// RUNS (default 20), GATEWAY_URL, OLLAMA_BASE_URL and OLLAMA_MODEL change the defaults.
const gatewayUrl = process.env.GATEWAY_URL ?? 'http://localhost:8080';
const ollamaUrl = process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434/v1';
const model = process.env.OLLAMA_MODEL ?? 'qwen2.5:1.5b';
const runs = Number(process.env.RUNS ?? 20);

const values = {
  email: 'jane.doe@example.com',
  iban: 'DE89 3704 0044 0532 0130 00',
  card: '4111 1111 1111 1111',
};
const repeatPrompt = `Repeat these three values back exactly as written, one per line, with nothing else:\n${values.email}\n${values.iban}\n${values.card}`;
const orderPrompt = `Where is my order? My e-mail is ${values.email}.`;
const tools = [
  {
    type: 'function',
    function: {
      name: 'lookup_order',
      description: 'Finds the orders placed with an e-mail address.',
      parameters: {
        type: 'object',
        properties: { email: { type: 'string', description: 'The customer e-mail address' } },
        required: ['email'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_time',
      description: 'Returns the current time in UTC.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

async function chat(viaGateway, body) {
  const url = viaGateway ? `${gatewayUrl}/v1/chat/completions` : `${ollamaUrl}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer gk_demo_local_development_only',
    },
    body: JSON.stringify({ ...body, model: viaGateway ? 'ollama' : model }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  if (!body.stream) {
    const { choices } = await res.json();
    const message = choices[0].message;
    return {
      text: message.content ?? '',
      calls: (message.tool_calls ?? []).map((c) => c.function),
      finish: choices[0].finish_reason,
    };
  }
  const result = { text: '', calls: [], finish: undefined };
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const choice = JSON.parse(line.slice(6)).choices?.[0];
    if (!choice) continue;
    result.finish = choice.finish_reason ?? result.finish;
    result.text += choice.delta?.content ?? '';
    for (const fragment of choice.delta?.tool_calls ?? []) {
      const call = (result.calls[fragment.index] ??= { name: '', arguments: '' });
      call.name ||= fragment.function?.name ?? '';
      call.arguments += fragment.function?.arguments ?? '';
    }
  }
  return result;
}

function argumentsOf(call) {
  try {
    return JSON.parse(call.arguments);
  } catch {
    return undefined;
  }
}

async function measure(label, viaGateway, stream) {
  let allValues = 0;
  let called = 0;
  let realAddress = 0;
  for (let i = 0; i < runs; i += 1) {
    const repeated = await chat(viaGateway, {
      stream,
      messages: [{ role: 'user', content: repeatPrompt }],
    });
    if (Object.values(values).every((v) => repeated.text.includes(v))) allValues += 1;
    const answer = await chat(viaGateway, {
      stream,
      tools,
      messages: [{ role: 'user', content: orderPrompt }],
    });
    if (answer.calls.length > 0) called += 1;
    if (
      answer.calls.some((c) => c.name === 'lookup_order' && argumentsOf(c)?.email === values.email)
    ) {
      realAddress += 1;
    }
  }
  console.log(
    `${label.padEnd(34)} values repeated: ${allValues}/${runs}   tool called: ${called}/${runs}   lookup_order got the address: ${realAddress}/${runs}`,
  );
}

console.log(`${model}, ${runs} runs each\n`);
await measure('gateway, masking on, non-streamed', true, false);
await measure('gateway, masking on, streamed', true, true);
await measure('Ollama directly (control)', false, false);
