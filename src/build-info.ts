/**
 * Build provenance: from the image's build args (MAILMANAGER_VERSION, MAILMANAGER_GIT_SHA, MAILMANAGER_BUILD_DATE),
 * else the package version. Also the package's repository URL, the default of MAILMANAGER_SOURCE_URL (where users of
 * the running service get its source code, AGPL-3.0 §13; Config.sourceUrl).
 */
import { readFileSync } from 'node:fs';

let pkgVersion = '0.0.0';
let pkgRepository = '';
try {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string; repository?: string | { url?: string } };
  pkgVersion = pkg.version ?? pkgVersion;
  pkgRepository = (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '');
} catch { /* not shipped: keep the default */ }

/** The package's repository as an https URL ('' when package.json has none or it is not http(s)). */
export const DEFAULT_SOURCE_URL = ((): string => {
  try {
    const u = new URL(pkgRepository);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
})();

export interface BuildInfo { version: string; git_sha: string | null; build_date: string | null }

export function buildInfo(env: NodeJS.ProcessEnv = process.env): BuildInfo {
  return {
    version: (env.MAILMANAGER_VERSION ?? '').trim() || pkgVersion,
    git_sha: (env.MAILMANAGER_GIT_SHA ?? '').trim() || null,
    build_date: (env.MAILMANAGER_BUILD_DATE ?? '').trim() || null,
  };
}
