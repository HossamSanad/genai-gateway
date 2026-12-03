import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import type { z } from 'zod';
import { interpolateEnv, type Env } from './interpolate.js';
import { gatewayConfigSchema, type GatewayConfig } from './schema.js';

export const DEFAULT_CONFIG_PATH = './gateway.config.yaml';

/** A configuration problem, with a message meant to be printed as-is at startup. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(source: string, problems: readonly string[]) {
    super(`Invalid configuration (${source}):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

function formatPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((acc, key) => {
    if (typeof key === 'number') return `${acc}[${key}]`;
    return acc ? `${acc}.${String(key)}` : String(key);
  }, '');
}

function formatIssues(issues: readonly z.core.$ZodIssue[]): string[] {
  return issues.map((issue) => {
    const path = formatPath(issue.path);
    return path ? `${path}: ${issue.message}` : issue.message;
  });
}

/** Validates an already-parsed configuration document. */
export function parseConfig(raw: unknown, env: Env, source = 'config'): GatewayConfig {
  const { value, problems } = interpolateEnv(raw, env);
  if (problems.length > 0) {
    throw new ConfigError(
      source,
      problems.map((p) => `${p.path}: environment variable ${p.variable} is not set`),
    );
  }
  const result = gatewayConfigSchema.safeParse(value);
  if (!result.success) {
    throw new ConfigError(source, formatIssues(result.error.issues));
  }
  return result.data;
}

export function parseConfigYaml(text: string, env: Env, source = 'config'): GatewayConfig {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    throw new ConfigError(source, [`YAML syntax error: ${(error as Error).message}`]);
  }
  return parseConfig(raw, env, source);
}

export function loadConfig(path: string, env: Env): GatewayConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new ConfigError(path, [`cannot read file: ${(error as Error).message}`]);
  }
  return parseConfigYaml(text, env, path);
}
