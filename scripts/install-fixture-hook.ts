import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

// SHA-256 of each shipped scripts/hooks file, scoped to its destination name.
const shippedHooks = new Map([
  ['pre-commit', ['2e7adaead6fba17696686fc3199ce4729e8f75f6131f635c06f3bad4559084ea']],
  ['pre-push', [
    '2d911c4ce1eba5d99992efaa92a96460775499d781a60087b7fbba0ff242d844',
    'c2c2e0b6ff042247632693b550f83a2e7397bd4b3942aa912b1b5c4887c988a6',
    '92c78ca3f1fd9f59fba3f4d6f26c8d13df5ca95b6afa7e20231bafba025a29e3',
  ]],
]);

function replaceHook(destination: string, source: string) {
  const temporary = `${destination}.${randomUUID()}`;
  try {
    writeFileSync(temporary, source, { flag: 'wx', mode: 0o755 });
    renameSync(temporary, destination);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function statIfPresent(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Source archives have no repository hooks to install.
if (!existsSync(path.join(root, '.git'))) {
  console.log('Fixture hook not installed: this source tree has no .git entry.');
  process.exit(0);
}

try {
  const commonDir = path.resolve(root, git('rev-parse', '--git-common-dir'));
  const hooksDir = path.resolve(root, git('rev-parse', '--git-path', 'hooks'));
  if (hooksDir !== path.join(commonDir, 'hooks')) {
    throw new Error('Custom core.hooksPath is configured. Add `npm run --silent check:fixtures` to its pre-commit hook.');
  }
  mkdirSync(hooksDir, { recursive: true });
  if (realpathSync(hooksDir) !== path.join(realpathSync(commonDir), 'hooks')) {
    throw new Error('The hooks directory is a symlink. Install the fixture check through your hook manager.');
  }
  // Each hook this repository ships: the fixture check before a commit, the check of added tests before a push.
  for (const name of readdirSync(path.join(root, 'scripts/hooks'))) {
    const destination = path.join(hooksDir, name);
    const source = readFileSync(path.join(root, 'scripts/hooks', name), 'utf8').replace(/\r\n/g, '\n');
    const existing = statIfPresent(destination);
    if (!existing) {
      writeFileSync(destination, source, { flag: 'wx', mode: 0o755 });
    } else {
      const installed = existing.isFile() ? readFileSync(destination) : undefined;
      const current = installed?.equals(Buffer.from(source));
      const known = installed && shippedHooks.get(name)?.includes(createHash('sha256').update(installed).digest('hex'));
      if (!current && !known) {
        throw new Error(`An existing ${name} hook was preserved. Add the commands of scripts/hooks/${name} to it.`);
      }
      if (!current) replaceHook(destination, source);
    }
    chmodSync(destination, 0o755);
    console.log(`${name} hook installed.`);
  }
} catch (error) {
  console.error(`Hook installation failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
