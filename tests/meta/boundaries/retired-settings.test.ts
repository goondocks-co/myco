/** The active contract names no leaf without a consumer. */
import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPLOYMENT_LEAVES, RETIRED_LEAVES, executionProfileLeafDefault } from '@myco-server-worker/core/settings.js';
import { V68_RETIRED_SETTINGS } from '@myco-server-worker/db/schema-v68.js';
import { KEYED_DECISION_MODEL } from '@goondocks/myco-shared/decision-words';
import { SECRET_SLOT_NAMES, harnessesReading } from '@goondocks/myco-shared/secret-slots';

const ROOT = fileURLToPath(new URL('../../../packages/', import.meta.url));
const SERVER = join(ROOT, 'myco-server', 'src');
/** The code the member runs: its own modules, the hooks and capture it installs, and the worker. */
const MEMBER = ['myco/src/member', 'myco/src/hooks', 'myco/src/capture', 'myco/src/symbionts', 'myco/src/plans', 'myco-shared/src'].map((dir) => join(ROOT, dir));
/** Where the markers and the catalogue themselves are written: naming a leaf there is not reading it. */
const OWNERS = [join(SERVER, 'core', 'settings.ts'), join(ROOT, 'myco-shared', 'src', 'secret-slots.ts')];

const sources = (dir: string): string[] => {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  return entries.flatMap((entry) => {
    const path = join(dir, entry);
    if (entry === 'node_modules') return [];
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.generated\.ts$/.test(entry) && !OWNERS.includes(path) ? [path] : [];
  });
};

const SERVER_TEXT = sources(SERVER).map((file) => readFileSync(file, 'utf8'));
const MEMBER_TEXT = MEMBER.flatMap(sources).map((file) => readFileSync(file, 'utf8'));
const named = (texts: readonly string[], needle: string): boolean => texts.some((text) => text.includes(needle));
const namedLeaf = (texts: readonly string[], leaf: string): boolean => texts.some((text) =>
  [`'${leaf}'`, `"${leaf}"`, `\`${leaf}\``].some((literal) => text.includes(literal)));

describe('settings retirement', () => {
  it('keeps the retired leaves out of the active contract and admits no unread leaf', () => {
    expect(SERVER_TEXT.length).toBeGreaterThan(100);
    expect(MEMBER_TEXT.length).toBeGreaterThan(50);
    const unread = DEPLOYMENT_LEAVES.filter((leaf) => executionProfileLeafDefault(leaf) === null
      && !namedLeaf(SERVER_TEXT, leaf) && !namedLeaf(MEMBER_TEXT, leaf)).sort();
    expect(unread).toEqual([]);
    expect([...RETIRED_LEAVES]).toEqual([]);
    for (const leaf of V68_RETIRED_SETTINGS) expect(DEPLOYMENT_LEAVES).not.toContain(leaf);
  });

  it('offers no secret slot that no server code and no harness run reads', () => {
    // The decision model's slot is named once, in the shared mapping the server reads it through.
    const mapped = named(SERVER_TEXT, 'KEYED_DECISION_MODEL') ? [KEYED_DECISION_MODEL.slot] : [];
    expect(SECRET_SLOT_NAMES.filter((slot) => !named(SERVER_TEXT, `'${slot}'`) && !mapped.some((read) => read === slot) && harnessesReading(slot).length === 0)).toEqual([]);
  });
});
