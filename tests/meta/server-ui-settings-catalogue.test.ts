/** Every Deployment leaf editable from Settings has exactly one field in its catalogue. */
import { describe, expect, it } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_AUTOMATIC, SERVER_CHANNEL } from '@myco-server-worker/constants.js';
import { DEPLOYMENT_LEAVES, RETIRED_LEAVES } from '@myco-server-worker/core/settings.js';
import { LEAF_FIELDS, LEAF_GROUPS } from '../../packages/myco-server/ui/src/features/admin/settings/catalogue.js';
import { isRetired } from '../../packages/myco-server/ui/src/features/admin/settings/retired.js';

/** A leaf as the server answers it, with the server's own retired flag. */
const served = (leaf: string) => ({ leaf, configured: false, value: null, updatedAt: null, updatedBy: null, retired: RETIRED_LEAVES.has(leaf) });
/** The settings the page offers, by the flags the server sends: the page holds no retired list of its own. */
const LIVE_FIELDS = LEAF_FIELDS.filter((f) => !isRetired(f, served(f.leaf)));
const LEGACY_RAW_RETENTION_LEAF = 'retention.transcripts';
const OUTSIDE_SETTINGS = new Set([LEGACY_RAW_RETENTION_LEAF, SERVER_AUTOMATIC, SERVER_CHANNEL]);
/** Who does Myco's work, and the models each uses, are edited as one list on Settings › Agents, not leaf by leaf. */
const ON_THE_AGENTS_LIST = /^(?:worker\.harness(?:_fallback)?|agent\.(?:reasoning|effort)_map\..+)$/;
const EDITABLE_LEAVES = DEPLOYMENT_LEAVES.filter((leaf) => !RETIRED_LEAVES.has(leaf) && !OUTSIDE_SETTINGS.has(leaf) && !ON_THE_AGENTS_LIST.test(leaf));

function walkSources(root: string): string[] {
  if (statSync(root).isFile()) return [root];
  const out: string[] = [];
  for (const name of readdirSync(root)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const path = join(root, name);
    if (statSync(path).isDirectory()) out.push(...walkSources(path));
    else if (/\.(ts|tsx|css|html|md)$/.test(name)) out.push(path);
  }
  return out;
}

describe('settings catalogue', () => {
  it('names every editable Deployment leaf exactly once, and nothing else', () => {
    const catalogued = LEAF_FIELDS.map((f) => f.leaf);
    expect(new Set(catalogued).size).toBe(catalogued.length);
    expect(LEAF_FIELDS.filter((field) => !field.readOnly).map((field) => field.leaf).sort()).toEqual([...EDITABLE_LEAVES].sort());
  });

  it('offers the finite canonical raw window while retaining the legacy leaf only for compatibility', () => {
    expect(DEPLOYMENT_LEAVES).toContain(LEGACY_RAW_RETENTION_LEAF);
    expect(LEAF_FIELDS.find((field) => field.leaf === LEGACY_RAW_RETENTION_LEAF)).toBeUndefined();
    expect(LEAF_FIELDS.find((field) => field.leaf === 'retention.raw_days')).toMatchObject({ kind: 'number', min: 1, max: 3650 });
  });

  it('names no retired mechanism anywhere a person or a handler reads', () => {
    // The step-up credential left the product (#1036); the words must not come
    // back through a note, a refusal string, or a helper. The schema alone keeps
    // the dormant table's chain history.
    const offenders: string[] = [];
    for (const root of ['packages/myco-server/src', 'packages/myco-server/ui/src', 'packages/myco-server/scripts', 'packages/myco-server/BREAK-GLASS.md', 'packages/myco-server/README.md', 'packages/myco-server/smoke.md']) {
      for (const file of walkSources(root)) {
        if (/step[ -_]?up/i.test(readFileSync(file, 'utf8').replace(/step_up_authorities/g, ''))) offenders.push(file);
      }
    }
    // The retirement note and the dormant table's chain history may say the name; nothing else may.
    expect(offenders.sort()).toEqual(['packages/myco-server/BREAK-GLASS.md', 'packages/myco-server/src/db/schema.ts']);
  });

  it('gives every select its options and every group a note', () => {
    for (const field of LEAF_FIELDS) {
      if (field.kind === 'select') expect({ leaf: field.leaf, options: (field.options ?? []).length > 0 }).toEqual({ leaf: field.leaf, options: true });
    }
    for (const group of LEAF_GROUPS) expect({ group: group.id, note: group.note.length > 0 }).toEqual({ group: group.id, note: true });
  });

  /**
   * A catalogue entry and a render arm are two halves of one control.
   * `LeafControl.tsx` renders per `kind`, so a kind named here with no arm there
   * yields a leaf with a label, a note and no input — which reads as a rendered
   * control until someone tries to type in it.
   */
  it('gives every kind the catalogue uses a render arm on the Settings page', () => {
    const page = readFileSync(join(import.meta.dir, '..', '..', 'packages', 'myco-server', 'ui', 'src', 'features', 'admin', 'settings', 'LeafControl.tsx'), 'utf8');
    const used = [...new Set(LEAF_FIELDS.map((f) => f.kind))].sort();
    const unrendered = used.filter((kind) => !new RegExp(`field\\.kind === '${kind}'`).test(page));
    expect(unrendered).toEqual([]);
  });

  it('offers only live leaves returned by the effective contract', () => {
    expect(LIVE_FIELDS.map((field) => field.leaf).sort()).toEqual([...EDITABLE_LEAVES].sort());
    expect(RETIRED_LEAVES.size).toBe(0);
  });

});

describe('obsolete editable contracts', () => {
  it('offers only admitted leaves, with built-in Canopy patterns as derived metadata', () => {
    expect(LEAF_FIELDS.filter((field) => field.readOnly !== true).map((field) => field.leaf).sort())
      .toEqual([...EDITABLE_LEAVES].sort());
  });
});
