export type Env = Readonly<Record<string, string | undefined>>;

// `${NAME}` or `${NAME:-default}`; `$${...}` is an escape for a literal `${...}`.
const PLACEHOLDER = /\$(\$?)\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export interface InterpolationProblem {
  path: string;
  variable: string;
}

/**
 * Replaces `${ENV}` references in every string value of an already-parsed YAML document.
 * Interpolating after parsing means an environment value can never change the document's
 * structure. Returns the problems instead of throwing so all of them can be reported at once.
 */
export function interpolateEnv(
  value: unknown,
  env: Env,
): { value: unknown; problems: InterpolationProblem[] } {
  const problems: InterpolationProblem[] = [];

  const visit = (node: unknown, path: string): unknown => {
    if (typeof node === 'string') {
      return node.replace(
        PLACEHOLDER,
        (match, escape: string, name: string, fallback: string | undefined) => {
          if (escape) return match.slice(1);
          const resolved = env[name] ?? fallback;
          if (resolved === undefined) {
            problems.push({ path, variable: name });
            return match;
          }
          return resolved;
        },
      );
    }
    if (Array.isArray(node)) {
      return node.map((item, index) => visit(item, `${path}[${index}]`));
    }
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node).map(([key, item]) => [
          key,
          visit(item, path ? `${path}.${key}` : key),
        ]),
      );
    }
    return node;
  };

  return { value: visit(value, ''), problems };
}
