import cds from '@sap/cds';
import { GatewayApiError, GatewayClient, GatewayError } from '@genai-gateway/sdk';

const LOG = cds.log('summarize');

export default class SummarizeService extends cds.ApplicationService {
  init() {
    const { credentials } = cds.env.requires['genai-gateway'];
    // The key is a secret: environment only, never in package.json or .cdsrc.json.
    const apiKey = process.env.GATEWAY_API_KEY;
    if (!apiKey) throw new Error('Set GATEWAY_API_KEY to an API key of the gateway.');
    const gateway = new GatewayClient({
      baseUrl: process.env.GATEWAY_URL ?? credentials.url,
      apiKey,
      timeoutMs: 30_000,
    });

    this.on('summarize', async (req) => {
      try {
        const { data, meta } = await gateway.chat.completions
          .create(
            {
              model: credentials.model,
              template: { id: 'summarize', variables: { text: req.data.text } },
            },
            // CAP's request id doubles as the gateway's, so one id finds both log lines.
            { headers: { 'x-request-id': cds.context.id } },
          )
          .withMeta();
        return {
          summary: data.choices[0]?.message.content ?? '',
          provider: meta.provider,
          model: meta.upstreamModel,
          totalTokens: data.usage.total_tokens,
          requestId: meta.requestId,
        };
      } catch (error) {
        if (!(error instanceof GatewayError)) throw error;
        LOG.warn('gateway call failed:', error.name, error.code ?? '', error.requestId ?? '');
        if (!(error instanceof GatewayApiError)) {
          return req.reject(503, 'The AI service is not reachable. Try again later.');
        }
        switch (error.code) {
          case 'content_filtered':
            return req.reject(400, 'The text was rejected by the content policy.');
          case 'rate_limit_exceeded':
          case 'quota_exceeded':
            return req.reject(429, 'The AI service is busy. Try again later.');
          default:
            return req.reject(502, `The AI service failed (${error.code ?? error.status}).`);
        }
      }
    });

    return super.init();
  }
}
