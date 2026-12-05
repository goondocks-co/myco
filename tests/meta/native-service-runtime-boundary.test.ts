import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from '../support/fenced-fs.mjs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '../../');

/**
 * A Deployment this machine runs is reached without a container runtime and
 * without a Node runtime. Both are easy to reintroduce by accident — a verb
 * that shells out to one, a unit that runs the binary through one — and neither
 * failure shows up until someone installs on a machine that has neither.
 */
/**
 * A source reduced to what the process actually executes: help templates and
 * comments blanked, line positions kept so a hit still names its line.
 *
 * Help text is what a reader is shown and comments are what a reader is told;
 * neither is a command, and both legitimately name the tools this asserts are
 * never run.
 */
function executableText(source: string): string {
  const blank = (match: string): string => match.replace(/[^\n]/g, ' ');
  return source
    .replace(/export const [A-Z_]*HELP[A-Z_]* = `[\s\S]*?`;/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/\/\/[^\n]*/g, blank);
}

describe('what a Deployment on this machine never reaches for', () => {
  const SOURCES = ((): string[] => {
    const root = join(REPO_ROOT, 'packages', 'myco', 'src');
    const seen = new Set<string>();
    const walk = (rel: string): void => {
      if (seen.has(rel)) return;
      seen.add(rel);
      for (const m of readFileSync(join(root, rel), 'utf8').matchAll(/from '(\.[^']+)\.js'/g)) {
        const next = join(rel, '..', `${m[1]!}.ts`).replace(/\\/g, '/');
        if (existsSync(join(root, next))) walk(next);
      }
    };
    for (const entry of ['server/local.ts', 'server/local-run.ts', 'server/service.ts']) walk(entry);
    // Generated asset modules are base64 payloads, not code; scanning them
    // matches any substring by chance and executes nothing.
    return ['cli/server.ts', ...seen].filter((rel) => !rel.endsWith('.generated.ts'));
  })();

  it('names neither a container runtime nor a Node runtime as a command it runs', () => {
    const offenders: string[] = [];
    for (const rel of SOURCES) {
      // `myco server` serves three targets from one file, and the Compose
      // target's help legitimately names `docker compose`. Help text is what a
      // reader is shown, never what the process runs, so it is not scanned.
      const source = executableText(readFileSync(join(REPO_ROOT, 'packages', 'myco', 'src', rel), 'utf8'));
      source.split('\n').forEach((code, i) => {
        // A quoted argv head or shelled command. `node:fs` and `bun:sqlite` are
        // builtin module specifiers of the runtime already running, so the
        // colon form is not a command and is not matched.
        if (/['"`](docker|node|npm|npx|bun)(?![:\w-])/.test(code)) offenders.push(`${rel}:${i + 1}  ${code.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
