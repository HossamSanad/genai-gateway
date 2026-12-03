import { readFileSync } from 'node:fs';
import type { BuildInfo } from './metrics.js';

const REVISION = /^[0-9a-f]{7,40}$/;

/**
 * Version from this package's `package.json` (the same relative path from `src/` and `dist/`) and
 * revision from `GIT_COMMIT`. Values that do not look like a commit hash become `unknown`, so the
 * metric label stays bounded and cannot carry arbitrary text.
 */
export function readBuildInfo(env: Readonly<Record<string, string | undefined>>): BuildInfo {
  let version = 'unknown';
  try {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    if (typeof manifest.version === 'string') version = manifest.version;
  } catch {
    // A missing manifest only costs the label.
  }
  const commit = env.GIT_COMMIT?.toLowerCase();
  return { version, revision: commit !== undefined && REVISION.test(commit) ? commit : 'unknown' };
}
