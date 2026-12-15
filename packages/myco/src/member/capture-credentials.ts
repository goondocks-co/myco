import fs from 'node:fs';
import { join } from 'node:path';
import { maskCapturedSecrets } from '@goondocks/myco-shared/secret-shapes';

const OTHER_BITS = 0o077;
export const DEPLOYMENTS_DIRNAME = 'deployments';
export const RUNNER_DIRNAME = 'runner';
export const DEPLOYMENT_DIR_PREFIX = 'd-';
export const RUNNER_RECORD_FILENAME = 'runner.json';

function entriesAt(dir: string): string[] {
  try { return fs.readdirSync(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function runnerRecordFiles(home: string): string[] {
  const root = join(home, RUNNER_DIRNAME);
  return entriesAt(root).filter(entry => entry.startsWith(DEPLOYMENT_DIR_PREFIX)).sort()
    .map(entry => join(root, entry, RUNNER_RECORD_FILENAME));
}

/** Only the masker sees these values. Neither the shared plugin nor the hook imports the runner. */
export function captureCredentials(home: string, env = process.env) {
  const code = env.MYCO_JOIN_CODE?.trim();
  const values = new Set([env.MYCO_MEMBER_TOKEN?.trim(), env.MYCO_RUN_TOKEN?.trim(), code, code?.split('#')[1]]);
  const dir = join(home, 'member', DEPLOYMENTS_DIRNAME);
  const memberships = entriesAt(dir).filter(name => name.endsWith('.json')).map(name => join(dir, name));
  for (const file of [...memberships, ...runnerRecordFiles(home)]) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & OTHER_BITS) !== 0)
        || (process.getuid && stat.uid !== process.getuid())) throw new Error('not a private credential record');
      const record = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown; pending?: { candidate?: unknown } };
      for (const value of [record.token, record.pending?.candidate]) if (typeof value === 'string') values.add(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      process.stderr.write('[myco] capture: unreadable private credential record skipped\n');
    }
  }
  const exact = [...values].filter((value): value is string => !!value);
  return (active?: string) => {
    const credentials = active && !values.has(active) ? [...exact, active] : exact;
    return (input: string, transcript = false) => maskCapturedSecrets(input, credentials, transcript);
  };
}

export function captureMask(home: string, active?: string, env = process.env) {
  return captureCredentials(home, env)(active);
}
