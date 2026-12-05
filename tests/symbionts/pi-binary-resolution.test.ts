/**
 * Pi extension binary-resolution agreement.
 *
 * The Pi plugin template cannot import the contract (no-Myco-imports rule),
 * so it mirrors the layout and order. The layout copy is EXECUTED — extracted
 * from the template source, evaluated as a real module with collaborators
 * injected — and compared against `scripts/managed-paths.mjs`. Extraction
 * fails on a signature change: the
 * literal replace no-ops and the TS annotations reach the generated `.mjs`,
 * which throws at import.
 */

import { afterEach, describe, it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { managedBinaryPath as canonicalManagedBinaryPath } from '../../packages/myco/scripts/managed-paths.mjs';

import { TEMPLATE_SOURCE, extractFunction } from '../support/pi-binary-template.js';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Evaluate the template's layout copy with `join`/`homedir`/`process` injected. */
async function templateManagedBinaryPath(
  mycoHome: string,
  platform: NodeJS.Platform,
  localAppData?: string,
): Promise<string> {
  const declaration = extractFunction(TEMPLATE_SOURCE, 'managedBinaryPath')
    .replace('function managedBinaryPath(mycoHome: string): string {', 'function managedBinaryPath(mycoHome) {');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-pi-layout-'));
  tmpDirs.push(dir);
  const modulePath = path.join(dir, 'layout.mjs');
  fs.writeFileSync(
    modulePath,
    [
      "import nodePath from 'node:path';",
      "import nodeOs from 'node:os';",
      'export function compute({ platform, localAppData, mycoHome }) {',
      "  const join = platform === 'win32' ? nodePath.win32.join : nodePath.posix.join;",
      '  const homedir = () => nodeOs.homedir();',
      '  const process = { platform, env: localAppData ? { LOCALAPPDATA: localAppData } : {} };',
      declaration,
      '  return managedBinaryPath(mycoHome);',
      '}',
    ].join('\n'),
  );
  const mod = await import(pathToFileURL(modulePath).href);
  return mod.compute({ platform, localAppData, mycoHome });
}

describe('Pi template managed-binary layout', () => {
  it('agrees with managed-paths.mjs on POSIX', async () => {
    const home = '/home/u/.myco';
    expect(await templateManagedBinaryPath(home, 'linux')).toBe(
      canonicalManagedBinaryPath(home, 'linux', undefined),
    );
  });

  it('agrees with managed-paths.mjs on win32 (explicit LOCALAPPDATA)', async () => {
    const localAppData = 'C:\\Users\\u\\AppData\\Local';
    expect(await templateManagedBinaryPath('C:\\ignored', 'win32', localAppData)).toBe(
      canonicalManagedBinaryPath('C:\\ignored', 'win32', localAppData),
    );
  });

  it('agrees on the win32 LOCALAPPDATA-absent fallback branch', async () => {
    const fromTemplate = await templateManagedBinaryPath('C:\\ignored', 'win32', undefined);
    const fromCanonical = canonicalManagedBinaryPath('C:\\ignored', 'win32', undefined);
    expect(fromTemplate).toBe(fromCanonical);
    expect(fromTemplate).toContain(path.win32.join('AppData', 'Local', 'Myco', 'bin', 'myco.exe'));
  });
});
