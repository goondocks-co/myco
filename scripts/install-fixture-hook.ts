import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();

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
    throw new Error('Custom core.hooksPath is configured. Add `node --import tsx scripts/check-fixture-redaction.ts` to its pre-commit hook.');
  }
  mkdirSync(hooksDir, { recursive: true });
  if (realpathSync(hooksDir) !== path.join(realpathSync(commonDir), 'hooks')) {
    throw new Error('The hooks directory is a symlink. Install the fixture check through your hook manager.');
  }
  // Each hook this repository ships: the fixture check before a commit, the line gates before a push.
  for (const name of readdirSync(path.join(root, 'scripts/hooks'))) {
    const destination = path.join(hooksDir, name);
    const source = readFileSync(path.join(root, 'scripts/hooks', name), 'utf8').replace(/\r\n/g, '\n');
    const existing = statIfPresent(destination);
    if (existing) {
      if (!existing.isFile() || readFileSync(destination, 'utf8') !== source) {
        throw new Error(`An existing ${name} hook was preserved. Add the commands of scripts/hooks/${name} to it.`);
      }
    } else {
      writeFileSync(destination, source, { flag: 'wx', mode: 0o755 });
    }
    chmodSync(destination, 0o755);
    console.log(`${name} hook installed.`);
  }
} catch (error) {
  console.error(`Hook installation failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
