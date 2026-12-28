import { spawnSync } from 'node:child_process';

export const CACHE_GIT_PATH = '.kadence/state.json';
export type CacheGitStatus = 'tracked' | 'ignored' | 'exposed' | 'unknown';

/** Ask about the rules even if the cache is already in the index. */
export function isCacheIgnored(root: string): boolean | null {
  const result = spawnSync('git', ['check-ignore', '--no-index', '--quiet', '--', CACHE_GIT_PATH], {
    cwd: root,
    stdio: 'ignore',
  });
  if (result.error) return null;
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  return null;
}

/** An ignore rule cannot protect a file that Git already tracks. */
export function cacheGitStatus(root: string): CacheGitStatus {
  return inspectCacheGit(root).status;
}

/** Git needs the indexed spelling for commands such as git rm --cached. */
export function inspectCacheGit(root: string): { status: CacheGitStatus; path: string } {
  const unknown = { status: 'unknown', path: CACHE_GIT_PATH } as const;
  const options = { cwd: root, encoding: 'utf8' as const };
  const args = ['--icase-pathspecs', 'ls-files', '--cached', '-z', '--', CACHE_GIT_PATH];
  const result = spawnSync('git', args, options);
  if (result.error || result.status !== 0) return unknown;
  const paths = result.stdout.split('\0');
  if (paths.includes(CACHE_GIT_PATH)) return { status: 'tracked', path: CACHE_GIT_PATH };

  // Pathspecs also match children. Only a case variant of the full cache
  // path needs the extra config probe, and unset core.ignorecase means false.
  const variant = paths.find((path) => path.toLowerCase() === CACHE_GIT_PATH);
  if (variant) {
    const setting = spawnSync('git', ['config', '--bool', '--default=false', '--get', 'core.ignorecase'], options);
    if (setting.error || setting.status !== 0) return unknown;
    if (setting.stdout.trim() === 'true') return { status: 'tracked', path: variant };
    if (setting.stdout.trim() !== 'false') return unknown;
  }

  const ignored = isCacheIgnored(root);
  if (ignored === null) return unknown;
  return { status: ignored ? 'ignored' : 'exposed', path: CACHE_GIT_PATH };
}
