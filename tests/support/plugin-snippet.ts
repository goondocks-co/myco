import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { loadManifests, resolvePackageRoot } from '@myco/symbionts/detect.js';
import { SymbiontInstaller } from '@myco/symbionts/installer.js';

const TEMPLATES = path.resolve(import.meta.dirname, '../../packages/myco/src/symbionts/templates');
const ROUTING_KEY = '0123456789abcdef/project';

/** Somebody is signed in where the fixture's captures go. */
export function signInFixture(mycoHome: string, server = ROUTING_KEY.split('/')[0]!): void {
  const file = path.join(mycoHome, 'member', 'deployments', `${server}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}');
}

export function pluginTestEnv(): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(tmpdir(), 'myco-gate-'));
  signInFixture(path.join(home, '.myco'));
  return { HOME: home, MYCO_HOME: path.join(home, '.myco') } as NodeJS.ProcessEnv;
}

/** The plugin file as Myco writes it for an agent. */
export function pluginSource(agent: string): string {
  const manifest = loadManifests().find(({ name }) => name === agent)!;
  const home = path.join(tmpdir(), 'myco-plugin-source');
  return new SymbiontInstaller(manifest, home, resolvePackageRoot(), false, home).renderMemberPlugin('registry')!;
}

/** Evaluate the shipped helpers against an isolated home and clock. */
export function snippetModule(
  env: NodeJS.ProcessEnv,
  spawns: { env?: NodeJS.ProcessEnv; args: string[] }[] = [],
  noted: string[] = [],
  execImpl?: (bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => { status: number | null; stdout: string; stderr: string },
  routingKey: string | null | (() => string | null) = ROUTING_KEY,
  now: () => number = Date.now,
  fileSystem: typeof fs = fs,
  elapsed: () => number = now,
  plugin?: "opencode" | "cline",
  processProbe?: (bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => { status: number | null; stdout: string; stderr: string },
  platform: NodeJS.Platform = process.platform,
) {
  const source = plugin ? pluginSource(plugin) : fs.readFileSync(path.join(TEMPLATES, '_shared', 'plugin-helpers.ts.snippet'), 'utf-8');
  const snippet = plugin ? source.replace(/^import .*;\n/gm, '').replace(/^const \{.*\} = nodeFs;\n/gm, '').replace(/^export default .*;\n/gm, '').replace(/^export /gm, '') : source;
  const realStart = performance.now();
  const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(snippet.replace(/^import .*;\n/gm, '').split('{{mycoCredentialSource}}').join('registry'));
  return new Function(
    'nodeFs', 'pinFs', 'pinOs', 'pinPath', 'pinHash', 'pinNonce',
    'readFileSync', 'appendFileSync', 'mkdirSync', 'statSync', 'lstatSync', 'accessSync', 'openSync', 'closeSync',
    'writeSync', 'unlinkSync', 'fstatSync', 'readSync', 'renameSync', 'rmdirSync', 'readdirSync', 'fsConstants', 'join', 'dirname', 'resolve', 'homedir', 'startSync', 'process', 'Date', 'performance',
    `${js}; return { transcriptPathFor, appendTranscriptLine, holdsSessionClaim, releaseSessionClaim, runMycoHook, withClaimGate, initializeTranscriptSession, retainPendingCapture, CLAIM_STALE_MS, CLAIM_RECHECK_MS ${plugin ? `, ${plugin === "cline" ? "MycoClinePlugin" : "MycoPlugin"}` : ""} };`,
  )(
    fileSystem, fileSystem, { homedir: () => env.HOME }, path, createHash, randomUUID,
    fileSystem.readFileSync, fileSystem.appendFileSync, fileSystem.mkdirSync, fileSystem.statSync, fileSystem.lstatSync, fileSystem.accessSync, fileSystem.openSync, fileSystem.closeSync,
    fileSystem.writeSync, fileSystem.unlinkSync, fileSystem.fstatSync, fileSystem.readSync, fileSystem.renameSync, fileSystem.rmdirSync, fileSystem.readdirSync, fileSystem.constants, path.join, path.dirname, path.resolve, () => env.HOME,
    (_bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      if (args[0] === 'member' && args[1] === 'routing-key') {
        const key = typeof routingKey === 'function' ? routingKey() : routingKey;
        return key === null ? { status: 1, stdout: '', stderr: 'no route' } : { status: 0, stdout: `${key}\n`, stderr: '' };
      }
      if (_bin === 'ps' || _bin === 'powershell.exe') return processProbe?.(_bin, args, opts) ?? { status: 0, stdout: new Date(performance.timeOrigin).toUTCString(), stderr: '' };
      if (execImpl) return execImpl(_bin, args, opts);
      spawns.push({ env: opts?.env, args });
      return { status: 0, stdout: '{}', stderr: '' };
    },
    { ...process, env, platform, stderr: { write: (line: string) => { noted.push(String(line)); return true; } } },
    class extends Date { static now() { return now(); } },
    { timeOrigin: performance.timeOrigin, now: () => elapsed() + performance.now() - realStart },
  ) as {
    transcriptPathFor: (d: string, a: string, s: string) => string;
    appendTranscriptLine: (d: string, a: string, s: string, r: Record<string, unknown>) => "committed" | "refused" | "failed";
    holdsSessionClaim: (d: string, a: string, s: string) => boolean;
    releaseSessionClaim: (a: string, s: string) => void;
    runMycoHook: (d: string, a: string, s: string, v: string, p: Record<string, unknown>) => unknown;
    retainPendingCapture: (d: string, a: string, s: string, r: Record<string, unknown>) => "committed" | "refused" | "failed";
    withClaimGate: <T>(path: string, denied: T, operation: () => T) => T;
    initializeTranscriptSession: (d: string, a: string, s: string) => { status: "committed" | "refused" | "failed" };
    MycoPlugin: (input: { directory: string; client: unknown }) => Promise<Record<string, (input: unknown, output?: unknown) => Promise<unknown>>>;
    MycoClinePlugin: { setup: (api: unknown, ctx: unknown) => void; hooks: Record<string, (input: unknown, ctx?: unknown) => Promise<unknown>> };
    CLAIM_STALE_MS: number;
    CLAIM_RECHECK_MS: number;
  };
}
