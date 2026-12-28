import { expect, it } from 'bun:test';
import fs from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeRunDir, discardRunDir } from '@myco/runner/mcp-config.js';
import * as directories from '@myco/runner/run-directory.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

const CONNECTION = { serverUrl: 'https://fixture.invalid', projectId: 'project-test', runToken: 'synthetic-run-secret' };
const root = () => removeWhenTestsEnd(fs.mkdtempSync(join(tmpdir(), 'myco-directory-followup-')));

it('removes only an owned direct child and refuses traversal, manifest deletion and foreign ownership', () => {
  const path = writeRunDir(root(), 'run_entry_validation', CONNECTION).scratchDir;
  const target = root();
  fs.writeFileSync(join(target, 'keep.txt'), 'outside-content');
  fs.symlinkSync(target, join(path, 'repo'));
  try {
    directories.removeOwnedRunDirectoryEntry(path, 'repo');
    expect(fs.existsSync(join(path, 'repo'))).toBe(false);
    expect(fs.readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('outside-content');
    expect(fs.readFileSync(join(path, 'mcp.json'), 'utf8')).toContain(CONNECTION.runToken);
    for (const entry of ['', '.', '..', '../outside', 'repo/source.txt', 'repo\\source.txt', directories.RUN_DIRECTORY_MANIFEST]) {
      expect(() => directories.removeOwnedRunDirectoryEntry(path, entry)).toThrow('Invalid run directory entry');
    }
    expect(() => directories.removeOwnedRunDirectoryEntry(target, 'keep.txt')).toThrow('belongs to another owner');
    expect(fs.readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('outside-content');
  } finally { discardRunDir(path); }
});
