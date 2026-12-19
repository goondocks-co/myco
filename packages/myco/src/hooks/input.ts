import fs from 'node:fs';
import { recordRefusedHook } from '../member/refused-hooks.js';
import { resolveMycoHome } from '../paths/home.js';
import { readSymbiontFlag } from './symbiont-flag.js';
import { readStdin } from './read-stdin.js';
import { HookInputRefusal, isHookObject, normalizeHookInput, type NormalizedHookInput } from './normalize.js';

/** The credential and member home share the harness's directory, or the launch directory when it is unavailable. */
export function hookCwd(input: Pick<NormalizedHookInput, 'raw'>): string {
  const named = input.raw.cwd;
  if (typeof named !== 'string' || named.length === 0) return process.cwd();
  try {
    // A symlink to a checkout is a valid hook directory.
    return fs.statSync(named).isDirectory() ? named : process.cwd();
  } catch {
    return process.cwd();
  }
}

export async function readHookInput(hook: string, now = Date.now): Promise<NormalizedHookInput | { agent: string | undefined; refused: true }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readStdin());
    return normalizeHookInput(raw, hook);
  } catch (error) {
    if (!(error instanceof HookInputRefusal || error instanceof SyntaxError)) throw error;
    const cwd = isHookObject(raw) ? hookCwd({ raw }) : process.cwd();
    recordRefusedHook('invalid-input', { mycoHome: resolveMycoHome({ cwd }), now: now(), hook });
    const reason = error instanceof HookInputRefusal ? error.message : 'hook input must be valid JSON';
    process.stderr.write(`[myco] ${hook}: ${reason} — no capture\n`);
    return { agent: readSymbiontFlag(process.argv), refused: true };
  }
}
