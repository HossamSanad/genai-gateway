import type { TemplateConfig } from '../config/index.js';
import type { ChatMessage, ChatRequest } from '../domain/index.js';
import { GatewayError } from '../errors.js';
import type { PipelineContext, PipelineModule } from './pipeline.js';

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

interface CompiledTemplate {
  messages: readonly ChatMessage[];
  variables: ReadonlySet<string>;
}

/**
 * Resolves `template.id` + `variables` into messages. Substitution is a single pass over the
 * template text, so variable values are inserted as data and never scanned for placeholders.
 */
export class TemplatingModule implements PipelineModule {
  readonly name = 'templating';
  private readonly templates: ReadonlyMap<string, CompiledTemplate>;

  constructor(templates: readonly TemplateConfig[]) {
    this.templates = new Map(
      templates.map((template) => [
        template.id,
        {
          messages: template.messages,
          variables: new Set(
            template.messages.flatMap((m) =>
              [...m.content.matchAll(PLACEHOLDER)].map((x) => x[1] ?? ''),
            ),
          ),
        },
      ]),
    );
  }

  onRequest(req: ChatRequest, ctx: PipelineContext): ChatRequest {
    const ref = ctx.template;
    if (!ref) return req;

    const template = this.templates.get(ref.id);
    if (!template) {
      throw new GatewayError('template_error', `Unknown template "${ref.id}".`);
    }
    const provided = new Set(Object.keys(ref.variables));
    const missing = [...template.variables].filter((name) => !provided.has(name));
    if (missing.length > 0) {
      throw new GatewayError(
        'template_error',
        `Template "${ref.id}" is missing variables: ${missing.join(', ')}.`,
      );
    }
    const unexpected = [...provided].filter((name) => !template.variables.has(name));
    if (unexpected.length > 0) {
      throw new GatewayError(
        'template_error',
        `Template "${ref.id}" does not use variables: ${unexpected.join(', ')}.`,
      );
    }

    const messages = template.messages.map((message) => ({
      role: message.role,
      content: message.content.replace(
        PLACEHOLDER,
        (_match, name: string) => ref.variables[name] ?? '',
      ),
    }));
    return { ...req, messages };
  }
}
