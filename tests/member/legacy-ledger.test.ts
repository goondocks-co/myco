import { afterEach, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LegacyLedger, legacyHistoryByProject, legacySessionsToLeaveOut } from '@myco/member/legacy-ledger.js';
import { deploymentKeyFor } from '@myco/member/registry.js';

const SERVER = 'https://legacy-ledger.invalid';
const PROJECT = 'proj_ledger';
const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }); });
const fixture = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-legacy-ledger-'));
  homes.push(home);
  return { home, ledger: new LegacyLedger(home, SERVER, PROJECT) };
};

describe('legacy ledger evidence', () => {
  for (const corrupt of ['{"k":"source","session":"deleted-session","from":"deleted}\n', '{"k":"source","session":"deleted-session","from":"unknown"}\n']) {
    it(`refuses corrupt committed evidence: ${corrupt.trim()}`, () => {
      const { home, ledger } = fixture();
      ledger.append({ k: 'session', session: 'accepted' });
      fs.appendFileSync(ledger.file, corrupt);
      const before = fs.readFileSync(ledger.file);
      expect(ledger.read()).toEqual({ ok: false, reason: 'invalid' });
      expect(() => ledger.readState()).toThrow('invalid');
      expect(() => legacySessionsToLeaveOut(home, SERVER)).toThrow('invalid');
      expect(() => legacyHistoryByProject(home)).toThrow('invalid');
      expect(fs.readFileSync(ledger.file)).toEqual(before);
    });
  }

  it('trims only an uncommitted trailing line before appending', () => {
    const { home, ledger } = fixture();
    ledger.append({ k: 'source', session: 'deleted-🍄', from: 'deleted' }, { k: 'session', session: 'accepted' });
    const committed = fs.readFileSync(ledger.file, 'utf8');
    fs.appendFileSync(ledger.file, '{"k":"source","session":');
    expect(legacySessionsToLeaveOut(home, SERVER)).toEqual(new Set(['deleted-🍄']));
    ledger.append({ k: 'spore', id: 'new' });
    expect(fs.readFileSync(ledger.file, 'utf8')).toBe(`${committed}{"k":"spore","id":"new"}\n`);
    expect(ledger.read()).toMatchObject({ ok: true, state: { sessions: new Set(['accepted']), spores: new Set(['new']) } });
    expect(legacyHistoryByProject(home).get(PROJECT)?.get(deploymentKeyFor(SERVER))).toEqual(new Set(['session:accepted', 'spore:new']));
  });

  it('serializes concurrent appends behind the ledger lock before trimming a torn tail', async () => {
    const { home, ledger } = fixture();
    ledger.append({ k: 'source', session: 'deleted-session', from: 'deleted' });
    fs.appendFileSync(ledger.file, '{"k":"source","session":');
    const before = fs.readFileSync(ledger.file);
    const release = path.join(home, 'release');
    const helper = path.resolve('tests/helpers/legacy-ledger-appender.ts');
    const childTimeoutMs = 10_000;
    const observationMs = 250;
    const start = (mode: 'holder' | 'writer') => {
      const child = spawn(process.execPath, ['run', helper, mode, home, SERVER, PROJECT, release], {
        cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: childTimeoutMs, killSignal: 'SIGKILL',
      });
      let stderr = '';
      let stdout = '';
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const ready = new Promise<void>((resolve, reject) => {
        child.stdout.on('data', chunk => { stdout += chunk.toString(); if (stdout.includes('ready\n')) resolve(); });
        child.on('error', reject);
        child.on('close', code => { if (!stdout.includes('ready\n')) reject(new Error(`${mode} never became ready (${code}): ${stderr}`)); });
      });
      const done = new Promise<void>((resolve, reject) => {
        child.on('close', code => code === 0 ? resolve() : reject(new Error(`${mode} failed (${code}): ${stderr}`)));
        child.on('error', reject);
      });
      return { ready, done };
    };
    const children: ReturnType<typeof start>[] = [];
    try {
      const holder = start('holder');
      children.push(holder);
      await holder.ready;
      const writer = start('writer');
      children.push(writer);
      await writer.ready;
      const completedBeforeRelease = await Promise.race([
        writer.done.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), observationMs)),
      ]);
      expect(completedBeforeRelease).toBe(false);
      expect(fs.readFileSync(ledger.file)).toEqual(before);
    } finally {
      fs.writeFileSync(release, 'release');
      await Promise.all(children.map(child => child.done));
    }
    const state = ledger.readState();
    expect(state.sources).toEqual(new Map([['deleted-session', 'deleted'], ['concurrent-deletion', 'deleted']]));
    expect(state.spores).toEqual(new Set(['concurrent-spore']));
  }, 15_000);
});
