import { describe, expect, it } from 'bun:test';
import path from 'node:path';
import { SETTING_POLICIES } from '@myco-server-worker/core/settings-policies.js';
import { closureOf, codeOf, filesUnder, moduleKey, REPO_ROOT } from '../helpers/import-closure.ts';
import { readFileSync } from 'node:fs';
import { CASES } from './boundaries/settings-contract-fixture.js';

const SERVER_SRC = path.join(REPO_ROOT, 'packages', 'myco-server', 'src');

/** The production entries: the Worker, the self-hosted server. */
const SERVER_ENTRIES = [path.join(SERVER_SRC, 'index.ts'), path.join(SERVER_SRC, 'entry', 'bun.ts')];
const REGISTRY = moduleKey(path.join(SERVER_SRC, 'core', 'settings-policies.ts'));
const serverClosure = closureOf(SERVER_ENTRIES, { stopAt: (key) => key === REGISTRY });

describe('the settings contract', () => {
  it('reads the settings table only inside the policy owners', () => {
    const owners = new Set([...SETTING_POLICIES.flatMap((policy) => policy.owners), 'core/settings.ts', 'core/settings-policies.ts']);
    const READERS = /\b(leafValues|settingTexts|storedSettings|storedEmbedding|leafOffChecks)\b/;
    const readers = filesUnder(SERVER_SRC).map((file) => {
      let source=readFileSync(file,'utf8');
      return {file:path.relative(SERVER_SRC,file).split(path.sep).join('/'),code:codeOf(source,file)};
    })
      .filter(({ code }) => READERS.test(code) || /\bdeployment_settings\b/.test(code));
    const outside = readers.filter(({ file, code }) => !owners.has(file) && !(file === 'core/backup.ts' && !READERS.test(code)) && !file.startsWith('db/'));
    expect(outside.map(({ file }) => file)).toEqual([]);
    for (const owner of owners) expect({ owner, exists: readers.some(({ file }) => file === owner) || owner === 'core/settings-policies.ts' }).toEqual({ owner, exists: true });
  });

  it('reaches every consumer from a production entry without passing through the policy registry', async () => {
    for (const [leaf, { consumer }] of Object.entries(CASES)) {
      if (consumer === undefined) continue;
      const file = path.join(SERVER_SRC, consumer.module);
      const exported = await import(file) as Record<string, unknown>;
      const handles = Object.values(exported).flatMap((member) => typeof member === 'object' && member !== null ? Object.values(member) : [member]);
      expect({ leaf, exported: handles.includes(consumer.fn) }).toEqual({ leaf, exported: true });
      expect({ leaf, reached: serverClosure.modules.has(moduleKey(file)) }).toEqual({ leaf, reached: true });
    }
  });
});
