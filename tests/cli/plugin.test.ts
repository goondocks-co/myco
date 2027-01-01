import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/plugin.js';

let root: string;
let write: ReturnType<typeof spyOn>;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-plugin-cli-')); write = spyOn(process.stdout, 'write').mockImplementation(() => true); });
afterEach(() => { write.mockRestore(); fs.rmSync(root, { recursive: true, force: true }); });

it('says whether Myco can use a manifest, and where it is wrong', () => {
  const file = path.join(root, 'desk.json');
  const check = (manifest: unknown) => {
    fs.writeFileSync(file, JSON.stringify(manifest)); write.mockClear();
    return { usable: run(['check', file]), said: write.mock.calls.map(([text]: unknown[]) => String(text)).join('') };
  };
  const desk = { format: 1, id: 'desk', name: 'Desk', recognise: { servers: ['desk'] } };
  expect(check(desk).usable).toBe(true);
  const messages = { tag: 'desk-note', person: { attribute: 'by', is: 'owner' }, sender: 'name' };
  expect(check({ ...desk, messages }).said.length).toBeGreaterThan(check(desk).said.length);
  const wrong = check({ ...desk, recognise: { servers: ['myco'] } });
  expect([wrong.usable, wrong.said.includes('recognise.servers')]).toEqual([false, true]);
});
