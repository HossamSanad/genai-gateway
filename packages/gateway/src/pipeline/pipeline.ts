import type { ChatChunk, ChatRequest, ChatResponse, TemplateRef, Tenant } from '../domain/index.js';
import type { Tracer } from '../observability/index.js';

export interface PipelineContext {
  tenant: Tenant;
  requestId: string;
  /** Per-request scratch space shared by modules (e.g. the masking placeholder map). */
  state: Map<string, unknown>;
  /** The request's template reference, when it uses one instead of `messages`. */
  template?: TemplateRef;
}

export interface PipelineModule {
  /** Also the key of the tenant's `pipeline` switch; modules without a switch are always on. */
  readonly name: string;
  onRequest?(req: ChatRequest, ctx: PipelineContext): Promise<ChatRequest> | ChatRequest;
  onResponse?(res: ChatResponse, ctx: PipelineContext): Promise<ChatResponse> | ChatResponse;
  /** Wraps the outgoing chunk stream; used for streaming unmasking and filtering. */
  onStream?(chunks: AsyncIterable<ChatChunk>, ctx: PipelineContext): AsyncIterable<ChatChunk>;
}

export function isModuleEnabled(tenant: Tenant, moduleName: string): boolean {
  const setting = Object.entries(tenant.pipeline).find(([name]) => name === moduleName);
  return setting?.[1] !== false;
}

/**
 * Runs modules in configured order on the way in and in reverse order on the way out, skipping
 * modules the tenant has switched off.
 */
export class Pipeline {
  constructor(
    private readonly modules: readonly PipelineModule[],
    private readonly tracer: Tracer,
  ) {}

  get moduleNames(): string[] {
    return this.modules.map((module) => module.name);
  }

  async processRequest(req: ChatRequest, ctx: PipelineContext): Promise<ChatRequest> {
    let current = req;
    for (const module of this.enabled(ctx.tenant)) {
      const onRequest = module.onRequest?.bind(module);
      if (!onRequest) continue;
      current = await this.tracer.inSpan(
        `pipeline.${module.name}`,
        { 'gateway.pipeline.module': module.name, 'gateway.pipeline.stage': 'request' },
        async () => onRequest(current, ctx),
      );
    }
    return current;
  }

  async processResponse(res: ChatResponse, ctx: PipelineContext): Promise<ChatResponse> {
    let current = res;
    for (const module of this.enabled(ctx.tenant).reverse()) {
      const onResponse = module.onResponse?.bind(module);
      if (!onResponse) continue;
      current = await this.tracer.inSpan(
        `pipeline.${module.name}`,
        { 'gateway.pipeline.module': module.name, 'gateway.pipeline.stage': 'response' },
        async () => onResponse(current, ctx),
      );
    }
    return current;
  }

  /**
   * Wraps `chunks` so the last module sees the provider's chunks first and the first module
   * produces what the client receives, mirroring `processResponse`.
   */
  processStream(chunks: AsyncIterable<ChatChunk>, ctx: PipelineContext): AsyncIterable<ChatChunk> {
    let current = chunks;
    for (const module of this.enabled(ctx.tenant).reverse()) {
      if (module.onStream) current = module.onStream(current, ctx);
    }
    return current;
  }

  private enabled(tenant: Tenant): PipelineModule[] {
    return this.modules.filter((module) => isModuleEnabled(tenant, module.name));
  }
}
