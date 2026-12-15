import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const DASHBOARD_SCREEN_DIRS = ['packages/myco-server/ui/', 'tests/ui-screens/'];

/** The shell every page sits in and the first-run flows a new Deployment walks through. */
export const DASHBOARD_SCREEN_SMOKE_FILES = ['shell.screens.ts', 'setup.screens.ts', 'auth-setup.screens.ts'];

/** @param {string[]} changed */
export function requiresAllDashboardScreens(changed: string[]) {
  return changed.some((file) => DASHBOARD_SCREEN_DIRS.some((dir) => file.startsWith(dir)));
}

function pullRequestFiles() {
  const { BASE_SHA, HEAD_SHA } = process.env;
  if (!BASE_SHA || !HEAD_SHA || ![BASE_SHA, HEAD_SHA].every((sha) => /^[a-f0-9]{40}$/.test(sha ?? ''))) {
    throw new Error('Missing or invalid PR base or head SHA');
  }
  // Fetch the two event commits and their history so a shallow checkout can resolve their merge base.
  const shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true';
  execFileSync('git', ['fetch', ...(shallow ? ['--unshallow'] : []), '--no-tags', '--filter=blob:none', 'origin', BASE_SHA, HEAD_SHA], { stdio: 'inherit' });
  return execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${BASE_SHA}...${HEAD_SHA}`], { encoding: 'utf8' }).split('\0');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const allScreens = process.env.MYCO_TEST_SCOPE === 'full' ||
    (process.env.GITHUB_EVENT_NAME === 'pull_request' && requiresAllDashboardScreens(pullRequestFiles()));
  const shardCount = 2;
  const include = allScreens
    ? Array.from({ length: shardCount }, (_, i) => ({ name: `shard-${i + 1}`, shard: `${i + 1}/${shardCount}` }))
    : [{ name: 'smoke', shard: '' }];
  if (!process.env.GITHUB_OUTPUT) throw new Error('Missing GITHUB_OUTPUT');
  appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify({ include })}\nsmoke_files=${DASHBOARD_SCREEN_SMOKE_FILES.join(' ')}\n`);
}
