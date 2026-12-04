// Validates gateway config files with the gateway's own loader (YAML, ${VAR} interpolation, zod
// schema, cross-field rules). Presence of the secrets a config references (provider keys, Redis
// URL) is checked by the server at startup, not here; placeholders stand in for interpolation.
//
//   node deploy/scripts/check-gateway-config.mjs <config.yaml>...
//
// Requires a built server package (npm run build).
import { loadConfig } from '../../packages/gateway/dist/config/index.js';

const placeholderEnv = {
  REDIS_URL: 'redis://redis.invalid:6379',
  OPENAI_API_KEY: 'placeholder',
  ANTHROPIC_API_KEY: 'placeholder',
};

let failed = false;
for (const path of process.argv.slice(2)) {
  try {
    const config = loadConfig(path, placeholderEnv);
    console.log(
      `ok   ${path} (${config.providers.length} providers, ${config.models.length} models, ${config.tenants.length} tenants)`,
    );
  } catch (error) {
    failed = true;
    console.error(`FAIL ${path}\n${error instanceof Error ? error.message : String(error)}`);
  }
}
process.exit(failed ? 1 : 0);
