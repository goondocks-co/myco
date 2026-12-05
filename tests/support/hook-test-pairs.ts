import fs from 'node:fs';
import path from 'node:path';
import { HOOK_CONFIG } from '@myco/hooks/hook-config.generated.js';
import { REPO_ROOT } from '../helpers/import-closure.ts';

const TEMPLATES = path.join(REPO_ROOT, 'packages', 'myco', 'src', 'symbionts', 'templates');

/** Every (harness, hook) pair: the manifest's wired events, and the hooks each plugin template runs. */
export function hookPairs(): Array<{ symbiont: string; hook: string; event?: string; timeoutMs: number }> {
  const out: Array<{ symbiont: string; hook: string; event?: string; timeoutMs: number }> = [];
  for (const [symbiont, config] of Object.entries(HOOK_CONFIG)) {
    for (const [event, entry] of Object.entries(config.hookEvents)) out.push({ symbiont, hook: entry.hook, event, timeoutMs: (entry.timeout ?? 5) * 1000 });
    const plugin = path.join(TEMPLATES, symbiont, 'plugin.ts');
    if (fs.existsSync(plugin)) {
      const hooks = new Set([...fs.readFileSync(plugin, 'utf-8').matchAll(/runMycoHook\([^)]*?"([a-z][a-z-]*)"/g)].map((m) => m[1]));
      for (const hook of hooks) out.push({ symbiont, hook, timeoutMs: 5_000 });
    }
  }
  return out;
}
