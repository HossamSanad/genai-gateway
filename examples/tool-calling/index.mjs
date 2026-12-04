// Tool calling: a minimal agent loop on the SDK. The model asks for tools, this script runs them
// and sends the results back until the model answers in text. Masking is on in the example
// config, so the model only ever sees a placeholder for the e-mail address, while the tool
// receives the real one.
import { GatewayClient, parseToolArguments } from '@genai-gateway/sdk';

const client = new GatewayClient({
  baseUrl: process.env.GATEWAY_URL ?? 'http://localhost:8080',
  // The demo key from gateway.config.example.yaml; local use only.
  apiKey: process.env.GATEWAY_API_KEY ?? 'gk_demo_local_development_only',
});

const tools = [
  {
    type: 'function',
    function: {
      name: 'get_time',
      description: 'Returns the current time in UTC.',
      parameters: { type: 'object', properties: {} },
    },
  },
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
];

const ORDERS = { 'jane.doe@example.com': [{ id: 'A-1042', status: 'shipped' }] };

const implementations = {
  get_time: () => ({ utc: new Date().toISOString().slice(0, 16) }),
  lookup_order: ({ email }) => ({ email, orders: ORDERS[email] ?? [] }),
};

function runTool(call) {
  const args = parseToolArguments(call);
  if (!args.ok) return { error: args.error };
  const implementation = implementations[call.name];
  if (!implementation) return { error: `unknown tool ${call.name}` };
  console.log(`  tool ${call.name} received ${JSON.stringify(args.value)}`);
  return implementation(args.value);
}

// The mock provider calls a tool when the last user message says `call:<name>`, taking
// arguments from `name=value` pairs; a real model decides from the conversation on its own.
const messages = [
  {
    role: 'user',
    content:
      'Where is my order, and what time is it? My e-mail is jane.doe@example.com. ' +
      'call:lookup_order email=jane.doe@example.com call:get_time',
  },
];
console.log(`User: ${messages[0].content}`);

for (let turn = 1; turn <= 4; turn += 1) {
  // Streamed: collect() assembles the argument fragments of each call.
  const stream = await client.chat.completions.create({
    model: 'default',
    messages,
    tools,
    stream: true,
  });
  const { text, toolCalls, finishReason, usage } = await stream.collect();
  console.log(`\nTurn ${turn}: finish_reason=${finishReason} usage=${JSON.stringify(usage)}`);
  if (finishReason !== 'tool_calls') {
    console.log(`Answer: ${text}`);
    break;
  }
  messages.push({
    role: 'assistant',
    content: text || null,
    tool_calls: toolCalls.map((call) => ({
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    })),
  });
  for (const call of toolCalls) {
    console.log(`  model called ${call.name}(${call.arguments})`);
    const result = runTool(call);
    messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  }
}
