// Quickstart: list models, then a non-streamed, a streamed and a templated chat completion.
import { GatewayClient } from '@genai-gateway/sdk';

const client = new GatewayClient({
  baseUrl: process.env.GATEWAY_URL ?? 'http://localhost:8080',
  // The demo key from gateway.config.example.yaml; local use only.
  apiKey: process.env.GATEWAY_API_KEY ?? 'gk_demo_local_development_only',
});

const models = await client.models.list();
console.log(`Models: ${models.data.map((m) => m.id).join(', ')}`);

// Non-streaming, with response metadata.
const { data: completion, meta } = await client.chat.completions
  .create({
    model: 'default',
    messages: [
      { role: 'system', content: 'You are terse.' },
      { role: 'user', content: 'What does an LLM gateway do?' },
    ],
  })
  .withMeta();
console.log(`\nCompletion: ${completion.choices[0]?.message.content}`);
console.log(
  `  finish_reason=${completion.choices[0]?.finish_reason} usage=${JSON.stringify(completion.usage)}`,
);
console.log(
  `  served by ${meta.provider}/${meta.upstreamModel} in ${meta.upstreamAttempts} upstream attempt(s); ` +
    `rate limit ${meta.rateLimit?.remaining}/${meta.rateLimit?.limit} left; request ${meta.requestId}`,
);

// Streaming: print deltas as they arrive.
const stream = await client.chat.completions.create({
  model: 'default',
  messages: [{ role: 'user', content: 'Stream this sentence back to me.' }],
  stream: true,
});
process.stdout.write('\nStream: ');
let usage;
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
  usage = chunk.usage ?? usage;
}
console.log(`\n  usage=${JSON.stringify(usage)}`);

// A prompt template from the gateway's config, collected into one result.
const summary = await client.chat.completions.create({
  model: 'default',
  template: {
    id: 'summarize',
    variables: { text: 'Gateways centralise auth, limits and routing.' },
  },
  stream: true,
});
const { text, finishReason } = await summary.collect();
console.log(`\nTemplate (summarize): ${text}\n  finish_reason=${finishReason}`);
