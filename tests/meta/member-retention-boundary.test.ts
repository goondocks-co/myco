import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { filesUnder } from '../helpers/import-closure.ts';

const SRC = path.resolve(import.meta.dir, '../../packages/myco/src/member');

describe('spool retention', () => {
  it('does not reuse cleanStaleBuffers (1.4 age-delete) anywhere under member/', () => {
    const files = filesUnder(SRC).filter((file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect({ file: path.relative(SRC, file), hit: fs.readFileSync(file, 'utf-8').includes('cleanStaleBuffers') }).toEqual({ file: path.relative(SRC, file), hit: false });
    }
  });
});
